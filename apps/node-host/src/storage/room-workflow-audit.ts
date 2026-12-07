import {createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {link,open,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import type {AuditPayload,AuditSpan,InvocationIdentity} from '@nestos/app-contracts/services';
import {privateDirectory} from '../runtime/paths';
import {type WorkflowDatabase,writeTransaction} from './room-workflow-schema';

type Subject=Pick<InvocationIdentity,'runId'|'branchId'> & Partial<InvocationIdentity>;
type Entry={metadata:string; encrypted_payload:Uint8Array};
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
function fail(code:string):never {throw Object.assign(new Error(code),{code});}

export async function workflowAuditKey(root:string,project:string) {
    const directory=await privateDirectory(join(root,'.audit-keys')), path=join(directory,project);
    const read=async()=>{
        const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
        try {
            const stat=await fd.stat();
            if (!stat.isFile() || stat.size!==32 || stat.mode&0o077) return fail('WORKFLOW_AUDIT_KEY_INVALID');
            return await fd.readFile();
        } finally {await fd.close();}
    };
    try {return await read();} catch (error) {if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error;}
    const temp=join(directory,randomUUID()+'.tmp'), fd=await open(temp,'wx',0o600);
    try {
        try {await fd.writeFile(randomBytes(32));await fd.sync();} finally {await fd.close();}
        try {await link(temp,path);} catch (error) {if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;}
        const dir=await open(directory,'r'); try {await dir.sync();} finally {await dir.close();}
    } finally {await unlink(temp);}
    return read();
}

export class WorkflowAudit {
    constructor(private readonly db:WorkflowDatabase,private readonly projectId:string,private readonly key:Buffer,
        private readonly retentionMs:number) {}

    record(subject:Subject,operationId:string,kind:AuditSpan['kind'],payload:AuditPayload,turnId?:string) {
        const append=()=>this.recordTrace(subject,operationId,kind,payload,turnId);
        return this.db.isTransaction ? append() : writeTransaction(this.db,append);
    }

    private recordTrace(subject:Subject,operationId:string,kind:AuditSpan['kind'],payload:AuditPayload,turnId?:string) {
        const {runId,branchId,nodeId,invocationId}=subject;
        let parent:string|undefined;
        const ancestors=[['run',runId],['branch',branchId],['node',nodeId],['invocation',invocationId],['turn',turnId]] as const;
        for (const [level,id] of ancestors) {
            if (!id) continue;
            const group=sha(JSON.stringify([parent,level,id]));
            this.append(subject,group,parent,level,id,{},turnId,true);
            parent=group;
        }
        const spanId=sha(JSON.stringify([parent,kind,operationId]));
        this.append(subject,spanId,parent,kind,operationId,payload,turnId,false);
        return spanId;
    }

    private append(subject:Subject,spanId:string,parent:string|undefined,kind:AuditSpan['kind'],operationId:string,
        payload:AuditPayload,turnId:string|undefined,group:boolean) {
        if (this.db.prepare('SELECT 1 FROM audit_spans WHERE span_id=?').get(spanId)) return;
        const now=Date.now(),expiresAt=now+this.retentionMs;
        const span:AuditSpan={projectId:this.projectId,rootRunId:subject.runId,runId:subject.runId,branchId:subject.branchId,
            nodeId:group && ['run','branch'].includes(kind)?undefined:subject.nodeId,
            invocationId:group && ['run','branch','node'].includes(kind)?undefined:subject.invocationId,
            turnId:!group || kind==='turn'?turnId:undefined,spanId,parentSpanId:parent,kind,operationId,
            encryptedPayloadRef:spanId,createdAt:new Date(now).toISOString(),expiresAt:new Date(expiresAt).toISOString()};
        const metadata=JSON.stringify(span);
        this.db.prepare('INSERT OR IGNORE INTO audit_spans VALUES (?,?,?,?,?,?)')
            .run(spanId,subject.runId,parent ?? null,this.encrypt(metadata,payload),expiresAt,metadata);
    }

    encrypt(metadata:string,payload:unknown):Buffer {
        const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',this.key,iv);
        cipher.setAAD(Buffer.from(metadata));
        const body=Buffer.concat([cipher.update(JSON.stringify(payload),'utf8'),cipher.final()]);
        return Buffer.concat([iv,cipher.getAuthTag(),body]);
    }

    decrypt(metadata:string,bytes:Uint8Array):unknown {
        try {
            const data=Buffer.from(bytes),decipher=createDecipheriv('aes-256-gcm',this.key,data.subarray(0,12));
            decipher.setAAD(Buffer.from(metadata));decipher.setAuthTag(data.subarray(12,28));
            return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString('utf8'));
        } catch {return fail('AUDIT_INTEGRITY');}
    }

    list(run:string,after:string,limit:number,filter:Partial<Pick<AuditSpan,'turnId'|'kind'|'invocationId'>>={}):AuditSpan[] {
        if (!Number.isSafeInteger(limit) || limit<1 || limit>100) return fail('INVALID_AUDIT_PAGE');
        const keys=(['turnId','kind','invocationId'] as const).filter(k=>filter[k]!==undefined);
        const where=keys.map(k=>` AND json_extract(metadata,'$.${k}')=?`).join('');
        const rows=this.db.prepare('SELECT metadata FROM audit_spans WHERE run_id=? AND span_id>? AND expires_at>?'+where+' ORDER BY span_id LIMIT ?')
            .all(run,after,Date.now(),...keys.map(k=>filter[k]!),limit) as {metadata:string}[];
        return rows.map(row=>JSON.parse(row.metadata) as AuditSpan);
    }

    read(run:string,id:string):{span:AuditSpan;payload:AuditPayload} {
        const row=this.db.prepare('SELECT metadata,encrypted_payload FROM audit_spans WHERE run_id=? AND span_id=? AND expires_at>?')
            .get(run,id,Date.now()) as Entry|undefined;
        if (!row) return fail('AUDIT_SPAN_NOT_FOUND');
        try {
            const span=JSON.parse(row.metadata) as AuditSpan;
            if (span.runId!==run || span.projectId!==this.projectId || span.spanId!==id) return fail('AUDIT_INTEGRITY');
            return {span,payload:this.decrypt(row.metadata,row.encrypted_payload) as AuditPayload};
        } catch {return fail('AUDIT_INTEGRITY');}
    }

    collect() {
        this.db.prepare(`DELETE FROM audit_spans WHERE span_id IN (SELECT a.span_id FROM audit_spans a
            WHERE expires_at<=? AND NOT EXISTS (SELECT 1 FROM audit_spans c WHERE c.parent_span_id=a.span_id) LIMIT 256)`).run(Date.now());
    }
}
