import {McpReleases} from './mcp-releases';
import {randomBytes,randomUUID,verify,createPublicKey} from 'node:crypto';
import {FSError} from '@nestos/vfs-core';
import {checkResourceGrant,type ApplicationRuntime,type ResourceContext} from '@nestos/app-core';
import type {AuditPort} from '../logging/audit-log';
import type {McpGrants,McpLease} from '../storage/mcp-grants';
import type {UserModulePermissions} from '../storage/user-module-permissions';
import {parseUniqueJSON} from '../runtime/strict-json';
import {processMcpMessage,mcpErrorCode,protocols} from './mcp-protocol';

export interface McpServices {
    grants:McpGrants;
    modules:UserModulePermissions;
    audit:AuditPort;
    runtime(userId:string):Promise<ApplicationRuntime>;
}
export interface McpInput {
    method:string;
    headers:Record<string,string|undefined>;
    read(signal:AbortSignal):Promise<Buffer>;
    signal:AbortSignal;
    proof?:string;
    bindingId?:string;
}
export interface McpReply {status:number;headers:Record<string,string>;body:Buffer}
export function reply(status:number, value?:unknown, headers:Record<string,string>={}):McpReply {
    if (value===undefined) return {status,headers,body:Buffer.alloc(0)};
    return {status,headers:{'content-type':'application/json','cache-control':'no-store',...headers},
        body:Buffer.from(JSON.stringify(value))};
}
export const unauthorized=()=>reply(401,{code:'MCP_GRANT_DENIED'},{'www-authenticate':'Bearer'});

function checkHeaders({method,headers}:McpInput) {
    if (method!=='POST') return reply(405,{code:'MCP_POST_REQUIRED'},{allow:'POST'});
    const version=headers['mcp-protocol-version'];
    if (version!==undefined&&!protocols.includes(version)) return reply(400,{code:'MCP_VERSION_UNSUPPORTED'});
    if (!/^application\/json(?:\s*;.*)?$/i.test(headers['content-type']??'')) return reply(415,{code:'MCP_JSON_REQUIRED'});
}

function parse(bytes:Buffer) {
    try {
        const parsed=parseUniqueJSON(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
        if (parsed && typeof parsed==='object'&&!Array.isArray(parsed)) return parsed as Record<string,unknown>;
    } catch { /* Report a fixed code without reflecting any supplied data. */ }
    throw new FSError('EINVAL','Invalid MCP request');
}

async function contextFor(options:McpServices,lease:McpLease,signal:AbortSignal):Promise<ResourceContext> {
    const {userId,clientId,sessionId,branch,id:grantId,revision,scopes,filesRevision,disclosure}=lease.grant;
    const runtime=await options.runtime(userId),gate=options.modules.forUser(userId);
    const check=async(active:McpLease,abort:AbortSignal)=>{
        abort.throwIfAborted();
        await active.verify();
        const current=await checkResourceGrant(runtime,userId,sessionId,branch,scopes);
        if (current!==filesRevision) throw new FSError('EACCES','Session mounts changed');
        abort.throwIfAborted();
    };
    const retainTask=async()=>{
        const task=await lease.retain();
        try {await check(task,task.signal);}
        catch (error) {task.dispose();throw error;}
        return {verify:()=>check(task,task.signal),signal:task.signal,dispose:task.dispose};
    };
    await check(lease,signal);
    return {runtime,userId,clientId,sessionId,branch,grantId,revision,scopes,filesRevision,signal,disclosure,
        verify:()=>check(lease,signal),require:gate.require,retainTask};
}

class Challenges {
    private active=new Map<string,{grantId:string;until:number}>();
    authenticate(lease:McpLease,bytes:Buffer,proof?:string) {
        if (!lease.instanceKey) return proof===undefined ? undefined : unauthorized();
        const now=Date.now(),grantId=lease.grant.id;
        for (const [id,item] of this.active) if(item.until<=now)this.active.delete(id);
        if (!proof) {
            if(this.active.size>=1024)return reply(429,{code:'MCP_ACCOUNT_BUSY'});
            const nonce=randomBytes(32).toString('base64url');
            this.active.set(nonce,{grantId,until:now+30_000});
            return reply(401,{code:'MCP_INSTANCE_PROOF_REQUIRED',nonce},{'www-authenticate':'Bearer'});
        }
        const [nonce,signature]=proof.split('.');
        if(this.active.get(nonce)?.grantId!==grantId)return unauthorized();
        this.active.delete(nonce);
        if(!/^[\w-]{43}\.[\w-]{86}$/.test(proof))return unauthorized();
        const key=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:lease.instanceKey}});
        const input=Buffer.concat([Buffer.from('nestos-mcp-v1\n'+nonce+'\n'),bytes]);
        if(!verify(null,input,key,Buffer.from(signature,'base64url')))return unauthorized();
    }
}

