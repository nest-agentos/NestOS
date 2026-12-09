import {ACTION_ICONS, t} from '@nestos/common';
import {roomPath} from '@nestos/app-contracts';
import type {RoomSummary} from '@nestos/app-contracts/services';
import {navigationTimeDetails} from '@nestos/vfs-ui';
import type {VFSNodeUI} from '@nestos/vfs-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';
import type {DirectoryEntry} from '../workbench/directory-list';
import {workbenchTimestamp} from '../workbench/directory-presentation';

export function roomDirectoryEntries(projectId: string, rooms: readonly RoomSummary[]): DirectoryEntry[] {
    return rooms.filter(room => room.archivedAt === undefined).flatMap(room => [{id: roomPath(projectId, room.id), name: room.title,
        icon: ACTION_ICONS.room, type: 'room', typeLabel: t('room.directoryType'), created: room.createdAt, modified: room.updatedAt,
        ...(!room.updatedAt && room.activityAt ? {description: t('project.lastActivity') + ' ' + workbenchTimestamp(new Date(room.activityAt)).title} : {})},
        ...room.branches?.map(branch => ({id: roomPath(projectId, room.id, branch.id), parentId: roomPath(projectId, room.id), name: branch.name,
            icon: ACTION_ICONS.room, type: 'room', created: branch.createdAt, modified: branch.updatedAt})) ?? []]);
}

export function roomItems(projectId: string, parentId: string | null, rooms: RoomSummary[],
    options: {includeDirectory?: boolean} = {}): VFSNodeUI[] {
    return [...(options.includeDirectory === false ? [] : [roomItem(roomPath(projectId), parentId, t('room.list'))]),
        ...rooms.filter(room => room.archivedAt === undefined).map(room => roomItem(roomPath(projectId, room.id), parentId, room.title, room))];
}

function roomItem(id: string, parentId: string | null, title: string, room?: RoomSummary): VFSNodeUI {
    const modified = room?.updatedAt ?? room?.activityAt;
    const subtitleDetails = navigationTimeDetails({createdAt: room?.createdAt, modifiedAt: modified}, nestOSVFSPresentation)
        .map(detail => !room?.updatedAt && detail.relative ? {...detail, label: t('project.lastActivity')} : detail);
    const timestamp = (value?: number) => {
        const date = new Date(value ?? NaN);
        return date.getTime() > 0 ? date.toISOString() : '';
    };
    return {id, parentId, version: '1', kind: 'group', type: 'file', icon: ACTION_ICONS.room,
        presentation: {fileDetails: false, subtitleDetails},
        metadata: {path: id, parentPath: parentId, title, tags: [], createdAt: timestamp(room?.createdAt), lastModified: timestamp(modified),
            custom: {_fixedEntry: true, _readOnly: true}}};
}
