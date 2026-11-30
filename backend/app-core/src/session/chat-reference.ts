import {RoundLog} from '@nestos/llm-session';
import {assistantResponseText, type ISessionRepository, type Round} from '@nestos/llm-session/contracts';
import {chatReferences, chatReferenceToken, type ChatReference, type ChatReferenceItem, type ChatMention} from '@nestos/app-contracts';
import type {ProjectService} from '@nestos/app-contracts/services';
import {ProjectSearch} from '../projects/project-search';
import {FSError} from '@nestos/vfs-core';

type ReferenceItem = ChatReferenceItem;
type Reference = ReferenceItem['reference'];
type Sources = {projects: ProjectService; repository: ISessionRepository};
const fail = (code: string): never => {throw Object.assign(new Error(code), {code});};
export const citationLimit = 6000;
const maxRounds = 12;
function sessionMarkdown(blocks: string[], brief: boolean): string {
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

async function localSessionReference(repository: ISessionRepository, projects: ProjectService,
    projectId: string, reference: Reference): Promise<ReferenceItem> {
    if (!/^[a-zA-Z0-9_-]{1,256}$/.test(reference.id)) return fail('CHAT_REFERENCE_INVALID');
    const manifest = await repository.getManifest(reference.id);
    if ((await projects.forFolder(manifest.folder))?.project.id !== projectId) return fail('CHAT_REFERENCE_UNAVAILABLE');
    const log = new RoundLog(repository, reference.id), branch = manifest.currentBranch, head = manifest.currentHead;
    const limit = reference.mode === 'brief' ? 4 : maxRounds, seen = new Set<string>(), blocks: string[] = [];
    let current = head;
    while (current && !seen.has(current) && seen.size < maxRounds && blocks.length < limit) {
        seen.add(current);
        const round = await log.readRound(current, branch, manifest);
        if (!round) return fail('CHAT_REFERENCE_UNAVAILABLE');
        current = round.historyParentIds[0] ?? null;
        if (round._deleted || round.exposure === 'internal') continue;
        const text = roundText(round).trim();
        if (text) blocks.unshift(text);
    }
    const latest = await repository.getManifest(reference.id);
    if (latest.folder !== manifest.folder || latest.revision !== manifest.revision || latest.currentHead !== head || latest.currentBranch !== branch)
        return fail('CHAT_REFERENCE_CHANGED');
    const result = clipMarkdown(sessionMarkdown(blocks, reference.mode === 'brief'));
    return {reference, title: manifest.title, branch, head: head ?? undefined, ...result, truncated: result.truncated || !!current};
}


export async function readSessionReference(deps: Sources, projectId: string, reference: ChatReference): Promise<ReferenceItem> {
    if (reference.kind === 'session') return localSessionReference(deps.repository, deps.projects, projectId, reference);
    if (reference.kind !== 'native-session') return fail('CHAT_REFERENCE_INVALID');
    const pair: unknown = JSON.parse(reference.id), remote = deps.projects.remoteMounts;
    if (!Array.isArray(pair) || pair.length !== 2 || pair.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_.-]{1,256}$/.test(id)))
        return fail('CHAT_REFERENCE_INVALID');
    if (!remote) return fail('CHAT_REFERENCE_UNAVAILABLE');
    const client = await remote.projectHarness(projectId, {requireRegistered: true, timeoutMs: 8000});
    try {
        if (!client.digest) return fail('CHAT_REFERENCE_UNAVAILABLE');
        const digest = await client.digest(pair[0], pair[1], {timeoutMs: 8000});
        const tail = digest.messages.filter(message => !digest.session.activeTurnId || message.turnId !== digest.session.activeTurnId).slice(reference.mode === 'brief' ? -6 : -20);
        const result = clipMarkdown(sessionMarkdown(tail.map(item => `**${item.role}**\n\n${item.text}`), reference.mode === 'brief'));
        return {reference, title: digest.session.title || pair[1], head: digest.revision, ...result,
            truncated: result.truncated || !!digest.nextCursor || digest.omittedUnclassified > 0 || digest.messages.length > tail.length};
    } finally {await client.close();}
}

export async function searchSessionReferences(deps: Sources, projectId: string, query: string): Promise<ChatMention[]> {
    if (typeof query !== 'string' || query.length > 160 || query.includes('\0')) throw new FSError('EINVAL', 'Invalid reference search');
    if (!query.trim()) return [];
    const project = await deps.projects.get(projectId);
    const result = await new ProjectSearch(deps.projects, deps.repository).search(project.path, {scope: 'session-title', query});
    return result.matches.slice(0, 8).flatMap(row => {
        if (!row.sessionId) return [];
        const reference: ChatReference = row.kind === 'remote-session' ? {kind: 'native-session', id: JSON.stringify([row.profileId, row.sessionId])}
            : {kind: 'session', id: row.sessionId};
        return [sessionCandidate(reference, row.title), sessionCandidate({...reference, mode: 'brief'}, row.title)];
    });
}

function sessionCandidate(reference: ChatReference, title: string): ChatMention {
    const id = chatReferenceToken(reference);
    return {kind: reference.kind, id, label: title, insertText: id + ' ', ...(reference.mode && {brief: true})};
}
export async function expandSessionReferences(deps: Sources, projectId: string, text: string): Promise<string> {
    if (typeof text !== 'string' || text.length > 1_000_000) return fail('CHAT_REFERENCE_INVALID');
    const items = await Promise.all(chatReferences(text).filter(reference => reference.kind === 'session' || reference.kind === 'native-session')
        .map(reference => readSessionReference(deps, projectId, reference)));
    return items.map(item => {
        const location = [item.branch && `Branch ${item.branch}`, item.head && `Snapshot ${item.head}`].filter(Boolean).join(' · ');
        return [`## ${item.title}`, location && `> ${location}`, item.markdown].filter(Boolean).join('\n\n');
    }).join('\n\n');
}
