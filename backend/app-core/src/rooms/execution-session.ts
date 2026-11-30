import {sha256HexSync} from '@nestos/common';
import type {RoomScope} from '@nestos/app-contracts/services';

export const roomExecutionSession = (scope: Pick<RoomScope, 'projectId' | 'roomId'>): string =>
    'room-execution-' + sha256HexSync(JSON.stringify([scope.projectId, scope.roomId]));

export const isRoomExecutionSession = (id: string): boolean => /^room-execution-[a-f0-9]{64}$/.test(id);
