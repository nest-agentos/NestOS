import {ACTION_ICONS, t} from '@nestos/common';
import {roomPath} from '@nestos/app-contracts';
import type {RoomSummary} from '@nestos/app-contracts/services';
import type {VFSNodeUI} from '@nestos/vfs-ui';
import type {DirectoryEntry} from '../workbench/directory-list';

export function roomDirectoryEntries(projectId: string, rooms: readonly RoomSummary[]): DirectoryEntry[] {
    return rooms.map(room => ({id: roomPath(projectId, room.id), name: room.title,
        icon: ACTION_ICONS.room, type: 'room', typeLabel: t('room.directoryType'), modified: room.updatedAt}));
}

export function roomItems(projectId: string, parentId: string | null, rooms: RoomSummary[]): VFSNodeUI[] {
    return [roomItem(roomPath(projectId), parentId, t('room.list')),
        ...rooms.map(room => roomItem(roomPath(projectId, room.id), parentId, room.title, room.updatedAt))];
}

function roomItem(id: string, parentId: string | null, title: string, updatedAt?: number): VFSNodeUI {
    return {id, parentId, version: '1', kind: 'group', type: 'file', icon: ACTION_ICONS.room,
        presentation: {fileDetails: false},
        metadata: {path: id, parentPath: parentId, title, tags: [], createdAt: '', lastModified: updatedAt ? new Date(updatedAt).toISOString() : '',
            custom: {_fixedEntry: true, _readOnly: true}}};
}
