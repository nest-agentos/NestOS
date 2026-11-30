import {RoundLog} from '@nestos/llm-session';
import {assistantResponseText, type ISessionRepository, type Round} from '@nestos/llm-session/contracts';
import type {ProjectService, RoomReferencePreview} from '@nestos/app-contracts/services';
import {fail} from './rules';

type ReferenceItem = RoomReferencePreview['items'][number];
type Reference = ReferenceItem['reference'];
export const citationLimit = 6000;
const maxRounds = 12;
export function sessionMarkdown(blocks: string[], brief: boolean): string {
    return blocks.map((value, index) => `### ${index + 1}\n\n${brief ? value.slice(0, 640) + (value.length > 640 ? '…' : '') : value}`).join('\n\n');
}
export function clipMarkdown(markdown: string, limit = citationLimit): {markdown: string; truncated: boolean} {
    return {markdown: markdown.length > limit ? markdown.slice(0, limit) + '\n\n…' : markdown, truncated: markdown.length > limit};
}
function roundText(round: Round): string {
    const question = round.input.filter(message => message.role === 'user').map(message => typeof message.content === 'string'
        ? message.content : message.content.filter(part => part.type === 'text').map(part => part.text).join('\n')).join('\n\n');
    const answer = round.status === 'completed' ? assistantResponseText(round) : '';
    return [question && `**User**\n\n${question}`, answer && `**Assistant**\n\n${answer}`].filter(Boolean).join('\n\n');
}

export async function localSessionReference(repository: ISessionRepository, projects: ProjectService,
    projectId: string, reference: Reference): Promise<ReferenceItem> {
    if (!/^[a-zA-Z0-9_-]{1,256}$/.test(reference.id)) return fail('ROOM_REFERENCE_INVALID');
    const manifest = await repository.getManifest(reference.id);
    if ((await projects.forFolder(manifest.folder))?.project.id !== projectId) return fail('ROOM_REFERENCE_UNAVAILABLE');
    const log = new RoundLog(repository, reference.id), branch = manifest.currentBranch, head = manifest.currentHead;
    const limit = reference.mode === 'brief' ? 4 : maxRounds, seen = new Set<string>(), blocks: string[] = [];
    let current = head;
    while (current && !seen.has(current) && seen.size < maxRounds && blocks.length < limit) {
        seen.add(current);
        const round = await log.readRound(current, branch, manifest);
        if (!round) return fail('ROOM_REFERENCE_UNAVAILABLE');
        current = round.historyParentIds[0] ?? null;
        if (round._deleted || round.exposure === 'internal') continue;
        const text = roundText(round).trim();
        if (text) blocks.unshift(text);
    }
    const latest = await repository.getManifest(reference.id);
    if (latest.folder !== manifest.folder || latest.revision !== manifest.revision || latest.currentHead !== head || latest.currentBranch !== branch)
        return fail('ROOM_REFERENCE_CHANGED');
    const result = clipMarkdown(sessionMarkdown(blocks, reference.mode === 'brief'));
    return {reference, title: manifest.title, branch, head: head ?? undefined, ...result, truncated: result.truncated || !!current};
}
