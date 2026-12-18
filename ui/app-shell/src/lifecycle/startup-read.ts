import {normalizeVirtualPath} from '@nestos/vfs-core/path';
import {READING_BACKGROUND_DOCUMENT} from '@nestos/common/startup';
import {DEFAULT_DECISION_SORT} from '@nestos/kanban/contracts';
import type {HostedStartupRead, StartupReadRequest} from '@nestos/app-contracts/services';
import {TOOLBOX_PREFERENCES_DOC, TOOLBOX_SCOPE} from '../toolbox/documents';
import {EXECUTOR_USAGE_DOCUMENT, APPLICATION_UI_DOCUMENTS, SETTINGS_UI_SCOPE, UI_LOCALE_DOCUMENT} from '../persistence/documents';
import {MOBILE_NAVIGATION_QUERY} from '@nestos/ui-common';
import {toolboxSettingsRoute} from '../toolbox/routes';
import {initialTwinRequest} from '../digital-twin/startup';
import {initialGameDocument} from '../entertainment/startup';

export function isFileWorkspace(slug: string): slug is NonNullable<HostedStartupRead['fileWorkspace']> {
    return slug === 'notes' || slug === 'private' || slug === 'entertainment';
}

export function initialWorkspaceRead({slug, resource}: {slug: string; resource?: string}): Omit<HostedStartupRead, 'read'> {
    if (slug === 'toolbox') return {workspaceRoot: slug, observeToolbox: true};
    if (!isFileWorkspace(slug)) return {};
    if (!resource) return slug === 'notes' ? {notesRoot: true, observeFiles: true} : {workspaceRoot: slug, observeFiles: true};
    const request = {fileWorkspace: slug, observeFiles: true} as const;
    if (resource.startsWith('/') && resource !== '/') {
        try {
            if (normalizeVirtualPath(resource) === resource)
                return {...request, filePath: resource, ...(slug !== 'entertainment' && {fileText: true})};
        }
        catch { /* The workspace reports invalid resource paths. */ }
    }
    return request;
}

export function initialReadRequest(route:{slug:string;resource?:string}):StartupReadRequest {
    const request:StartupReadRequest={documents:APPLICATION_UI_DOCUMENTS,eventBaseline:true};
    if (route.slug === 'toolbox') request.documents = [...APPLICATION_UI_DOCUMENTS, TOOLBOX_PREFERENCES_DOC, TOOLBOX_SCOPE + '.ui', EXECUTOR_USAGE_DOCUMENT];
    if (route.slug === 'start') request.documents = ['theme', UI_LOCALE_DOCUMENT];
    if (route.slug === 'twin') request.twin = initialTwinRequest(route.resource);
    if (route.slug === 'calendar') request.calendar = true;
    if (route.slug === 'emails') {
        const mobile = globalThis.matchMedia?.(MOBILE_NAVIGATION_QUERY).matches === true;
        request.documents = ['theme', UI_LOCALE_DOCUMENT];
        if (route.resource && route.resource !== '/') request.inboxThreadId = route.resource;
        if (!mobile || !request.inboxThreadId) request.inbox = true;
        if (!route.resource && !mobile) request.inboxPreview = true;
    }
    if (route.slug === 'settings' && !toolboxSettingsRoute(route.resource))
        request.documents = [...APPLICATION_UI_DOCUMENTS, `${SETTINGS_UI_SCOPE}.ui`];
    if (isFileWorkspace(route.slug) && route.resource) request.documents = [...APPLICATION_UI_DOCUMENTS, route.slug + '-workspace.ui'];
    const save = route.slug === 'entertainment' && initialGameDocument(route.resource);
    if (save) request.documents = [...request.documents!, save];
    const parts=route.resource?.split('/')??[];
    if(route.slug==='kanban'&&(!route.resource||route.resource==='/'))request.kanbanCatalog=
        globalThis.matchMedia?.(MOBILE_NAVIGATION_QUERY).matches || !globalThis.navigator?.language ? true : {autoOpenLocale:navigator.language};
    if(route.slug!=='kanban'||parts[1]!=='board'||!parts[2]||!parts[3]||parts.length!==4)return request;
    try {
        if(!parts[3].startsWith('@')){
            const itemId=decodeURIComponent(parts[3]);
            if(!itemId.startsWith('@'))request.task={boardId:decodeURIComponent(parts[2]),itemId,
                ...(globalThis.matchMedia?.(MOBILE_NAVIGATION_QUERY).matches?{includeSidebar:false}:{})};
            if(request.task)request.documents=['theme',UI_LOCALE_DOCUMENT,READING_BACKGROUND_DOCUMENT];
            return request;
        }
        if(parts[3]!=='@decision')return request;
        request.decision={boardId:decodeURIComponent(parts[2]),query:{sort:DEFAULT_DECISION_SORT,attentionOnly:false,archived:false,sections:['page','catalog','projects'],locale:globalThis.navigator?.language}};
    }catch{/* Invalid resource identities are reported by the workspace loader. */}
    return request;
}
