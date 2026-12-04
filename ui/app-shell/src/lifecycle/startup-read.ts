import {DEFAULT_DECISION_SORT} from '@nestos/kanban/contracts';
import type {StartupReadRequest} from '@nestos/app-contracts/services';
import {superadminOverviewRequest} from '../superadmin/route';
import {APPLICATION_UI_DOCUMENTS, SETTINGS_UI_SCOPE, UI_LOCALE_DOCUMENT} from '../persistence/documents';
import {MOBILE_NAVIGATION_QUERY} from '@nestos/ui-common';
import {toolboxSettingsRoute} from '../toolbox/routes';

export function initialReadRequest(route:{slug:string;resource?:string}):StartupReadRequest {
    const request:StartupReadRequest={documents:APPLICATION_UI_DOCUMENTS,eventBaseline:true};
    if (route.slug !== 'superadmin') request.superadminNavigation = true;
    if (route.slug === 'start') request.documents = ['theme', UI_LOCALE_DOCUMENT];
    if (route.slug === 'superadmin') request.superadmin = superadminOverviewRequest(route.resource);
    if (route.slug === 'emails') {
        const mobile = globalThis.matchMedia?.(MOBILE_NAVIGATION_QUERY).matches === true;
        request.documents = ['theme', UI_LOCALE_DOCUMENT];
        if (route.resource && route.resource !== '/') request.inboxThreadId = route.resource;
        if (!mobile || !request.inboxThreadId) request.inbox = true;
        if (!route.resource && !mobile) request.inboxPreview = true;
    }
    if (route.slug === 'settings' && !toolboxSettingsRoute(route.resource))
        request.documents = [...APPLICATION_UI_DOCUMENTS, `${SETTINGS_UI_SCOPE}.ui`];
    if (route.slug === 'notes' && route.resource) request.documents = [...APPLICATION_UI_DOCUMENTS, 'notes-workspace.ui'];
    const parts=route.resource?.split('/')??[];
    if(route.slug==='kanban'&&(!route.resource||route.resource==='/'))request.kanbanCatalog=true;
    if(route.slug!=='kanban'||parts[1]!=='board'||!parts[2]||!parts[3]||parts.length!==4)return request;
    try {
        if(!parts[3].startsWith('@')){
            const itemId=decodeURIComponent(parts[3]);
            if(!itemId.startsWith('@'))request.task={boardId:decodeURIComponent(parts[2]),itemId,
                ...(globalThis.matchMedia?.(MOBILE_NAVIGATION_QUERY).matches?{includeSidebar:false}:{})};
            if(request.task)request.documents=['theme',UI_LOCALE_DOCUMENT];
            return request;
        }
        if(parts[3]!=='@decision')return request;
        request.decision={boardId:decodeURIComponent(parts[2]),query:{sort:DEFAULT_DECISION_SORT,attentionOnly:false,archived:false,sections:['page','catalog','projects'],locale:globalThis.navigator?.language}};
    }catch{/* Invalid resource identities are reported by the workspace loader. */}
    return request;
}
