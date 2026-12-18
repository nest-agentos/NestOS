import {invokeResource,resourceOperationKey,resourceRoots,resourceTemplates,resourceTools,type ResourceContext} from '@nestos/app-core';
import {disclosed} from './mcp-disclosure';
import {randomUUID} from 'node:crypto';
import type {AuditEvent,AuditPort} from '../logging/audit-log';

type Input = Record<string,unknown>;
type Call = {id?:string | number;method:string;params:Input};
type Request = {context: ResourceContext; audit:AuditPort;
    release?:(tool:string,input:Input,data:unknown)=>unknown};
export const protocols=['2025-11-25','2025-06-18','2025-03-26'];
const error=(id:Call['id']|null, code:number,message:string)=>({jsonrpc:'2.0',id,error:{code,message}});
const object=(value:unknown):value is Input=>!!value && typeof value==='object' && !Array.isArray(value);

function parse(input:Input):Call | undefined {
    const {id,method,params={}}=input;
    if (Object.keys(input).some(key=>!['jsonrpc','id','method','params'].includes(key))) return;
    if (input.jsonrpc!=='2.0'||typeof method!=='string'||!object(params)) return;
    if (method.startsWith('notifications/'))return id===undefined ? {method,params}:undefined;
    if (typeof id==='string' && id.length<=128 || typeof id==='number' && Number.isSafeInteger(id)) return {id,method,params};
}
const methods:Record<string,readonly string[]>={
    'initialize':['protocolVersion','capabilities','clientInfo'],'ping':[],'notifications/initialized':[],
    'tools/list':[],'resources/list':[],'resources/templates/list':[],
    'tools/call':['name','arguments'],'resources/read':['uri']
};

function validParams({method,params}:Call) {
    if(!Object.hasOwn(methods,method))return true;
    if(Object.keys(params).some(k=>k!=='_meta'&&!methods[method].includes(k)))return false;
    if(Object.hasOwn(params,'_meta')&&!object(params._meta))return false;
    if(method==='tools/call')return typeof params.name==='string'&&(!Object.hasOwn(params,'arguments')||object(params.arguments));
    if(method==='resources/read')return typeof params.uri==='string';
    return true;
}

function request(args:Input, resource:boolean) {
    if (!resource) return {name:args.name,args:args.arguments??{}};
    const uri=args.uri;
    if (typeof uri!=='string'||!uri.startsWith('nestos:///')) throw new Error('Invalid resource URI');
    const path=uri.slice('nestos://'.length);
    const directory=!path.includes('/',1) || path.startsWith('/mail/collections/')&&!path.endsWith('/body');
    return {name:directory?'fs_list':'fs_read',args:{path}};
}

export function mcpErrorCode(error:unknown) {
    const value=error as {code?:unknown;remoteCode?:unknown};
    const code=value?.remoteCode??value?.code;
    if (typeof code==='string' && /^(?:[A-Z][A-Z0-9_]{1,63})$/.test(code)) return code;
    return 'MCP_OPERATION_FAILED';
}

function refusal(cause:unknown) {
    const code=mcpErrorCode(cause);
    const layer=code==='RESOURCE_INPUT_INVALID'||code==='INVALID_OPERATION_ID'?'input'
        :code==='RESOURCE_DISCLOSURE_DENIED'?'disclosure'
        :code==='MCP_AUDIT_UNAVAILABLE'?'audit'
        :code.startsWith('MCP_GRANT_')?'grant'
        :code==='RESOURCE_ACCESS_DENIED'||code==='EACCES'?'resource':undefined;
    return layer?{code,reasonCode:code,deniedLayer:layer}:{code};
}

async function durable(audit:AuditPort,entry:AuditEvent) {
    if (!audit.writeBusiness) throw Object.assign(new Error(),{code:'MCP_AUDIT_UNAVAILABLE'});
    try {await audit.writeBusiness({...entry,eventId:randomUUID()});}
    catch {throw Object.assign(new Error(),{code:'MCP_AUDIT_UNAVAILABLE'});}
}

