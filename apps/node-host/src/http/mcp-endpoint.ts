import {randomUUID} from 'node:crypto';
import {checkResourceGrant,type ApplicationRuntime,type ResourceContext} from '@nestos/app-core';
import {FSError} from '@nestos/vfs-core';
import {MCP_GRANTS_ENDPOINT} from '@nestos/app-contracts/user-permissions';
import type {AuditPort} from '../logging/audit-log';
import type {McpGrants,McpIdentity,McpLease} from '../storage/mcp-grants';
import type {UserModulePermissions} from '../storage/user-module-permissions';
import {serveMcpGrants} from './mcp-grants-api';
import {processMcpMessage,mcpErrorCode,protocols} from './mcp-protocol';
import {json,readJson} from './http-response';
import type {IncomingMessage,ServerResponse} from './message-types';

interface Options {
    grants:McpGrants;
    modules:UserModulePermissions;
    audit:AuditPort;
    runtime(userId:string):Promise<ApplicationRuntime>;
}

function credentials(request:IncomingMessage) {
    const header=request.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw new FSError('EACCES','Missing MCP credential');
    return header.slice(7);
}

async function contextFor(options:Options, lease:McpLease, signal:AbortSignal):Promise<ResourceContext> {
    const {userId,clientId,sessionId,branch,id:grantId,revision,scopes,filesRevision}=lease.grant;
    const runtime=await options.runtime(userId), gate=options.modules.forUser(userId);
    const verify=async()=>{
        signal.throwIfAborted();
        await lease.verify();
        const revision=await checkResourceGrant(runtime,userId,sessionId,branch,scopes);
        if (revision!==filesRevision) throw new FSError('EACCES','Session mounts changed');
        signal.throwIfAborted();
    };
    await verify();
    return {runtime,userId,clientId,sessionId,branch,grantId,revision,scopes,filesRevision,signal,verify,require:gate.require};
}

async function dispatch(options:Options,lease:McpLease,request:IncomingMessage,response:ServerResponse) {
    if (request.method!=='POST') {
        response.setHeader('Allow','POST');
        return json(response,405,{code:'MCP_POST_REQUIRED'});
    }
    const version=request.headers['mcp-protocol-version'];
    if (version!==undefined && !protocols.includes(String(version))) return json(response,400,{code:'MCP_VERSION_UNSUPPORTED'});
    if (!/^application\/json(?:\s*;.*)?$/i.test(request.headers['content-type']??'')) return json(response,415,{code:'MCP_JSON_REQUIRED'});
    const input=await readJson(request,undefined,32*1024);
    const signal=AbortSignal.any([lease.signal,AbortSignal.timeout(600_000)]);
    const context=await contextFor(options,lease,signal);
    const result=await processMcpMessage({context,audit:options.audit},input);
    await context.verify();
    if (!result) {response.writeHead(202);response.end();return;}
    json(response,200,result);
}

/** Per-account quota; independent from the grant count and from model billing. */
export function createMcpEndpoint(options:Options) {
    const inFlight=new Map<string,number>();
    return async (request:IncomingMessage,response:ServerResponse,identity:McpIdentity)=>{
        const {userId}=identity, started=Date.now(), operationId=randomUUID();
        if (request.url===MCP_GRANTS_ENDPOINT)
            return serveMcpGrants(options.grants,request,response,identity,async(id,branch,scopes)=>
                checkResourceGrant(await options.runtime(userId),userId,id,branch,scopes));
        if (request.url!=='/api/mcp') throw new FSError('EINVAL','Unexpected MCP URL');
        if ((inFlight.get(userId)??0)>=12) return json(response,429,{code:'MCP_ACCOUNT_BUSY'});
        inFlight.set(userId,(inFlight.get(userId)??0)+1);
        let lease:McpLease|undefined;
        try {
            lease=await options.grants.acquire(identity,credentials(request));
            await dispatch(options,lease,request,response);
        } catch (error) {
            options.audit.write({event:'mcp.request',operation:'mcp.request',userId,operationId,
                stage:lease?'dispatch':'authenticate',result:'failure',code:mcpErrorCode(error),durationMs:Date.now()-started});
            if (!lease) {response.setHeader('WWW-Authenticate','Bearer');return json(response,401,{code:'MCP_GRANT_DENIED'});}
            return json(response,error instanceof FSError && error.code==='EINVAL'?400:403,{code:'MCP_REQUEST_DENIED'});
        } finally {
            lease?.dispose();
            const count=inFlight.get(userId)!-1;
            if (count) inFlight.set(userId,count); else inFlight.delete(userId);
        }
    };
}
