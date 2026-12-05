import type {RoomRecoveryChange, RoomScope, RoomSettings, RoomTarget} from '@nestos/app-contracts/services';
import {changeRoomRecord} from './state';
import {namedSettings} from './settings-history';
import {fail, roomModelUnavailable} from './rules';
import type {RoomStore} from './store';

export async function readRoomSettingsRecovery(store: RoomStore, scope: RoomScope, versionId: string | undefined,
    loadTargets: () => Promise<RoomTarget[]>) {
    const {room, versions, previous} = await store.readSettingsHistory(scope, versionId);
    const targets = previous ? await loadTargets() : [];
    const comparison = previous && {
        current: room.settings, previous, unavailableMembers: unavailableBindings(previous, targets),
        targets: referencedTargets(targets, room.settings, previous),
    };
    return {kind: 'settings' as const, revision: room.revision, busy: !!room.active || !!room.archive,
        versions: versions.sort((a, b) => b.createdAt - a.createdAt), comparison};
}

function referencedTargets(targets: RoomTarget[], current: RoomSettings, previous: RoomSettings) {
    const members = [...current.members, ...previous.members];
    return targets.filter(target => members.some(member => member.target.kind === target.kind && member.target.id === target.id))
        .map(({id, kind, name}) => ({id, kind, name}));
}

function unavailableBindings(settings: RoomSettings, targets: RoomTarget[]): string[] {
    return settings.members.filter(member => {
        const target = targets.find(item => item.kind === member.target.kind && item.id === member.target.id);
        return !target || roomModelUnavailable(target, member.modelId);
    }).map(member => member.displayName ?? member.alias);
}

export async function changeRoomSettingsRecovery(store: RoomStore, request: RoomRecoveryChange) {
    const result = await store.update(request, async (room, io) => {
        if (!room) return fail('ROOM_NOT_FOUND');
        if (room.receipts.includes(request.operationId)) return room;
        if (request.revision !== room.revision) return fail('ROOM_CONFLICT');
        if (room.active || room.archive) return fail('ROOM_BUSY');
        if (request.kind === 'restore') {
            const settings = await io.readSettingsVersion(request.versionId);
            return changeRoomRecord({...request, kind: 'save', settings}, room);
        }
        await io.recordSettingsVersion(namedSettings(request.operationId, request.name, room.settings));
        return {...room, receipts: [...room.receipts.slice(-127), request.operationId]};
    });
    return {revision: result.revision};
}
