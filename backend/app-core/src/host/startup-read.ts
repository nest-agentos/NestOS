import {DEFAULT_DECISION_SORT,isKanbanRecurringRunBoard,type KanbanClient,type KanbanDecisionQuery} from '@nestos/kanban/contracts';
import {randomUUID} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import type {ApplicationBackend,ApplicationServices,StartupReadRequest,StartupReadResult,StartupReadSection,TwinStartupSelector} from '@nestos/app-contracts/services';
import type {MailClient} from '@nestos/mail/contracts';
type MailReads = Pick<MailClient, 'queryMail' | 'readThread'>;
/** Compose only requested reads through their existing authorized domain ports. */
export async function readStartup<T = undefined>(backend:ApplicationBackend,services:Pick<ApplicationServices,'kanban'|'digitalTwin'>,request:StartupReadRequest,
    mail?: () => Promise<MailReads>, prepare?: (operationId: string) => Promise<T>):Promise<StartupReadResult & {prepared?: T}> {
    validateRequest(request);
    const operationId=randomUUID();
    const documentsRead=request.documents?readSection(operationId,'documents',()=>backend.readUiDocuments(request.documents!)):undefined;
    const superadminRead=request.superadmin?readSection(operationId,'superadmin',()=>backend.superadmin?.overview(request.superadmin!) ?? unavailable()):undefined;
    const superadminNavigationRead = request.superadminNavigation ? readSection(operationId, 'superadmin.navigation', async () =>
        (await (backend.superadmin?.capabilities() ?? unavailable())).canView) : undefined;
    const {eventBaseline,unreadNotifications}=await readStartupEvents(backend,request,operationId);
    const [documents,decision,task,inbox,superadmin,superadminNavigation,landing,twin,prepared]=await Promise.all([
        documentsRead,
        request.decision?readSection(operationId,'decision',()=>services.kanban?.decisionSnapshot?services.kanban.decisionSnapshot(request.decision!.boardId,request.decision!.query):unavailable()):undefined,
        request.task?readSection(operationId,'task',()=>services.kanban?.taskSnapshot?services.kanban.taskSnapshot(request.task!.boardId,request.task!.itemId,
            request.task!.includeSidebar===undefined?undefined:{includeSidebar:request.task!.includeSidebar}):unavailable()):undefined,
        request.inbox||request.inboxThreadId?readInbox(operationId, request, mail):undefined,
        superadminRead,
        superadminNavigationRead,
        request.kanbanCatalog ? readLanding(operationId,services.kanban,request.kanbanCatalog) : undefined,
        request.twin && eventBaseline?.value ? readSection(operationId, 'twin', () =>
            services.digitalTwin?.readView?.({...request.twin!, includeWorkspaces: true}) ?? unavailable()) : undefined,
        prepare?.(operationId),
    ]);
    return {request,eventBaseline,documents,decision,...(task?{task}:{}),...inbox,...landing,...(prepared?{prepared}:{}),
        ...(twin ? {twin} : {}),
        ...(unreadNotifications?{unreadNotifications}:{}),...(superadmin?{superadmin}:{}),...(superadminNavigation?{superadminNavigation}:{})};
}

async function readInbox(operationId: string, request: StartupReadRequest, open?: () => Promise<MailReads>) {
    const mail = open?.();
    const thread = (id: string) => readSection(operationId, 'inbox.thread', async () => mail ? (await mail).readThread({id}) : unavailable());
    const [inbox, selected] = await Promise.all([
        request.inbox ? readSection(operationId, 'inbox', async () => mail ? (await mail).queryMail({page: 1}) : unavailable()) : undefined,
        request.inboxThreadId ? thread(request.inboxThreadId) : undefined,
    ]);
    const first = request.inboxPreview ? inbox?.value?.threads[0]?.id : undefined;
    const inboxThread = selected ?? (first ? await thread(first) : undefined);
    return {inbox, ...(inboxThread && {inboxThread})};
}

