import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {z} from 'zod';
import {CellsMcpTunnel,supportsMcpProxy,type ProxyRequest,type ProxyResponse} from '@nestos/cells-driver';
import {FSError} from '@nestos/vfs-core';
import type {McpIdentity,McpLease} from '../storage/mcp-grants';
import {McpGateway,type McpServices} from './mcp-gateway';
import {mcpErrorCode} from './mcp-protocol';

const bind=z.strictObject({action:z.literal('bindProxy'),operationId:z.uuid(),grantId:z.uuid(),
    projectId:z.string().regex(/^[\w-]{1,128}$/),nativeSessionId:z.string().regex(/^[\w-]{1,128}$/).optional(),
    nativeProfileId:z.string().regex(/^[\w-]{1,128}$/).optional()})
    .refine(command=>!!command.nativeSessionId===!!command.nativeProfileId);
const refused=()=>new FSError('EACCES','MCP proxy unavailable');
export interface ProxySource {
    endpoint:string;serverId:string;principalId:string;authorizationRevision:string;
    projectId:string;revision:number;username?:string;
    credential():Promise<string>;
    tunnelKey():Promise<string>;
    verify():Promise<void>;
    watch(close:()=>void):()=>void;
}
export type ResolveProxy=(userId:string,projectId:string,nativeProfileId?:string)=>Promise<ProxySource>;

async function connect(source:ProxySource) {
    const base=new URL(source.endpoint.replace(/\/?$/,'/'));
    if(base.username||base.password||base.search||base.hash)throw refused();
    if(base.protocol!=='https:'&&!(base.protocol==='http:'&&['127.0.0.1','[::1]'].includes(base.hostname)))throw refused();
    const [secret,tunnelKey]=await Promise.all([source.credential(),source.tunnelKey()]);
    if(!/^[\w-]{43}$/.test(tunnelKey)||tunnelKey===secret)throw refused();
    if(!secret||source.username?.match(/[:\r\n]/))throw refused();
    const authorization=source.username===undefined?'Bearer '+secret:'Basic '+Buffer.from(source.username+':'+secret).toString('base64');
    const headers={authorization,'x-cells-principal':source.principalId,'x-cells-grant-revision':source.authorizationRevision};
    const response=await fetch(new URL('v1/capabilities',base),{headers,signal:AbortSignal.timeout(5000),redirect:'error'});
    if(!response.ok)throw refused();
    const {node}=await response.json() as {node?:{serverId:string;authorization?:{principalId:string;revision:string}}};
    if(!supportsMcpProxy(node)||node?.serverId!==source.serverId||node.authorization?.principalId!==source.principalId
        ||node.authorization.revision!==source.authorizationRevision)throw refused();
    await source.verify();
    const url=new URL('v1/nestos/mcp/tunnel',base);
    url.protocol=base.protocol==='https:'?'wss:':'ws:';
    // Node's WebSocket implementation accepts an authenticated upgrade via WebSocketInit.
    const Socket=WebSocket as unknown as new (url:URL,init:{headers:Record<string,string>})=>WebSocket;
    return {socket:new Socket(url,{headers:{...headers,'x-nestos-tunnel-key':tunnelKey}}),endpoint:new URL('api/mcp',base).href};
}

type Binding={lease:McpLease;source:ProxySource;id:string;operationId:string;ready:boolean};
type Send=(reply:ProxyResponse)=>Promise<void>;

export class McpProxies {
    private readonly active=new Map<string,CellsMcpTunnel>();
    constructor(private readonly services:McpServices,private readonly gateway:McpGateway,private readonly resolve?:ResolveProxy){}

    connected(id:string) {
        return this.active.has(id);
    }

    async bind(identity:McpIdentity,input:unknown) {
        const command=bind.safeParse(input).data;
        if(!command||!this.resolve)throw refused();
        const {operationId,grantId,projectId,nativeSessionId,nativeProfileId}=command;
        const lease=await this.services.grants.bind(identity,grantId);
        let tunnel:CellsMcpTunnel|undefined;
        try {
            await this.gateway.verifyBinding(lease);
            const source=await this.resolve(identity.userId,projectId,nativeProfileId);
            const binding={source,lease,id:randomUUID(),operationId,ready:false};
            const token='nmp_'+randomBytes(32).toString('base64url');
            await this.record(binding,'register','started');
            const opened=await connect(source);
            tunnel=this.create(binding,token,opened.socket,nativeSessionId,nativeProfileId);
            await tunnel.register();
            await this.record(binding,'register','success');
            await Promise.all([source.verify(),this.gateway.verifyBinding(lease)]);
            tunnel.signal.throwIfAborted();
            binding.ready=true;
            return {token,endpoint:opened.endpoint,expiresAt:lease.grant.expiresAt};
        } catch(error) {
            tunnel?.close(); lease.dispose();
            this.services.audit.write({event:'mcp.binding',stage:'register',result:'failure',operationId,
                code:mcpErrorCode(error),userId:identity.userId,grantId});
            throw refused();
        }
    }

    private create(binding:Binding,token:string,socket:WebSocket,nativeSessionId?:string,nativeProfileId?:string) {
        const {source,lease,id}=binding;
        const registration={proxyBindingId:id,proxyCredentialHash:createHash('sha256').update(token).digest('hex'),
            projectId:source.projectId,revision:source.revision,ttlMs:lease.grant.expiresAt-Date.now(),nativeSessionId,nativeProfileId};
        const tunnel=new CellsMcpTunnel(socket,registration,(input,signal,send)=>this.request(binding,input,signal,send));
        const key=lease.grant.id;
        if(this.active.has(key)||lease.signal.aborted){socket.close();throw refused();}
        this.active.set(key,tunnel);
        const close=()=>tunnel.close();
        let stopWatch=()=>{};
        lease.signal.addEventListener('abort',close,{once:true});
        tunnel.signal.addEventListener('abort',()=>{
            stopWatch();
            lease.signal.removeEventListener('abort',close);
            this.active.delete(key);
            lease.dispose();
            void this.record(binding,'release','closed').catch(()=>this.services.audit.write({event:'mcp.binding',
                stage:'release',result:'failure',code:'MCP_AUDIT_UNAVAILABLE',grantId:key,operationId:binding.operationId}));
        },{once:true});
        try {stopWatch=source.watch(close);}
        catch(error) {close();throw error;}
        return tunnel;
    }

    private async request(binding:Binding,input:ProxyRequest,signal:AbortSignal,send:Send) {
        const {lease,source,id}=binding;
        if(!binding.ready)throw refused();
        const check=async()=>{
            try {await source.verify();await lease.verify();}
            catch(error){if(!lease.signal.aborted)this.active.get(lease.grant.id)?.close();throw error;}
        };
        await check();
        const {method,headers,body}=input;
        await this.gateway.handle(lease,{method,headers,bindingId:id,signal,read:async()=>Buffer.from(body,'base64')},
            async output=>{await check();signal.throwIfAborted();await send(output);});
    }

    private async record({source,lease,id,operationId}:Binding,stage:string,result:string) {
        const {userId,id:grantId}=lease.grant;
        if(!this.services.audit.writeBusiness)throw refused();
        await this.services.audit.writeBusiness({event:'mcp.binding',operation:'mcp.bind',eventId:randomUUID(),operationId,
            userId,grantId,targetId:id,cellsServerId:source.serverId,cellsPrincipalId:source.principalId,
            cellsProjectId:source.projectId,stage,result});
    }
}
