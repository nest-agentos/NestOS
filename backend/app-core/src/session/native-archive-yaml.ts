import {dump} from 'js-yaml';
import {createModuleLogger, randomUUID} from '@nestos/common';
import type {ProjectService, SessionArchiveFiles} from '@nestos/app-contracts/services';
import type {HarnessSession} from '@nestos/cells-driver';
import type {OperationOptions} from '@nestos/vfs-core';
import {exportRemoteSession} from './remote-session-export';

const log = createModuleLogger('native-session-archive');
type NativeSummary = {
    source: {serverId: string; projectId: string; profileId: string; sessionId: string};
    session: HarnessSession;
    turns: Array<{id?: string; createdAt?: number; startedAt?: number; completedAt?: number; items?: NativeItem[]}>;
};
type NativeItem = {id?: string; type?: string; text?: string; content?: Array<{type?: string; text?: string}>; createdAt?: number};
const iso = (value?: number | null) => Number.isFinite(value) ? new Date(value!).toISOString() : undefined;

export async function saveNativeArchive(files: SessionArchiveFiles, projects: ProjectService, folder: string,
    profileId: string, sessionId: string, options?: OperationOptions): Promise<void> {
    const operationId = randomUUID(), started = Date.now();
    try {
        const snapshot = await exportRemoteSession(projects, folder, profileId, sessionId, {...options, completeHistory: true});
        const archive = JSON.parse(snapshot.content) as NativeSummary;
        const {source} = archive;
        const key = ['harness', source.serverId, source.projectId, source.profileId, source.sessionId];
        await files.write(key, summarizeNativeArchive(archive, Date.now()));
        log.info('native.session.archive.yaml', {operationId, stage: 'persist', result: 'success', durationMs: Date.now() - started});
    } catch (error) {
        const code = (error as {code?: string})?.code ?? 'NATIVE_ARCHIVE_YAML_FAILED';
        log.warn('native.session.archive.yaml', {operationId, stage: 'persist', result: 'failure', code, durationMs: Date.now() - started});
        throw error;
    }
}

export function summarizeNativeArchive({source, session, turns}: NativeSummary, at: number): string {
    const messages = turns.flatMap(turn => (turn.items ?? []).flatMap(item => {
        if (item.type !== 'userMessage' && item.type !== 'agentMessage') return [];
        const text = item.text ?? (Array.isArray(item.content) ? item.content
            .filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '');
        return text ? [{id: item.id, turnId: turn.id, role: item.type === 'userMessage' ? 'user' : 'assistant', text,
            createdAt: iso(item.createdAt ?? turn.createdAt ?? turn.startedAt), completedAt: iso(turn.completedAt)}] : [];
    }));
    return dump({format: 'nestos-session-summary', version: 1, kind: 'harness', id: session.id,
        title: session.title, harness: source.profileId, projectId: source.projectId,
        modelId: session.executedModel?.modelId, modelLevel: session.executedModel?.reasoningEffort,
        createdAt: iso(session.createdAt), updatedAt: iso(session.updatedAt), archivedAt: iso(at), messages},
    {noRefs: true, lineWidth: -1});
}