/** Capture an event boundary before reading the target so concurrent writes can be caught up. */
async function readStartupEvents(backend:ApplicationBackend,request:StartupReadRequest,operationId:string) {
    const notifications=request.eventBaseline&&backend.events?.notificationSummary?
        await readSection(operationId,'notifications',()=>backend.events!.notificationSummary!()):undefined;
    const eventBaseline=notifications?.value?{value:notifications.value.head}:
        request.eventBaseline?await readSection(operationId,'events',()=>backend.events?backend.events.eventBaseline():unavailable()):undefined;
    const unreadNotifications=notifications?.value?{value:notifications.value.unread}:notifications?.code?{code:notifications.code}:undefined;
    return {eventBaseline,unreadNotifications};
}
function validateRequest(request:StartupReadRequest):void {
    if(!request||typeof request!=='object'||Array.isArray(request)||Object.keys(request).some(key=>!['documents','eventBaseline','decision','task','kanbanCatalog','calendar','inbox','inboxPreview','inboxThreadId','superadmin','superadminNavigation','twin'].includes(key)))throw new FSError('EINVAL','Invalid startup read');
    if (request.twin !== undefined) validateTwin(request.twin);
    if (request.calendar !== undefined && request.calendar !== true) throw new FSError('EINVAL', 'Invalid calendar selector');
    validateLanding(request);
    if(request.superadminNavigation!==undefined&&request.superadminNavigation!==true)throw new FSError('EINVAL','Invalid superadmin navigation selector');
    if(request.eventBaseline!==undefined&&typeof request.eventBaseline!=='boolean')throw new FSError('EINVAL','Invalid event baseline request');
    if(request.inbox!==undefined&&request.inbox!==true)throw new FSError('EINVAL','Invalid inbox request');
    if(request.inboxPreview!==undefined&&(request.inboxPreview!==true||request.inbox!==true))throw new FSError('EINVAL','Invalid inbox preview');
    if(request.inboxThreadId!==undefined&&(typeof request.inboxThreadId!=='string'||!request.inboxThreadId||request.inboxThreadId.length>1024||request.inboxPreview))throw new FSError('EINVAL','Invalid inbox thread');
    validateDocuments(request.documents);validateDecision(request.decision);
    validateSuperadmin(request.superadmin);
    if(request.task!==undefined&&(!request.task||request.decision||typeof request.task.boardId!=='string'||!request.task.boardId||typeof request.task.itemId!=='string'||!request.task.itemId
        ||(request.task.includeSidebar!==undefined&&typeof request.task.includeSidebar!=='boolean')))throw new FSError('EINVAL','Invalid task read');
}
function validateTwin(value: TwinStartupSelector): void {
    if (!value || typeof value !== 'object' || Object.keys(value).some(key => !['page', 'runId'].includes(key))
        || !['overview', 'profile', 'memories', 'goals', 'runs'].includes(value.page))
        throw new FSError('EINVAL', 'Invalid twin startup page');
    if (value.runId !== undefined && (value.page !== 'runs' || typeof value.runId !== 'string' || !value.runId || value.runId.length > 256))
        throw new FSError('EINVAL', 'Invalid twin startup run');
}
function validateSuperadmin(value: StartupReadRequest['superadmin']): void {
    if (value === undefined) return;
    if (!value || typeof value !== 'object' || Array.isArray(value) || !['sessions', 'resources', 'schedules'].includes(value.tab)
        || value.includeSessionList !== undefined && typeof value.includeSessionList !== 'boolean'
        || value.sessionId !== undefined && (value.tab !== 'sessions' || typeof value.sessionId !== 'string' || !value.sessionId || value.sessionId.length > 256))
        throw new FSError('EINVAL', 'Invalid superadmin startup selection');
}
function validateDocuments(documents:StartupReadRequest['documents']):void {
    if(documents!==undefined&&(!Array.isArray(documents)||documents.length>16||documents.some(name=>typeof name!=='string')))throw new FSError('EINVAL','Invalid startup documents');
}
function validateDecision(decision:StartupReadRequest['decision']):void {
    if(decision!==undefined&&(!decision||typeof decision.boardId!=='string'||!decision.boardId||!decision.query))throw new FSError('EINVAL','Invalid decision read');
}
export async function readSection<T>(operationId:string,stage:string,read:()=>Promise<T>):Promise<StartupReadSection<T>> {
    const started=Date.now();
    try {
        const value=await read();
        console.info('[ApplicationRead]',{operation:'application.startup.read',operationId,stage,result:'success',durationMs:Date.now()-started});
        return {value};
    }catch(error) {
        const raw=(error as {code?:unknown})?.code,code=typeof raw==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(raw)?raw:'STARTUP_READ_FAILED';
        console.warn('[ApplicationRead]',{operation:'application.startup.read',operationId,stage,result:'failure',code,durationMs:Date.now()-started});
        return {code};
    }
}
function unavailable():never {throw Object.assign(new Error('Requested startup source unavailable'),{code:'STARTUP_SOURCE_UNAVAILABLE'});}

function validateLanding({kanbanCatalog:selector,task,decision}:StartupReadRequest) {
    if(selector===undefined)return;
    if(!task&&!decision&&(selector===true||selector&&typeof selector==='object'&&Object.keys(selector).length===1
        &&typeof selector.autoOpenLocale==='string'&&selector.autoOpenLocale.length<=80))return;
    throw new FSError('EINVAL','Invalid Kanban catalog selector');
}

async function readLanding(operationId:string,service:KanbanClient|undefined,selector:NonNullable<StartupReadRequest['kanbanCatalog']>) {
    const kanbanCatalog=await readSection(operationId,'kanban.catalog',()=>service?.catalog(undefined,'navigation')??unavailable());
    const boards=kanbanCatalog.value;
    if(selector===true||!boards||!service?.decisionSnapshot)return {kanbanCatalog};
    const visible=boards.filter(board=>!isKanbanRecurringRunBoard(board));
    if(visible.length!==1)return {kanbanCatalog};
    const boardId=visible[0].id;
    const query:KanbanDecisionQuery={sort:DEFAULT_DECISION_SORT,sections:['page','catalog','projects'],locale:selector.autoOpenLocale};
    const page=await readSection(operationId,'decision',()=>service.decisionSnapshot!(boardId,{...query,sections:['page','projects']}));
    return {kanbanCatalog,landingDecision:{boardId,query,...page}};
}
