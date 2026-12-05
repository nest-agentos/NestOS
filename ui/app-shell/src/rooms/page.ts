import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {ApplicationBackend, RoomScope, RoomView} from '@nestos/app-contracts/services';
import {RoomPage as RoomViewPage} from '@nestos/llm-ui/rooms';
import '@nestos/llm-ui/style.css';
import '@nestos/llm-ui/rooms.css';
import '@nestos/mdxeditor/style.css';
import {presentChatMention} from '@nestos/llm-ui-adapter/independent';
import {roomPresentation} from './presentation';
import {mergeDiscussionTemplates} from './catalog';

export type RoomBackend = Required<Pick<ApplicationBackend, 'listRooms' | 'roomTargets' | 'roomMentions' | 'previewRoomReferences' | 'readRoom' | 'changeRoom'>>
    & Pick<ApplicationBackend, 'discussionGroups'>;
const log = createModuleLogger('workbench-room');

interface PageOptions {
    backend: RoomBackend;
    projectId: string;
    roomId?: string;
    open(id: string): Promise<void>;
    openNative(profileId: string, sessionId: string): Promise<void>;
    changed(room: RoomView): void;
}

export class RoomPage extends RoomViewPage {
    constructor({backend, projectId, roomId, ...options}: PageOptions) {
        const scope = (operationId = randomUUID()): RoomScope => ({projectId, roomId: roomId!, operationId});
        const presentation = roomPresentation(), defaults = presentation.templates ?? [];
        super({...options, roomId, presentation,
            targets: async () => {
                const targets = readRoomData('targets', randomUUID(), () => backend.roomTargets(projectId));
                if (roomId || !backend.discussionGroups) return targets;
                const operationId = randomUUID();
                const [resolved, catalog] = await Promise.all([targets, readRoomData('discussion-groups', operationId,
                    () => backend.discussionGroups!({kind: 'catalog', operationId}))]);
                if (catalog.kind === 'catalog') presentation.templates = mergeDiscussionTemplates(defaults, catalog.entries);
                return resolved;
            },
            read: (operationId, candidateId, branchId) => readRoomData('detail', operationId, () => backend.readRoom({
                ...scope(operationId), ...(candidateId ? {roomId: candidateId} : {}), ...(branchId ? {branchId} : {}),
            })),
            change: (action, operationId, id) => backend.changeRoom({...action, projectId, roomId: id, operationId}),
            mentions: async query => {
                const candidates = await backend.roomMentions({...scope(), query});
                return [...candidates.map(presentChatMention), ...(!query ? referenceHints() : [])];
            },
            preview: text => backend.previewRoomReferences({...scope(), text}),
        });
    }
}

async function readRoomData<T>(stage: 'targets' | 'detail' | 'discussion-groups', operationId: string, read: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try {
        const data = await read();
        log.debug('room.read', {operationId, stage, result: 'success', durationMs: Math.round(performance.now() - started)});
        return data;
    } catch (error) {
        const raw = (error as {code?: unknown})?.code;
        const code = typeof raw === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(raw) ? raw : 'ROOM_READ_FAILED';
        log.warn('room.read', {operationId, stage, result: 'failure', code, durationMs: Math.round(performance.now() - started)});
        throw error;
    }
}

function referenceHints() {
    return (['file', 'session', 'artifact'] as const).map(kind => ({
        id: kind, label: t(`room.mention.${kind}`), insertText: '@' + kind + ':',
    }));
}
