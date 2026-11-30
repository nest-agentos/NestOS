import {randomUUID, t} from '@nestos/common';
import type {ApplicationBackend, RoomScope, RoomView} from '@nestos/app-contracts/services';
import {RoomPage as RoomViewPage} from '@nestos/llm-ui/rooms';
import '@nestos/llm-ui/rooms.css';
import {presentChatMention} from '@nestos/llm-ui-adapter/independent';
import {roomPresentation} from './presentation';

export type RoomBackend = Required<Pick<ApplicationBackend, 'listRooms' | 'roomTargets' | 'roomMentions' | 'previewRoomReferences' | 'readRoom' | 'changeRoom'>>;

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
        super({...options, roomId, presentation: roomPresentation(),
            targets: () => backend.roomTargets(projectId),
            read: operationId => backend.readRoom(scope(operationId)),
            change: (action, operationId, id) => backend.changeRoom({...action, projectId, roomId: id, operationId}),
            mentions: async query => {
                const candidates = await backend.roomMentions({...scope(), query});
                return [...candidates.map(presentChatMention), ...(!query ? referenceHints() : [])];
            },
            preview: text => backend.previewRoomReferences({...scope(), text}),
        });
    }
}

function referenceHints() {
    return (['file', 'session', 'artifact'] as const).map(kind => ({
        id: kind, label: t(`room.mention.${kind}`), insertText: '@' + kind + ':',
    }));
}
