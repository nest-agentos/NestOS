import {sha256HexSync} from '@nestos/common';
import {RoundLog,type PersistedRound} from '@nestos/llm-session';
import {assistantResponseText,historyAttachment,type ISessionRepository} from '@nestos/llm-session/contracts';
import type {WorkflowMaterialOption,WorkflowSessionRef,WorkflowSessionSelection} from '@nestos/app-contracts/services';
import type {SuperadminSessionSummary} from '@nestos/app-contracts/superadmin';
import {fail} from './rules';

type Material=WorkflowMaterialOption & {text:string;attachment?:{name:string;hash?:string;size?:number}};
const encoder=new TextEncoder();
const makeKey=(round:string,kind:string,index:number)=>JSON.stringify([round,kind,index]);

function roundMaterials(round:PersistedRound):Material[] {
    if (round._deleted || round.exposure && round.exposure!=='public') return [];
    const rows:Material[]=[],messages:string[]=[];
    const put=(kind:Material['kind'],index:number,text:string,label=text.slice(0,100))=>{
        rows.push({kind,key:makeKey(round.id,kind,index),label,text});
    };
    for (const [index,message] of round.input.entries()) {
        if (message.role!=='user') continue;
        const text=typeof message.content==='string'?message.content:message.content.flatMap(p=>p.type==='text'?[p.text]:[]).join('');
        if (text) {put('user',index,text);messages.push(text);}
        for (const [n,file] of (message.attachments ?? []).entries()) {
            const stored=historyAttachment(file),name=stored.name.replace(/^@asset\//,'');
            if (!name || name==='.' || name==='..' || /[\\/\u0000]/.test(name)) continue;
            rows.push({kind:'attachment',key:JSON.stringify([round.id,'attachment',index,n]),label:name,text:name,
                attachment:{name,hash:stored.content?.sha256,size:stored.content?.bytes ?? stored.size}});
        }
    }
    const response=assistantResponseText(round);
    if (response) {put('assistant',0,response);messages.push(response);}
    if (messages.length) put('round',0,messages.join('\n\n'),new Date(round.createdAt).toISOString()+' · '+messages[0]!.slice(0,72));
    return rows;
}

export class WorkflowSessionMaterials {
    constructor(private readonly repository:ISessionRepository,private readonly open:(id:string)=>Promise<SuperadminSessionSummary>) {}
    async binding(project:string,ref:WorkflowSessionRef) {
        if (project!=='root' || !ref || !/^[\w-]{1,128}$/.test(ref.sessionId) || typeof ref.branch!=='string') return fail('EACCES');
        const session=await this.open(ref.sessionId);
        if (session.archivedAt!==undefined) return fail('WORKFLOW_SESSION_ARCHIVED');
        return {sessionId:ref.sessionId,branch:ref.branch,epoch:session.workflowEpoch ?? String(session.createdAt)};
    }
    private async *rounds(ref:WorkflowSessionRef) {
        const manifest=await this.repository.getManifest(ref.sessionId);
        if (!Object.hasOwn(manifest.branches,ref.branch)) return fail('WORKFLOW_SESSION_BRANCH_NOT_FOUND');
        const log=new RoundLog(this.repository,ref.sessionId),seen=new Set<string>();
        let id=manifest.branches[ref.branch];
        while (id) {
            if (seen.has(id)) return fail('WORKFLOW_SESSION_HISTORY_CHANGED');
            seen.add(id);
            const round=await log.readRound(id,ref.branch,manifest);
            if (!round || round.sessionId!==ref.sessionId) return fail('WORKFLOW_SESSION_HISTORY_CHANGED');
            yield round;
            id=round.historyParentIds[0];
        }
    }
    async catalog(ref:WorkflowSessionRef,after?:string) {
        const options:WorkflowMaterialOption[]=[];
        let matched=!after,count=0,last:string|undefined;
        for await (const round of this.rounds(ref)) {
            if (!matched) {matched=after===round.id;continue;}
            if (count++===12) return {options,next:last};
            for (const {key,label,kind} of roundMaterials(round)) options.push({key,label,kind});
            last=round.id;
        }
        if (!matched) return fail('WORKFLOW_SESSION_HISTORY_CHANGED');
        return {options};
    }
    async resolve(project:string,source:WorkflowSessionSelection) {
        const binding=await this.binding(project,source);
        if (!Array.isArray(source.keys) || !source.keys.every(key=>typeof key==='string')) return fail('INVALID_SESSION_SELECTION');
        const wanted=new Set(source.keys),found=new Map<string,Material>();
        if (wanted.size!==source.keys.length) return fail('INVALID_SESSION_SELECTION');
        if (wanted.size) for await (const round of this.rounds(source)) {
            for (const item of roundMaterials(round)) if (wanted.has(item.key)) found.set(item.key,item);
            if (found.size===wanted.size) break;
        }
        if (found.size!==wanted.size) return fail('WORKFLOW_SESSION_HISTORY_CHANGED');
        const materials=await Promise.all(source.keys.map(key=>this.load(source.sessionId,found.get(key)!)));
        return {binding,materials};
    }
    private async load(id:string,material:Material) {
        const file=material.attachment,blob=file && await this.repository.readSessionAsset(id,file.name);
        if (file && !blob) return fail('WORKFLOW_ATTACHMENT_NOT_FOUND');
        if (blob && blob.size>2097152) return fail('BLOB_TOO_LARGE');
        const bytes=blob?new Uint8Array(await blob.arrayBuffer()):encoder.encode(material.text);
        if (bytes.length>2097152) return fail('BLOB_TOO_LARGE');
        const sha=sha256HexSync(bytes);
        if ((file?.hash && file.hash!==sha) || (file?.size!==undefined && file.size!==bytes.length)) return fail('WORKFLOW_ATTACHMENT_CHANGED');
        const body=file?file.name:material.text.slice(0,2048);
        return {key:material.key,title:material.label,body,sha,bytes};
    }
}
