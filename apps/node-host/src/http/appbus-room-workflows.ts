import {BusError} from '@nestos/appbus/core';
import type {AppBusServerRouter,ResourceAccess} from '@nestos/appbus/server';
import type {ApplicationRuntime} from '@nestos/app-core';
import {roomWorkflowsModule, type NESTOS_APPBUS_CONTRACT} from '@nestos/app-transport/http';

type Router = AppBusServerRouter<typeof NESTOS_APPBUS_CONTRACT>;

function workflowFailure(error: unknown): never {
    if (error instanceof BusError) throw error;
    const code = (error as {code?: unknown})?.code;
    if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(code)) throw error;
    if (['EACCES','EPERM','FORBIDDEN'].includes(code)) throw new BusError({code:'FORBIDDEN',message:'Workflow access denied'});
    const status = code.endsWith('_NOT_FOUND') || code==='ENOENT' ? 'NOT_FOUND'
        : code.includes('INVALID') ? 'INVALID_ARGUMENT' : 'CONFLICT';
    throw new BusError({code:status, message:code, details:{workflowCode:code,domainCode:code}});
}

export async function authorizeWorkflowResource(runtime: Promise<ApplicationRuntime>, access: ResourceAccess) {
    const {name, resource, record} = access;
    if (name !== 'roomWorkflows.change' && name !== 'rooms.change') return;
    const projectId = resource?.id ?? (record?.result as {projectId?: string} | undefined)?.projectId;
    if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(projectId))
        throw new BusError({code: record ? 'FORBIDDEN' : 'INVALID_ARGUMENT', message: 'Invalid workflow project'});
    const app = await runtime;
    if (name === 'rooms.change' && !app.roomBackend) return;
    if (!app.authorizeWorkflowWrite) throw new BusError({code:'UNAVAILABLE',message:'Workflow access unavailable'});
    await app.authorizeWorkflowWrite(projectId).catch(workflowFailure);
}

export function registerRoomWorkflowBus(router:Router,runtime:Promise<ApplicationRuntime>) {
    const operator=async()=>{
        const port=(await runtime).roomWorkflows;
        if (!port) throw new BusError({code:'UNAVAILABLE',message:'Workflow service unavailable'});
        return port;
    };
    router.bind({...roomWorkflowsModule, commands: {}}, {resolve: operator, errors: workflowFailure});
    router.registerCommand('roomWorkflows.change',async input=>{
        const result=await (await operator()).change(input).catch(workflowFailure);
        return {...result,projectId:input.projectId};
    });
}
