import {createModuleLogger,sha256HexSync} from '@nestos/common';
import type {LocalApplicationServices} from '@nestos/app-contracts/services';
import {ContentTransferCommand} from '@nestos/llm-session/contracts';
import {resumeTextSession,submitTextSession} from '../configuration/text-session';

type Phase = 'pending'|'reading'|'analyzing'|'completed'|'failed'|'unknown'|'cancelled';
export interface Group {
    index:number; offset:number; count:number; state:Phase; childSessionId?:string;
    truncated?:number; code?:string; summary?:string; summaryTruncated?:boolean;
}
export interface BatchPlan {
    batchId:string; owner:string; sessionId:string; branch:string; sourceId:string; taskId:string;
    total:number; batchSize:number; concurrency:number; digest:string; retryOf?:string;
}
export interface BatchStore {
    load(key:string):Promise<string|undefined>;
    create(key:string,json:string):Promise<string>;
    authorize():Promise<void>;
}
export interface AnalysisTracking {
    onPlan?(plan:BatchPlan):Promise<void>;
    onChild?(plan:BatchPlan, child:string):Promise<void>;
}
export interface AnalysisHost extends BatchStore, AnalysisTracking {
    services:LocalApplicationServices;
    waitForObservation?<T>(observe:(signal:AbortSignal)=>Promise<T>,options:{confirmLocalStop:boolean}):Promise<T>;
    signal:AbortSignal;
    bindChild(id:string,title:string):Promise<void>;
    title(group:Group):string;
    material(group:Group,signal:AbortSignal):Promise<{source:string;truncated:number}>;
    progress(value:ReturnType<typeof batchView>):Promise<void>;
}
const log=createModuleLogger('session.batch');
const prefix=(id:string)=>'session.batch.'+id;
const groupKey=(id:string,index:number)=>prefix(id)+'.group.'+index;
const fail=(code:string)=>Object.assign(new Error(code),{code});
function codeOf(error:unknown) {
    const value=error as {code?:string;remoteCode?:string};
    const code=value?.remoteCode??value?.code;
    return code && /^[A-Z][A-Z0-9_]{0,62}$/.test(code) ? code : 'SESSION_BATCH_FAILED';
}
export function batchView(plan:BatchPlan,groups:Group[],details=false) {
    const count=(state:Phase)=>groups.filter(g=>g.state===state).reduce((n,g)=>n+g.count,0);
    return {tool:'session_batch',batchId:plan.batchId,collectionId:plan.sourceId,total:plan.total,
        completed:count('completed'),failed:count('failed'),unknown:count('unknown'),cancelled:count('cancelled'),
        truncated:groups.reduce((n,g)=>n+(g.truncated??0),0),
        groups:groups.map(({summary,...row})=>details?{...row,summary}:row)};
}
function groupsFor(plan:BatchPlan) {
    const groups:Group[]=[];
    for(let offset=0;offset<plan.total;offset+=plan.batchSize)
        groups.push({index:groups.length,offset,count:Math.min(plan.batchSize,plan.total-offset),state:'pending'});
    return groups;
}
export async function inspectBatch(store:BatchStore,batchId:string,owner:string,sessionId:string,branch:string) {
    if(!/^sb-[a-f0-9]{32}$/.test(batchId))throw fail('SESSION_BATCH_INVALID');
    await store.authorize();
    const value=await store.load(prefix(batchId));
    if(!value)throw fail('SESSION_BATCH_NOT_FOUND');
    const plan:BatchPlan=JSON.parse(value);
    if(plan.owner!==owner||plan.sessionId!==sessionId||plan.branch!==branch||plan.batchId!==batchId)
        throw fail('SESSION_BATCH_SCOPE_DENIED');
    return plan;
}
async function readGroup(store:BatchStore,id:string,group:Group) {
    const key=groupKey(id,group.index),result=await store.load(key);
    if(result)return JSON.parse(result) as Group;
    const child=await store.load(key+'.child');
    return child ? {...group,...JSON.parse(child),state:'analyzing'} as Group : group;
}
export async function batchGroups(store:BatchStore,plan:BatchPlan) {
    return Promise.all(groupsFor(plan).map(group=>readGroup(store,plan.batchId,group)));
}
async function createChild(host:AnalysisHost,plan:BatchPlan,group:Group,operationId:string,truncated:number) {
    const key=groupKey(plan.batchId,group.index)+'.child',title=host.title(group);
    const sessionId=group.childSessionId ?? (await host.services.commandBus.execute<{sessionId:string}>(
        ContentTransferCommand.CreateChild,{sessionId:plan.sessionId,requestId:operationId,title})).sessionId;
    await host.bindChild(sessionId,title);
    await host.onChild?.(plan,sessionId);
    const record=JSON.stringify({childSessionId:sessionId,truncated});
    if(await host.create(key,record)!==record)throw fail('SESSION_BATCH_CONFLICT');
    return sessionId;
}
async function connectionFor(services:LocalApplicationServices,sessionId:string) {
    const settings=await services.sessionRepository.getSessionSettings(sessionId);
    const connection=settings.connectionId ? await services.agentService.getConnection(settings.connectionId)
        : await services.agentService.getDefaultConnection('chat');
    if(!connection||connection.enabled===false)throw fail('SESSION_BATCH_MODEL_UNAVAILABLE');
    return {connectionId:connection.id,modelId:settings.modelId};
}
type Update=(group:Group)=>Promise<void>;
interface Run {host:AnalysisHost;plan:BatchPlan;prompt:string;signal:AbortSignal;update:Update;
    model:Awaited<ReturnType<typeof connectionFor>>}
