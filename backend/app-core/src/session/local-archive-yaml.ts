import {dump} from 'js-yaml';
import {FSError} from '@nestos/vfs-core';
import type {ISessionRepository, Round} from '@nestos/llm-session/contracts';
import type {SessionArchiveFiles} from '@nestos/app-contracts/services';

const roundFile = /^round-.+\.json$/;

export async function saveLocalSessionArchive(repository: ISessionRepository, files: SessionArchiveFiles,
    sessionId: string, now: number): Promise<void> {
    const manifest = await repository.getManifest(sessionId);
    const settings = await repository.getSessionSettings(sessionId);
    const rounds = await readSummaryRounds(repository, sessionId);
    const current = await repository.getManifest(sessionId);
    if (manifest.revision !== current.revision || manifest.updatedAt !== current.updatedAt)
        throw new FSError('ECONFLICT', 'The session changed during archive preparation');
    await files.write(['session', sessionId], dump({format: 'nestos-session-summary', version: 1, kind: 'session',
        id: sessionId, title: manifest.title, folder: manifest.folder, summary: manifest.summary,
        harness: settings.harnessConnectionId ?? 'nestos', modelId: settings.modelId,
        createdAt: new Date(manifest.createdAt).toISOString(), updatedAt: new Date(manifest.updatedAt).toISOString(),
        archivedAt: new Date(now).toISOString(), branches: manifest.branches, rounds}, {noRefs: true, lineWidth: -1}));
}

async function readSummaryRounds(repository: ISessionRepository, sessionId: string) {
    const names = (await repository.listHistory(sessionId)).filter(name => roundFile.test(name));
    if (names.length > 10_000) throw new FSError('EFBIG', 'Session archive exceeds the round limit');
    const rounds = [];
    let size = 0;
    for (const name of names) {
        const document = await repository.readDocument(sessionId, name);
        if (!document) throw new FSError('ECONFLICT', 'A session round changed during archive preparation');
        const round = JSON.parse(document) as Round & {_deleted?: boolean};
        const value = projectRound(round);
        if (!value) continue;
        size += new TextEncoder().encode(JSON.stringify(value)).byteLength;
        if (size > 16 * 1024 * 1024) throw new FSError('EFBIG', 'Session archive exceeds the size limit');
        rounds.push(value);
    }
    return rounds.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

function projectRound(round: Round & {_deleted?: boolean}) {
    if (round._deleted || round.exposure === 'internal') return;
    const messages = [...round.input ?? [], ...round.output ?? []].flatMap(message => {
        if (message.role !== 'user' && message.role !== 'assistant') return [];
        const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
            ? message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n') : '';
        return text ? [{role: message.role, text}] : [];
    });
    return {id: round.id, createdAt: round.createdAt, completedAt: round.completedAt, parents: round.historyParentIds, messages};
}
