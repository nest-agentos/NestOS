import { ACTION_ICONS, FILE_ICONS, t } from '@nestos/common';
import {workbenchTimestamp} from '../workbench/directory-presentation';
import {navigationTimeDetails} from '@nestos/vfs-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';
import { resolveBrowserTarget, roomRoute, WORKSPACE_PATH } from '@nestos/app-contracts';
import { SUPERADMIN_PROJECT_ID } from '@nestos/app-contracts/superadmin';
import type { VFSNodeUI } from '@nestos/vfs-ui';
import {groupSiblingSessions} from './session-grouping';

const MIN_VALID_TIMESTAMP = Date.UTC(2000, 0, 1);

/** Native routes are not directory trees; reveal known rows or their project ancestor. */
export function navigationSelectionPath(path:string,projectRoot:string|undefined,known:boolean,alias?:string):string {
    if(alias)return alias;
    if(known||resolveBrowserTarget(path).kind!=='remote')return path;
    return projectRoot??'/';
}

const dreamPrefix = '@dream/';
export const projectDreamResource = (projectId: string): string => dreamPrefix + encodeURIComponent(projectId);
export const isProjectDreamResource = (id: string): boolean => id.startsWith(dreamPrefix);
export const projectIdFromDreamResource = (id: string): string => decodeURIComponent(id.slice(dreamPrefix.length));

/** Fixed project entries keep their order independently of user sort direction. */
export function navigationPriority(path: string): number {
    if (isProjectDreamResource(path)) return -25;
    const room = roomRoute(path);
    if (room) return room.roomId ? 0 : -15;
    const target = resolveBrowserTarget(path);
    if (target.kind === 'favorites') return -30;
    if (target.kind === 'project-conversations') return 20;
    if (target.kind === 'project-files' && target.path === WORKSPACE_PATH) return -20;
    if (target.kind === 'project-draft' || target.kind === 'remote' && (target.draft || !target.profileId)) return -10;
    if (target.kind === 'remote' && (target.cursor || target.archived && !target.nativeSessionId)) return 10;
    return 0;
}
export function fileFirst(a: VFSNodeUI, b: VFSNodeUI): number | undefined {
    const superadminOrder = Number(b.metadata.custom.projectId === SUPERADMIN_PROJECT_ID)
        - Number(a.metadata.custom.projectId === SUPERADMIN_PROJECT_ID);
    if (superadminOrder) return superadminOrder;
    const defaultOrder = Number(b.metadata.custom.defaultProject === true) - Number(a.metadata.custom.defaultProject === true);
    if (defaultOrder) return defaultOrder;
    const priority = navigationPriority(a.id) - navigationPriority(b.id);
    if (priority) return priority;
    const session = (item: VFSNodeUI) => {
        const room = roomRoute(item.id);
        if (room) return !!room.roomId;
        if (isProjectDreamResource(item.id) || item.id.startsWith('/@flows')) return false;
        const target = resolveBrowserTarget(item.id);
        return target.kind === 'session' || target.kind === 'remote' && !!target.nativeSessionId;
    };
    const aSession = session(a), bSession = session(b);
    if (aSession !== bSession) return aSession ? 1 : -1;
    if (aSession) return ((Date.parse(b.metadata.lastModified) || 0) - (Date.parse(a.metadata.lastModified) || 0)) || a.id.localeCompare(b.id);
    return undefined;
}
function datedItem(item: VFSNodeUI, conversation = false): VFSNodeUI {
    const known = (value: string) => Date.parse(value) >= MIN_VALID_TIMESTAMP ? value : '';
    const createdAt = known(item.metadata.createdAt), lastModified = known(item.metadata.lastModified);
    const response = item.metadata.custom.lastResponseAt;
    const responseAt = new Date(typeof response === 'number' ? response : NaN);
    const modified = lastModified ? workbenchTimestamp(new Date(lastModified)) : undefined;
    const created = createdAt ? workbenchTimestamp(new Date(createdAt)) : undefined;
    const subtitle = conversation
        ? responseAt.getTime() >= MIN_VALID_TIMESTAMP ? `${t('project.lastResponseAt')} ${workbenchTimestamp(responseAt).text}` : undefined
        : [modified && `${t('workbench.modified')} ${modified.text}`, created && `${t('workbench.created')} ${created.text}`].filter(Boolean).join(' · ');
    const subtitleDetails = conversation ? navigationTimeDetails({createdAt, modifiedAt: lastModified}, nestOSVFSPresentation,
        {missingText: '—', modifiedLabel: t('project.lastActivity')}) : undefined;
    return {...item, presentation: {...item.presentation, subtitle, subtitleDetails}, metadata: {...item.metadata, createdAt, lastModified}};
}
export function projectItems(items: VFSNodeUI[], query = ''): VFSNodeUI[] {
    const mapped = items.flatMap<VFSNodeUI>(item => {
        if (item.metadata.custom.navigationHidden === true) return [];
        if (item.metadata.custom.navigationTransparent === true) return projectItems(item.children ?? [], query);
        if (roomRoute(item.id)) return [item];
        const target = resolveBrowserTarget(item.id), kind = target.kind;
        if (kind === 'session') {
            const row = datedItem(item, true);
            return [{ ...row, kind: 'file', type: 'file', presentation: { ...row.presentation, quickDelete: true }, children: undefined, metadata: { ...row.metadata,
                custom: { ...row.metadata.custom, navigationDescription: item.metadata.custom.parentTitle
                    ? t('project.parentSession', { name: String(item.metadata.custom.parentTitle) }) : '' } } }];
        }
        if (kind === 'favorite') return [{ ...item, children: undefined }];
        if (kind === 'project-draft') return [];
        if (kind === 'project-conversations') return [{...datedItem(item), kind: 'file', type: 'file', children: undefined}];
        if (kind === 'favorites') return [];
        if (kind === 'remote') return [{...datedItem(item, !!target.nativeSessionId), children: item.children && projectItems(item.children, query).sort((a, b) => fileFirst(a, b) ?? 0)}];
        if (target.kind === 'project-files') {
            const entry = target.path === WORKSPACE_PATH ? navigationEntry(item, t('project.files'), FILE_ICONS.folder) : item;
            return [{ ...entry, children: item.children && projectItems(item.children, query) }];
        }
        if (kind !== 'folder') return [];
        return [{ ...item, children: item.children && projectItems(item.children, query) }];
    });
    return groupSiblingSessions(mapped);
}

export function projectDreamItem(projectId: string, parentId: string | null = null): VFSNodeUI {
    const id = projectDreamResource(projectId);
    return {id, parentId, version: '1', kind: 'group', type: 'file', icon: ACTION_ICONS.calendarView,
        presentation: {fileDetails: false},
        metadata: {path: id, parentPath: parentId, title: t('dream.title'), tags: [], createdAt: '', lastModified: '',
            custom: {_fixedEntry: true, _readOnly: true, navigationMenu: true}}};
}

function navigationEntry(item: VFSNodeUI, title: string, icon: string): VFSNodeUI {
    return { ...item, icon, presentation: { ...item.presentation, fileDetails: false }, metadata: { ...item.metadata, title } };
}