interface Admission {group:Group;call?:Awaited<ReturnType<typeof submitTextSession>>}
async function admit(run:Run,group:Group):Promise<Admission> {
    const {host,plan,signal,model,prompt}=run;
    const operationId='analysis-'+sha256HexSync(plan.batchId+'/'+group.index).slice(0,32);
    await host.authorize();
    signal.throwIfAborted();
    if(group.childSessionId) {
        await host.bindChild(group.childSessionId,host.title(group));
        await host.onChild?.(plan,group.childSessionId);
        const call=await resumeTextSession(host.services,{sessionId:group.childSessionId,operationId});
        if(call)return {group,call};
    }
    await run.update({...group,state:'reading'});
    const {source,truncated}=await host.material(group,signal);
    await host.authorize();
    signal.throwIfAborted();
    const sessionId=await createChild(host,plan,group,operationId,truncated);
    const active:Group={...group,childSessionId:sessionId,truncated,state:'analyzing'};
    await run.update(active);
    await host.authorize();
    signal.throwIfAborted();
    const call=await submitTextSession(host.services,{sessionId,operationId,prompt,source,previousDraft:'',thinkingEnabled:false},
        model.connectionId,model.modelId,signal,undefined,{isolated:true});
    return {group:active,call};
}
async function submitGroup(run:Run,groups:Group[],index:number):Promise<Admission> {
    try {return await admit(run,groups[index]);}
    catch(error) {
        const group=groups[index];
        return {group:{...group,state:group.state==='analyzing'?'unknown':'failed',code:codeOf(error)}};
    }
}
async function observeGroup({group,call}:Admission,signal:AbortSignal,update:Update):Promise<Group> {
    if(!call)return group;
    let result:Group;
    try {
        const text=await call.read(signal);
        const summary=Array.from(text).slice(0,900).join('');
        result={...group,state:'completed',summary,summaryTruncated:text.length>summary.length};
    } catch(error) {
        signal.throwIfAborted();
        result={...group,state:'unknown',code:codeOf(error)};
    }
    await update(result);
    return result;
}
async function observeWave(run:Run,wave:Admission[],signal:AbortSignal) {
    const combined=AbortSignal.any([signal,run.signal]);
    const results=await Promise.allSettled(wave.map(item=>observeGroup(item,combined,run.update)));
    combined.throwIfAborted();
    return results.map(row=>{
        if(row.status==='rejected')throw row.reason;
        return row.value;
    });
}
async function commitGroup(run:Run,result:Group,started:number) {
    const {host,plan}=run,index=result.index;
    const key=groupKey(plan.batchId,index);
    const saved:Group=JSON.parse(await host.create(key,JSON.stringify(result)));
    if(result.state!=='completed')await run.update(saved);
    log.info('session.batch.group',{operation:'session.batch',operationId:plan.batchId,sessionId:plan.sessionId,
        childSessionId:saved.childSessionId,stage:'settled',index,result:saved.state,code:saved.code,durationMs:Date.now()-started});
}
async function runWorkers(run:Run,groups:Group[]) {
    const {host,plan}=run,waiting=groups.filter(group=>['pending','analyzing'].includes(group.state));
    for(let offset=0;offset<waiting.length;offset+=plan.concurrency) {
        const started=Date.now();
        run.signal.throwIfAborted();
        const work=waiting.slice(offset,offset+plan.concurrency);
        const wave=await Promise.all(work.map(group=>submitGroup(run,groups,group.index)));
        const observe=(signal:AbortSignal)=>observeWave(run,wave,signal);
        try {
            const results=host.waitForObservation && !run.signal.aborted ? await host.waitForObservation(observe,{confirmLocalStop:true}) : await observe(run.signal);
            await host.authorize();
            for(const result of results)await commitGroup(run,result,started);
        } finally {await Promise.all(wave.map(item=>item.call?.dispose()));}
    }
}
function progress(host:AnalysisHost,plan:BatchPlan,groups:Group[]):Update {
    let tail=Promise.resolve();
    return async group=>{
        groups[group.index]=group;
        const value=batchView(plan,groups);
        tail=tail.then(()=>host.progress(value)).catch(error=>{
            log.warn('session.batch.progress',{operation:'session.batch',operationId:plan.batchId,sessionId:plan.sessionId,
                stage:'progress',result:'failure',code:codeOf(error)});
        });
        return tail;
    };
}
export async function runAnalysisBatch(host:AnalysisHost,plan:BatchPlan,prompt:string,previous?:Group[]) {
    await host.authorize();
    if(![plan.total,plan.batchSize,plan.concurrency].every(n=>Number.isSafeInteger(n)&&n>0)
        || plan.concurrency>8 || Math.ceil(plan.total/plan.batchSize)>10)throw fail('SESSION_BATCH_LIMIT');
    const frozen=JSON.stringify(plan);
    if(await host.create(prefix(plan.batchId),frozen)!==frozen)throw fail('SESSION_BATCH_CONFLICT');
    await host.onPlan?.(plan);
    const groups=await batchGroups(host,plan);
    for(const old of previous??[]) {
        if(old.state==='failed')continue;
        groups[old.index]=JSON.parse(await host.create(groupKey(plan.batchId,old.index),JSON.stringify(old)));
    }
    const signal=host.signal;
    const update=progress(host,plan,groups);
    await update(groups[0]);
    if(!groups.some(g=>g.state==='pending'||g.state==='analyzing'))return batchView(plan,groups,true);
    const model=await connectionFor(host.services,plan.sessionId);
    await runWorkers({host,plan,signal,model,prompt,update},groups);
    await host.authorize();
    return batchView(plan,groups,true);
}
