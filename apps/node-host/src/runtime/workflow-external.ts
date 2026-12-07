import {createHash} from 'node:crypto';
import {MCPServerConnection} from '@nestos/kernel-adapters';
import type {ExternalNode,ExternalRequest,ExternalResult,WorkflowExternalPort} from '@nestos/app-core';
import type {BlackboardEntry} from '@nestos/app-contracts/services';

interface Binding {id:string;project:string;protocol:'A2A'|'MCP';endpoint:string;version:string;tool?:string;tokenEnv?:string;budgetCap:number}
type Remote={kind?:string;id?:string;role?:string;parts?:unknown[];status?:{state?:string};artifacts?:unknown[]};
const fail=(code:string):never=>{throw Object.assign(new Error(code),{code});};

async function readPacket(response:Response) {
    const chunks:Uint8Array[]=[],reader=response.body?.getReader();
    if (!reader) return fail('EXTERNAL_RECEIPT_INVALID');
    let length=0;
    for (;;) {
        const {done,value}=await reader.read();
        if (done) break;
        length+=value.byteLength;
        if (length>2*1024*1024) {await reader.cancel();return fail('BLOB_TOO_LARGE');}
        chunks.push(value);
    }
    try {return JSON.parse(Buffer.concat(chunks,length).toString('utf8')) as {jsonrpc?:string;id?:string;result?:Remote;error?:unknown};}
    catch {return fail('EXTERNAL_RECEIPT_INVALID');}
}

export class NodeWorkflowExternal implements WorkflowExternalPort {
    constructor(private readonly bindings:readonly Binding[],private readonly fetcher:typeof fetch=fetch) {}
    private binding(project:string,executor:ExternalNode) {
        const found=this.bindings.filter(b=>b.project===project && b.id===executor.bindingId && b.protocol===executor.protocol);
        if (found.length!==1) return fail('EXTERNAL_BINDING_NOT_FOUND');
        const b=found[0]!,url=new URL(b.endpoint);
        if (url.username || url.password || url.hash || url.search || (url.protocol!=='https:' && !(url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))
            || !Number.isSafeInteger(b.budgetCap) || b.budgetCap<1 || !b.version || (b.protocol==='MCP' && !b.tool)) return fail('INVALID_EXTERNAL_BINDING');
        return b;
    }
    describe(project:string,executor:ExternalNode) {
        const b=this.binding(project,executor);
        this.credential(b);
        return {revision:createHash('sha256').update(JSON.stringify([b.id,b.project,b.protocol,b.endpoint,b.version,b.tool,b.tokenEnv,b.budgetCap])).digest('hex'),budgetCap:b.budgetCap};
    }
    async send(req:ExternalRequest,entries:readonly BlackboardEntry[]):Promise<ExternalResult> {
        const binding=this.binding(req.project,req.executor);
        const board=entries.map(({entryId,title,kind,body,scopeTag})=>({entryId,title,kind,body,scopeTag}));
        const input={operationId:req.operationId,budgetCap:binding.budgetCap,board};
        if (binding.protocol==='MCP') return this.callMcp(req,binding,input);
        return this.rpc(req,binding,'message/send',{message:{kind:'message',messageId:req.operationId,role:'user',
            parts:[{kind:'data',data:input}]},configuration:{blocking:false,historyLength:0}});
    }
    async poll(req:ExternalRequest,task:string,cancel:boolean):Promise<ExternalResult> {
        const binding=this.binding(req.project,req.executor);
        if (binding.protocol!=='A2A') return fail('EXTERNAL_PROTOCOL_MISMATCH');
        return this.rpc(req,binding,cancel?'tasks/cancel':'tasks/get',{id:task});
    }
    private credential(binding:Binding) {
        if (!binding.tokenEnv) return;
        return process.env[binding.tokenEnv] || fail('EXTERNAL_CREDENTIAL_MISSING');
    }
    private async callMcp(req:ExternalRequest,b:Binding,args:Record<string,unknown>):Promise<ExternalResult> {
        const token=this.credential(b);
        const connection=new MCPServerConnection({name:b.id,transport:'http',url:b.endpoint,timeout:18000,
            ...(token?{auth:{type:'bearer',credentialRef:b.tokenEnv!}}:{})},{resolveCredential:()=>token!,stdioTransport:false});
        try {
            await connection.connect();req.signal.throwIfAborted();
            const result=await connection.callTool(b.tool!,args,{signal:req.signal}) as {isError?:boolean;content?:unknown;structuredContent?:unknown};
            if (!result || result.isError) return {state:'failed',code:'EXTERNAL_TOOL_FAILED'};
            return {state:'completed',data:result.structuredContent ?? result.content ?? fail('EXTERNAL_RECEIPT_INVALID')};
        } finally {await connection.disconnect();}
    }
    private async rpc(req:ExternalRequest,b:Binding,method:string,params:unknown):Promise<ExternalResult> {
        const credential=this.credential(b),headers:Record<string,string>={'Content-Type':'application/json'};
        if (credential) headers.Authorization='Bearer '+credential;
        const response=await this.fetcher(b.endpoint,{method:'POST',headers,redirect:'error',signal:req.signal,
            body:JSON.stringify({jsonrpc:'2.0',id:req.operationId,method,params})}).catch(()=>fail('EXTERNAL_TRANSPORT'));
        if (!response.ok) return fail(response.status===401 || response.status===403?'EACCES':'EXTERNAL_TRANSPORT');
        const packet=await readPacket(response);
        if (packet.jsonrpc!=='2.0' || packet.id!==req.operationId || !packet.result || packet.error) return fail('EXTERNAL_RECEIPT_INVALID');
        const result=packet.result;
        if (result.kind==='message' && result.role==='agent' && Array.isArray(result.parts)) return {state:'completed',data:result.parts};
        if (result.kind!=='task' || typeof result.id!=='string' || !result.id || result.id.length>256) return fail('EXTERNAL_RECEIPT_INVALID');
        if (method!=='message/send' && (params as {id:string}).id!==result.id) return fail('EXTERNAL_RECEIPT_INVALID');
        switch (result.status?.state) {
            case 'completed': return {state:'completed',data:result.artifacts ?? []};
            case 'canceled': return {state:'canceled',code:'EXTERNAL_CANCELED'};
            case 'failed': case 'rejected': return {state:'failed',code:'EXTERNAL_TASK_FAILED'};
            case 'working': case 'submitted': return {state:'pending',taskId:result.id};
            default: return fail('EXTERNAL_STATE_UNSUPPORTED');
        }
    }
}
