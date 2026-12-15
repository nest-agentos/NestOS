import {randomUUID} from 'node:crypto';
import {checkResourceGrant} from '@nestos/app-core';
import {FSError} from '@nestos/vfs-core';
import {MCP_GRANTS_ENDPOINT} from '@nestos/app-contracts/user-permissions';
import type {McpIdentity} from '../storage/mcp-grants';
import {serveMcpGrants} from './mcp-grants-api';
import {mcpErrorCode} from './mcp-protocol';
import {readBytes} from './http-response';
import type {IncomingMessage,ServerResponse} from './message-types';
import {McpGateway,unauthorized,type McpReply,type McpServices} from './mcp-gateway';
import {McpProxies,type ResolveProxy} from './mcp-proxy';

function respond(response:ServerResponse,reply:McpReply) {
    if(response.destroyed||response.headersSent)return;
    response.writeHead(reply.status,{...reply.headers,'content-length':String(reply.body.length)});
    response.end(reply.body);
}

async function read(request:IncomingMessage,signal:AbortSignal) {
    signal.throwIfAborted();
    const abort=()=>request.destroy();
    signal.addEventListener('abort',abort,{once:true});
    try {return await readBytes(request,undefined,32768);}
    finally {signal.removeEventListener('abort',abort);}
}

export function createMcpEndpoint(options:McpServices & {resolveProxy?:ResolveProxy}) {
    const gateway=new McpGateway(options);
    const proxies=new McpProxies(options,gateway,options.resolveProxy);
    return async (request:IncomingMessage,response:ServerResponse,identity:McpIdentity)=>{
        const {userId}=identity;
        if(request.url===MCP_GRANTS_ENDPOINT)
            return serveMcpGrants(options.grants,request,response,identity,async(id,branch,scopes)=>
                checkResourceGrant(await options.runtime(userId),userId,id,branch,scopes),proxies,gateway.releases);
        if(request.url!=='/api/mcp')throw new FSError('EINVAL','Unexpected MCP URL');
        const bearer=request.headers.authorization?.match(/^Bearer (nmg_[\w-]{43})(?:\.([\w-]{43}\.[\w-]{86}))?$/);
        let lease;
        try {lease=await options.grants.acquire(identity,bearer?.[1]??'');}
        catch(error) {
            options.audit.write({event:'mcp.request',operation:'mcp.request',userId,operationId:randomUUID(),
                stage:'authenticate',result:'failure',code:mcpErrorCode(error)});
            return respond(response,unauthorized());
        }
        const stop=new AbortController(),close=()=>stop.abort();
        response.once('close',close);
        try {
            const version=request.headers['mcp-protocol-version'];
            const headers={'content-type':request.headers['content-type'],'mcp-protocol-version':version===undefined?undefined:String(version)};
            await gateway.handle(lease,{method:request.method??'',headers,proof:bearer?.[2],signal:stop.signal,
                read:signal=>read(request,signal)},async result=>respond(response,result));
        } finally {response.removeListener('close',close);lease.dispose();}
    };
}
