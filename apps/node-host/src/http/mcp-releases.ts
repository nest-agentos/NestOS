import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {FSError} from '@nestos/vfs-core';
import type {McpGrantInfo,McpRelease} from '@nestos/app-contracts/user-permissions';
import type {ResourceContext} from '@nestos/app-core';
import type {McpIdentity,McpGrants} from '../storage/mcp-grants';
import type {AuditPort} from '../logging/audit-log';

const decision=z.strictObject({action:z.literal('release'),id:z.uuid(),digest:z.string().regex(/^[a-f0-9]{64}$/),
    grantId:z.uuid(),operationId:z.uuid()});
type Ticket={grantId:string;userId:string;approved:boolean;info:McpRelease};
const denied=()=>new FSError('EACCES','MCP release unavailable');
const digest=(data:string)=>createHash('sha256').update(data).digest('hex');

function needsApproval(tool:string,args:Record<string,unknown>) {
    return tool==='session_results'||tool==='fs_read_many'||tool==='fs_read'&&/^\/(mail|files)\//.test(String(args.path));
}

function target(tool:string,args:Record<string,unknown>,payload:Record<string,unknown>) {
    if(tool==='fs_read_many')return '/mail/collections/'+String(args.collectionId)
        +' [offset='+String(args.offset??0)+', limit='+String(args.limit??4)+']';
    if(tool==='fs_read')return String(args.path)+(args.cursor?' [cursor='+digest(String(args.cursor)).slice(0,12)+']':'');
    return String(payload.batchId??args.batchId??args.sourceOperationId??'');
}

/** Nothing sensitive is queued. A fresh authorized read must reproduce the approved target and bytes. */
export class McpReleases {
    private readonly tickets=new Map<string,Ticket>();
    constructor(private readonly store:McpGrants,private readonly audit:AuditPort){}

    private current(userId:string,grantId:string) {
        for(const [id,{info}] of this.tickets)if(info.expiresAt<=Date.now())this.tickets.delete(id);
        return [...this.tickets.values()].filter(ticket=>ticket.userId===userId&&ticket.grantId===grantId);
    }

    list(identity:McpIdentity,grants:McpGrantInfo[]) {
        for(const grant of grants) {
            if(grant.disclosure!=='sensitive'||grant.revokedAt||grant.invalidated||grant.expiresAt<=Date.now())continue;
            grant.releases=this.current(identity.userId,grant.id).filter(t=>!t.approved).map(t=>t.info);
        }
    }

    project(context:ResourceContext,tool:string,args:Record<string,unknown>,data:unknown,expiresAt:number) {
        if(context.disclosure!=='sensitive'||!needsApproval(tool,args))return data;
        const {userId,grantId}=context;
        const rows=this.current(userId,grantId);
        // Per-read transport IDs change on a new invocation. All resource fields and byte content remain pinned.
        const {taskId:_,operationId:_readId,...payload}=data as Record<string,unknown>;
        const body=JSON.stringify(payload);
        const hash=digest(JSON.stringify([grantId,tool,Object.entries(args).sort(([a],[b])=>a.localeCompare(b)),body]));
        const same=rows.find(row=>row.info.digest===hash);
        if(same?.approved) {
            this.tickets.delete(same.info.id);
            return data;
        }
        if(!same&&(rows.length>=8||this.tickets.size>=1024))throw denied();
        const resource=target(tool,args,payload);
        const info=same?.info??{id:randomUUID(),tool,resource,bytes:Buffer.byteLength(body),digest:hash,
            expiresAt:Math.min(expiresAt,Date.now()+120_000)};
        if(!same)this.tickets.set(info.id,{userId,grantId,info,approved:false});
        return {status:'pending_disclosure',releaseId:info.id,expiresAt:info.expiresAt};
    }

    async approve(identity:McpIdentity,input:unknown) {
        const command=decision.safeParse(input).data;
        if(!command||!this.audit.writeBusiness)throw denied();
        const {id,grantId,operationId}=command;
        const ticket=this.current(identity.userId,grantId).find(t=>t.info.id===id);
        if(!ticket||ticket.approved||ticket.info.digest!==command.digest)throw denied();
        await this.store.verifyRecipient(identity,grantId);
        await this.audit.writeBusiness({event:'mcp.disclosure',operation:'mcp.release',userId:identity.userId,
            operationId,eventId:randomUUID(),grantId,targetId:ticket.info.digest,bytes:ticket.info.bytes,stage:'approve',result:'admitted'});
        await this.store.verifyRecipient(identity,grantId);
        if(ticket.approved||ticket.info.expiresAt<=Date.now())throw denied();
        ticket.approved=true;
        return {approved:true};
    }
}
