import {BusError} from '@nestos/appbus/core';
import type {AppBusServerRouter,OperationStore,Authorizer} from '@nestos/appbus/server';
import type {ApplicationRuntime} from '@nestos/app-core';
import {APPBUS_API_PREFIX, type NESTOS_APPBUS_CONTRACT} from '@nestos/app-transport/http';

type Router = AppBusServerRouter<typeof NESTOS_APPBUS_CONTRACT>;

function workflowFailure(error: unknown): never {
    if (error instanceof BusError) throw error;
    const code = (error as {code?: unknown})?.code;
    if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(code)) throw error;
    if (['EACCES','EPERM','FORBIDDEN'].includes(code)) throw new BusError({code:'FORBIDDEN',message:'Workflow access denied'});
    const status = code.endsWith('_NOT_FOUND') || code==='ENOENT' ? 'NOT_FOUND'
        : code.includes('INVALID') ? 'INVALID_ARGUMENT' : 'CONFLICT';
    throw new BusError({code:status, message:code, details:{workflowCode:code}});
}

/** Commands can return a cached receipt without invoking the command handler. */
export async function checkWorkflowAdmission(runtime:Promise<ApplicationRuntime>, url:URL, body:unknown) {
    const prefix = APPBUS_API_PREFIX + '/bus/command/';
    if (!url.pathname.startsWith(prefix)) return;
    let name:string;
    try {name=decodeURIComponent(url.pathname.slice(prefix.length));}
    catch {throw new BusError({code:'INVALID_ARGUMENT', message:'Invalid command name'});}
    if (name !== 'roomWorkflows.change' && name!=='rooms.change') return;
    const projectId=(body as {projectId?:unknown} | null)?.projectId;
    if (typeof projectId!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(projectId))
        throw new BusError({code:'INVALID_ARGUMENT',message:'Invalid workflow project'});
    const app=await runtime;
    if (name==='rooms.change' && !app.roomBackend) return;
    const authorize=app.authorizeWorkflowWrite;
    if (!authorize) throw new BusError({code:'UNAVAILABLE',message:'Workflow access unavailable'});
    await authorize(projectId).catch(workflowFailure);
}

export function workflowReceiptAuthorizer(runtime:Promise<ApplicationRuntime>,store:OperationStore):Authorizer {
    return {async authorize(auth,action,scope) {
        if (action.kind!=='operation' || !['roomWorkflows.change','rooms.change'].includes(scope ?? '')) return true;
        const receipt=await store.get(auth.userId,action.target);
        if (!receipt?.result) return true;
        const projectId=(receipt.result as {projectId?:string}).projectId;
        const authorize=(await runtime).authorizeWorkflowWrite;
        if (scope==='rooms.change' && !(await runtime).roomBackend) return true;
        if (!projectId || !authorize) return false;
        await authorize(projectId).catch(workflowFailure);
        return true;
    }};
}

export function registerRoomWorkflowBus(router:Router,runtime:Promise<ApplicationRuntime>) {
    const operator=async()=>{
        const port=(await runtime).roomWorkflows;
        if (!port) throw new BusError({code:'UNAVAILABLE',message:'Workflow service unavailable'});
        return port;
    };
    router.registerQuery('roomWorkflows.inspectSession',async input=>(await operator()).inspectSession(input).catch(workflowFailure));
    router.registerQuery('roomWorkflows.previewRevision',async input=>(await operator()).previewRevision(input).catch(workflowFailure));
    router.registerQuery('roomWorkflows.previewAppend',async input=>(await operator()).previewAppend(input).catch(workflowFailure));
    router.registerQuery('roomWorkflows.readSnapshot',async input=>(await operator()).readSnapshot(input).catch(workflowFailure));
    router.registerQuery('roomWorkflows.readSource',async input=>(await operator()).readSource(input).catch(workflowFailure));
    router.registerQuery('roomWorkflows.listRuns',async input=>(await operator()).listRuns(input).catch(workflowFailure));
    router.registerQuery('roomWorkflows.preview',async input=>(await operator()).preview(input).catch(workflowFailure));
    router.registerQuery('roomWorkflows.readBranch',async input=>(await operator()).readBranch(input).catch(workflowFailure));
    router.registerQuery('roomWorkflows.readEntries',async input=>(await operator()).readEntries(input).catch(workflowFailure));
    router.registerQuery('roomWorkflows.fetchBlobLines',async input=>(await operator()).fetchBlobLines(input).catch(workflowFailure));
    router.registerQuery('roomWorkflows.readAudit',async input=>(await operator()).readAudit(input).catch(workflowFailure));
    router.registerQuery('roomWorkflows.listAudit',async input=>(await operator()).listAudit(input).catch(workflowFailure));
    router.registerCommand('roomWorkflows.change',async (input,ctx)=>{
        if (input.operationId!==ctx.operationId) throw new BusError({code:'INVALID_ARGUMENT',message:'Workflow operation ID mismatch'});
        const result=await (await operator()).change(input).catch(workflowFailure);
        return {...result,projectId:input.projectId};
    });
}