type Window = {until:number; requests:number; bytes:number;active:number};
export class McpGateway {
    private readonly usage=new Map<string,Window>();
    private readonly challenges=new Challenges();
    readonly releases:McpReleases;
    constructor(private readonly services:McpServices){this.releases=new McpReleases(services.grants,services.audit);}

    async verifyBinding(lease:McpLease) {
        await contextFor(this.services,lease,lease.signal);
    }

    private window(key:string) {
        const now=performance.now();
        for(const [id,item] of this.usage) if(item.active===0&&item.until<=now)this.usage.delete(id);
        const value=this.usage.get(key)??{until:0,requests:0,bytes:0,active:0};
        if(value.until<=now)Object.assign(value,{until:now+60_000,requests:0,bytes:0});
        this.usage.set(key,value);
        return value;
    }

    async handle(lease:McpLease,input:McpInput,send:(message:McpReply)=>Promise<void>) {
        const {userId,id:grantId}=lease.grant,started=performance.now(),operationId=randomUUID();
        const usage=[this.window(userId),this.window('grant:'+lease.budgetId)];
        if(usage.some(u=>u.active>=12||u.requests>=600||u.bytes>=16*1024*1024))
            return send(reply(429,{code:'MCP_ACCOUNT_BUSY'}));
        for(const u of usage){u.active++;u.requests++;}
        const signal=AbortSignal.any([lease.signal,input.signal,AbortSignal.timeout(600_000)]);
        const event={event:'mcp.request',operation:'mcp.request',userId,grantId,operationId,targetId:input.bindingId};
        let delivering=false;
        try {
            const result=await this.process(lease,input,signal);
            const output=result.body.length>1048576 ? reply(413,{code:'MCP_RESPONSE_TOO_LARGE'}) : result;
            const bytes=output.body.length;
            if(usage.some(u=>u.bytes+bytes>16*1024*1024))return send(reply(429,{code:'MCP_ACCOUNT_BUSY'}));
            for(const u of usage)u.bytes+=bytes;
            await this.record({...event,stage:'deliver',bytes,status:output.status,result:'admitted',durationMs:Math.round(performance.now()-started)});
            await lease.verify();
            signal.throwIfAborted();
            delivering=true;
            return await send(output);
        } catch(error) {
            this.services.audit.write({...event,stage:'dispatch',result:'failure',code:mcpErrorCode(error),durationMs:Math.round(performance.now()-started)});
            if(delivering)throw error;
            if(input.signal.aborted)return;
            return send(failed(error));
        } finally {for(const u of usage)u.active--;}
    }

    private async record(event:Parameters<AuditPort['write']>[0]) {
        if(!this.services.audit.writeBusiness)throw new FSError('EIO','Audit unavailable');
        await this.services.audit.writeBusiness({...event,eventId:randomUUID()});
    }

    private async process(lease:McpLease,input:McpInput,signal:AbortSignal) {
        const invalid=checkHeaders(input);
        if(invalid)return invalid;
        const bytes=await input.read(signal);
        if(bytes.length>32768)return reply(413,{code:'MCP_REQUEST_TOO_LARGE'});
        const challenge=this.challenges.authenticate(lease,bytes,input.proof);
        if(challenge)return challenge;
        const body=parse(bytes);
        const context=await contextFor(this.services,lease,signal);
        const result=await processMcpMessage({context,audit:this.services.audit,
            release:(name,args,data)=>this.releases.project(context,name,args,data,lease.grant.expiresAt)},body);
        await context.verify();
        return result ? reply(200,result):reply(202);
    }
}

function failed(error:unknown) {
    if(error instanceof FSError && error.code==='EFBIG')return reply(413,{code:'MCP_REQUEST_TOO_LARGE'});
    return reply(error instanceof FSError&&error.code==='EINVAL'?400:403,{code:'MCP_REQUEST_DENIED'});
}