async function auditedOperationId({context,audit}:Request, input:Input) {
    try {return resourceOperationKey(context,input.operationId);}
    catch (cause) {
        const {clientId,grantId,userId,sessionId}=context;
        await durable(audit,{clientId,grantId,userId,sessionId,operationId:randomUUID(),event:'mcp.operation',
            stage:'validate',operation:'unknown',result:'failure',...refusal(cause)});
        throw cause;
    }
}

async function invoke({context,audit}:Request, name:string, input:Input) {
    const started=Date.now(), {clientId,grantId,userId,sessionId,revision:authorizationRevision}=context;
    const allowed=resourceTools(context).some(tool=>tool.name===name);
    const operationId=await auditedOperationId({context,audit},input);
    const entry={clientId,grantId,userId,sessionId,authorizationRevision,operationId,taskId:operationId,
        event:'mcp.operation',initiatorId:clientId,targetScope:grantId,operation:allowed?name:'unknown'};
    await durable(audit,{...entry,stage:'request',result:'started'});
    try {
        const audited:ResourceContext={...context,
            auditChild: (taskId,batchId,targetId)=>durable(audit,{...entry,event:'mcp.delegation',stage:'child',
                result:'admitted',taskId,batchId,targetId,targetKind:'session',durationMs:Date.now()-started})};
        const value=await invokeResource(audited,operationId,name,input);
        const meta=object(value) ? value : {};
        await durable(audit,{...entry,stage:'complete',result:'success',durationMs:Date.now()-started,
            confirmationId:typeof meta.requestId==='string'?meta.requestId:undefined,
            batchId:typeof meta.batchId==='string'?meta.batchId:undefined,
            count:typeof meta.total==='number'?meta.total:undefined});
        return disclosed(context,value);
    } catch (cause) {
        await durable(audit,{...entry,stage:'execute',result:'failure',...refusal(cause),durationMs:Date.now()-started});
        throw cause;
    }
}

async function execute(host:Request, call:Call) {
    const resource=call.method==='resources/read';
    try {
        const {name,args}=request(call.params,resource);
        if (typeof name!=='string'||!object(args)) return error(call.id,-32602,'Invalid parameters');
        const value=await invoke(host,name,args);
        const text=JSON.stringify(host.release ? host.release(name,args,value) : value);
        const result=resource ? {contents:[{uri:call.params.uri,mimeType:'application/json',text}]} : {content:[{type:'text',text}]};
        return {jsonrpc:'2.0',id:call.id,result};
    } catch (cause) {
        const details=refusal(cause);
        if(!resource)return {jsonrpc:'2.0',id:call.id,result:{isError:true,content:[{type:'text',text:JSON.stringify(details)}]}};
        const result=error(call.id,-32002,details.code);
        return 'deniedLayer' in details ? {...result,error:{...result.error,data:details}} : result;
    }
}

function describe(host:Request,call:Call) {
    const {context}=host;
    switch(call.method) {
        case 'initialize': {
            const requested=String(call.params.protocolVersion);
            return {protocolVersion:protocols.includes(requested)?requested:protocols[0],
                capabilities:{tools:{},resources:{}},serverInfo:{name:'nestos-resources',version:'1.0.0'}};
        }
        case 'ping': return {};
        case 'tools/list': return {tools:resourceTools(context)};
        case 'resources/list': {
            context.require('tools.use','fs_list');
            return {resources:resourceRoots(context).map(name=>({name,uri:'nestos://'+name,mimeType:'application/json'}))};
        }
        case 'resources/templates/list': return {resourceTemplates:resourceTemplates(context)};
    }
}

export async function processMcpMessage(host:Request,input:Input) {
    const call=parse(input);
    if (!call) return error(null,-32600,'Invalid request');
    if (!validParams(call)) return error(call.id??null,-32602,'Invalid parameters');
    if (call.id===undefined) return;
    if (call.method==='tools/call'||call.method==='resources/read') return execute(host,call);
    const result=describe(host,call);
    return result ? {jsonrpc:'2.0',id:call.id,result} : error(call.id,-32601,'Method not found');
}
