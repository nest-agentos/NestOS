import {chatReferences, chatReferenceToken, type ChatReference} from '@nestos/app-contracts';
import {createModuleLogger, sha256Hex} from '@nestos/common';
import type {LocalApplicationServices, ProjectFolder, RoomMention, RoomReferencePreview, RoomScope} from '@nestos/app-contracts/services';
import {ProjectSearch} from '../projects/project-search';
import {decodeResourceText} from '../host/resource-media';
import {fail, roomModelUnavailable} from './rules';
import {clipMarkdown, readSessionReference, searchSessionReferences} from '../session/chat-reference';
import type {RoomRecord} from './store';
import {listTargets} from './targets';
import {roomErrorCode} from './turn-result';

const log = createModuleLogger('room-reference');
type Services = LocalApplicationServices;
type Item = RoomReferencePreview['items'][number];

export async function searchRoomMentions(services: Services, project: ProjectFolder, room: RoomRecord, raw: string): Promise<RoomMention[]> {
    if (typeof raw !== 'string' || raw.length > 160 || raw.includes('\0')) return fail('ROOM_REFERENCE_INVALID');
    const [category, filter] = queryParts(raw);
    const query = filter.trim().toLowerCase();
    const search = new ProjectSearch(services.projects, services.sessionRepository);
    const [targetRead, fileRead, sessionRead] = await Promise.allSettled([
        category === '' || category === 'target' ? listTargets(services, project.project.id) : [],
        query && (category === '' || category === 'file') ? search.search(project.path, {query, scope: 'file-path'}) : undefined,
        query && (category === '' || category === 'session') ? searchSessionReferences({projects: services.projects, repository: services.sessionRepository}, project.project.id, query) : undefined,
    ]);
    const targets = result(targetRead, category === 'target') ?? [];
    const files = result(fileRead, category === 'file'), sessions = result(sessionRead, category === 'session');
    const handlers = room.settings.members.flatMap(({alias, displayName, target, modelId}) => {
        const known = targets.find(item => item.kind === target.kind && item.id === target.id);
        if (!known || roomModelUnavailable(known, modelId)) return [];
        return [alias, displayName, known.name].some(value => value?.toLowerCase().includes(query))
            ? [{kind: known.kind, id: alias, label: '@' + alias, insertText: '@' + alias + ' '}] : [];
    });
    const artifacts = category === '' || category === 'artifact' ? room.artifacts.filter(item => item.name.toLowerCase().includes(query))
        .map(item => mention({kind: 'artifact', id: item.name}, item.name)) : [];
    return [...handlers, ...artifacts, ...files?.matches.slice(0, 8).flatMap(file => file.path ? [mention({kind: 'file', id: file.path}, file.title)] : []) ?? [],
        ...(sessions ?? [])];
}

function result<T>(selection: PromiseSettledResult<T>, required: boolean): T | undefined {
    if (selection.status === 'fulfilled') return selection.value;
    if (required) throw selection.reason;
    log.warn('room.reference.search', {stage: 'catalog', code: roomErrorCode(selection.reason), result: 'failure'});
}

function queryParts(query: string): [string, string] {
    const categorized = /^(file|session|artifact|target):(.*)$/u.exec(query);
    return categorized ? [categorized[1], categorized[2]] : ['', query];
}
function mention(reference: ChatReference, label: string): RoomMention {
    return {kind: reference.kind, id: chatReferenceToken(reference), label, insertText: chatReferenceToken(reference) + ' '};
}
export async function prepareRoomReferences(services: Services, project: ProjectFolder, room: RoomRecord, request: RoomScope & {text: string}): Promise<RoomReferencePreview> {
    const started = Date.now();
    let count = 0;
    try {
        if (typeof request.text !== 'string' || request.text.length > 12_000) return fail('ROOM_REFERENCE_INVALID');
        let references: ChatReference[];
        try {references = chatReferences(request.text);}
        catch {return fail('ROOM_REFERENCE_INVALID');}
        count = references.length;
        const items = await Promise.all(references.map(reference => readReference(services, project, room, reference)));
        const digest = await sha256Hex(new TextEncoder().encode(JSON.stringify(items)));
        log.info('room.reference', {operationId: request.operationId, stage: 'freeze', result: 'success', count, durationMs: Date.now() - started});
        return {digest, items};
    } catch (error) {
        const code = roomErrorCode(error);
        log.warn('room.reference', {operationId: request.operationId, stage: 'freeze', result: 'failure', count, code, durationMs: Date.now() - started});
        return fail(code.startsWith('CHAT_REFERENCE_') ? code.replace('CHAT_', 'ROOM_') : code.startsWith('ROOM_') ? code : 'ROOM_REFERENCE_UNAVAILABLE');
    }
}

async function readReference(services: Services, project: ProjectFolder, room: RoomRecord, reference: ChatReference): Promise<Item> {
    if (reference.kind === 'session' || reference.kind === 'native-session')
        return readSessionReference({projects: services.projects, repository: services.sessionRepository}, project.project.id, reference);
    if (reference.kind === 'file') return fileReference(services, project, reference);
    const artifact = room.artifacts.find(item => item.name === reference.id);
    if (!artifact) return fail('ROOM_REFERENCE_UNAVAILABLE');
    return {reference, title: artifact.name, ...clipMarkdown(artifact.content)};
}
async function fileReference(services: Services, project: ProjectFolder, reference: ChatReference): Promise<Item> {
    const path = '/' + reference.id.replace(/^\/+/, '');
    if (path.length > 4096 || path.includes('\\') || path.slice(1).split('/').some(segment => !segment || segment.startsWith('.')))
        return fail('ROOM_REFERENCE_INVALID');
    const owner = await services.projects.openFiles(project.path);
    try {
        const node = await owner.fs.driver.getNode(path);
        if (!node || node.type !== 'file') return fail('ROOM_REFERENCE_UNAVAILABLE');
        const data = await owner.fs.driver.readContent(path, {encoding: 'binary', length: 24_001});
        const result = clipMarkdown(decodeResourceText(new Uint8Array(data), data.byteLength > 24_000));
        return {reference, title: node.name, ...result, truncated: result.truncated || data.byteLength > 24_000};
    } finally {await owner.dispose();}
}
