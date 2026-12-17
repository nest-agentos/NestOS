import {createModuleLogger,sha256HexSync} from '@nestos/common';
import type {LocalApplicationServices} from '@nestos/app-contracts/services';
import {ContentTransferCommand} from '@nestos/llm-session/contracts';
import {resumeTextSession,submitTextSession} from '../configuration/text-session';
import {analysisModel,assertPins,shardDigest,type MaterialPins} from './analysis-boundary';
import {mapConcurrent} from '../utils/map-concurrent';

type Phase = 'pending'|'reading'|'analyzing'|'completed'|'failed'|'unknown'|'cancelled';
export interface Group {
    index:number; offset:number; count:number; state:Phase; childSessionId?:string;
    truncated?:number; code?:string; summary?:string; summaryTruncated?:boolean;
    shardDigest:string;
    conflicts?:{index:number;code:string}[];
    startedAt?:number; updatedAt?:number;
}
export interface BatchPlan extends MaterialPins {
    batchId:string; owner:string; sessionId:string; branch:string; sourceId:string; taskId:string;
    total:number; batchSize:number; concurrency:number; digest:string; retryOf?:string; destination?:string;
}
interface ReadBatch {
    load(key:string):Promise<string|undefined>;
    authorize():Promise<void>;
}
export interface BatchStore extends ReadBatch {create(key:string,json:string):Promise<string>}
export interface AnalysisTracking {
    onPlan?(plan:BatchPlan):Promise<void>;
    onChild?(plan:BatchPlan, child:string):Promise<void>;
    onBatchProgress?(view:ReturnType<typeof batchView>):void;
}
export interface AnalysisHost extends BatchStore, AnalysisTracking {
    services:LocalApplicationServices;
    waitForObservation?<T>(observe:(signal:AbortSignal)=>Promise<T>,options:{confirmLocalStop:boolean}):Promise<T>;
    signal:AbortSignal;
    bindChild(id:string,title:string):Promise<void>;
    title(group:Group):string;
    material(group:Group,signal:AbortSignal):Promise<{source:string;truncated:number;conflicts?:Group['conflicts']}>;
    progress(value:ReturnType<typeof batchView>, presentation?:BatchPresentation):Promise<void>;
    presentResult?(group:Readonly<Group>):string|undefined;
}
interface BatchPresentation {
    startedAt:number;
    previews:Record<number,string>;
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
function batchStatus(groups:Group[]) {
    const live=groups.some(g=>['pending','reading','analyzing'].includes(g.state));
    if(live)return 'running' as const;
    if(groups.some(g=>g.state==='unknown'))return 'unknown' as const;
    if(groups.some(g=>g.state==='cancelled'))return 'cancelled' as const;
    if(groups.every(g=>g.state==='failed'))return 'failed' as const;
    if(groups.some(g=>g.state==='failed'||g.conflicts?.length))return 'partial' as const;
    return 'completed' as const;
}
export function batchView(plan:BatchPlan,groups:Group[],details=false,interrupted=false) {
    const count=(state:Phase)=>groups.filter(g=>g.state===state).reduce((n,g)=>n+g.count,0);
    const omitted=groups.filter(g=>g.state==='completed').reduce((n,g)=>n+(g.conflicts?.length??0),0);
    const status=interrupted?'interrupted' as const:batchStatus(groups);
    return {tool:'session_batch',batchId:plan.batchId,collectionId:plan.sourceId,total:plan.total,status,
        completed:count('completed')-omitted,failed:count('failed')+omitted,unknown:count('unknown'),cancelled:count('cancelled'),
        conflicts:groups.reduce((n,g)=>n+(g.conflicts?.length??0),0),
        truncated:groups.reduce((n,g)=>n+(g.truncated??0),0),
        groups:groups.map(({summary,...row})=>details&&summary!==undefined
            ? {...row,summary,trust:'untrusted',classification:'sensitive',source:'analysis_child'}:row)};
}
function groupsFor(plan:BatchPlan) {
    assertPins(plan);
    const groups:Group[]=[];
    for(let offset=0;offset<plan.total;offset+=plan.batchSize) {
        const range={index:groups.length,offset,count:Math.min(plan.batchSize,plan.total-offset)};
        groups.push({...range,shardDigest:shardDigest(plan,range),state:'pending'});
    }
    return groups;
}
export async function inspectBatch(store:ReadBatch,batchId:string,owner:string,sessionId:string,branch:string) {
    if(!/^sb-[a-f0-9]{32}$/.test(batchId))throw fail('SESSION_BATCH_INVALID');
    await store.authorize();
    const value=await store.load(prefix(batchId));
    if(!value)throw fail('SESSION_BATCH_NOT_FOUND');
    const plan:BatchPlan=JSON.parse(value);
    if(plan.owner!==owner||plan.sessionId!==sessionId||plan.branch!==branch||plan.batchId!==batchId)
        throw fail('SESSION_BATCH_SCOPE_DENIED');
    validatePlan(plan);
    return plan;
}
function checkGroup(group:Group,record:Group) {
    if(record.shardDigest!==group.shardDigest||record.index!==group.index||record.offset!==group.offset||record.count!==group.count)
        throw fail('SESSION_BATCH_MEMBERS_CHANGED');
    if(record.summary!==undefined&&typeof record.summary!=='string')
        throw fail('SESSION_BATCH_RESULT_INVALID');
    const refs=record.conflicts?.map(c=>c.index)??[];
    if(new Set(refs).size!==refs.length||refs.some(i=>!Number.isInteger(i)||i<group.offset||i>=group.offset+group.count))
        throw fail('SESSION_BATCH_RESULT_INVALID');
}
async function readGroup(store:ReadBatch,id:string,group:Group) {
    const key=groupKey(id,group.index),result=await store.load(key);
    const saved=result??await store.load(key+'.child');
    if(!saved)return group;
    const record:Group=JSON.parse(saved);
    checkGroup(group,record);
    return record;
}
export async function batchGroups(store:ReadBatch,plan:BatchPlan) {
    return Promise.all(groupsFor(plan).map(group=>readGroup(store,plan.batchId,group)));
}

export function observedBatch(plan:BatchPlan,groups:Group[],details:boolean,inactive:boolean,cancelled:boolean) {
    const interrupted=inactive&&groups.some(g=>g.state==='pending'||g.state==='analyzing');
    if(interrupted)for(const group of groups) {
        if(group.state==='pending'&&cancelled)group.state='cancelled';
        if(group.state==='analyzing')group.state='unknown';
    }
    return batchView(plan,groups,details,interrupted&&!cancelled);
}
async function createChild(host:AnalysisHost,plan:BatchPlan,group:Group,operationId:string) {
    const key=groupKey(plan.batchId,group.index)+'.child',title=host.title(group);
    const sessionId=group.childSessionId ?? (await host.services.commandBus.execute<{sessionId:string}>(
        ContentTransferCommand.CreateChild,{sessionId:plan.sessionId,requestId:operationId,title})).sessionId;
    await host.bindChild(sessionId,title);
    await host.onChild?.(plan,sessionId);
    const record=JSON.stringify({...group,state:'analyzing',childSessionId:sessionId});
    if(await host.create(key,record)!==record)throw fail('SESSION_BATCH_CONFLICT');
    return sessionId;
}
type Update=(group:Group)=>Promise<void>;
interface Run {host:AnalysisHost;plan:BatchPlan;prompt:string;signal:AbortSignal;update:Update;
    model:Awaited<ReturnType<typeof analysisModel>>}
interface Admission {group:Group;call?:Awaited<ReturnType<typeof submitTextSession>>}
async function admit(run:Run,group:Group):Promise<Admission> {
    const {host,plan,signal,model,prompt}=run;
    const operationId='analysis-'+sha256HexSync(plan.batchId+'/'+group.index).slice(0,32);
    await host.authorize();
    signal.throwIfAborted();
    if(group.childSessionId) {
        await analysisModel(host.services,plan.sessionId,model.destination);
        await host.bindChild(group.childSessionId,host.title(group));
        await host.onChild?.(plan,group.childSessionId);
        const call=await resumeTextSession(host.services,{sessionId:group.childSessionId,operationId});
        return call?{group,call}:{group:{...group,state:'unknown',code:'SESSION_BATCH_RECEIPT_MISSING'}};
    }
    group={...group,startedAt:Date.now()};
    await run.update({...group,state:'reading'});
    const {source,truncated,conflicts}=await host.material(group,signal);
    if(conflicts?.length===group.count)return {group:{...group,conflicts,state:'failed',code:'RESOURCE_CHANGED'}};
    await host.authorize();
    signal.throwIfAborted();
    const sessionId=await createChild(host,plan,{...group,truncated,conflicts},operationId);
    const active:Group={...group,childSessionId:sessionId,truncated,conflicts,state:'analyzing'};
    await run.update(active);
    await host.authorize();
    await analysisModel(host.services,plan.sessionId,model.destination);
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
async function observeGroup({group,call}:Admission,signal:AbortSignal):Promise<Group> {
    if(!call)return group;
    let result:Group;
    try {
        const summary=await call.read(signal);
        result={...group,state:'completed',summary,summaryTruncated:false};
    } catch(error) {
        signal.throwIfAborted();
        result={...group,state:'unknown',code:codeOf(error)};
    }
    return result;
}
// Release the worker slot only while waiting. Reacquire it for each durable receipt.
async function settleWave(run:Run,wave:Admission[],started:number) {
    const stop=new AbortController(),signal=AbortSignal.any([run.signal,stop.signal]);
    const pending=new Map<number,Promise<Group>>();
    const observe=async (waiting:AbortSignal)=>{
        const drain=()=>stop.abort(waiting.reason);
        waiting.throwIfAborted();
        waiting.addEventListener('abort',drain,{once:true});
        try {
            if(!pending.size)for(const item of wave)pending.set(item.group.index,observeGroup(item,signal));
            return await Promise.race(pending.values());
        } finally {waiting.removeEventListener('abort',drain);}
    };
    try {
        for(let i=0;i<wave.length;i++) {
            const group=run.host.waitForObservation
                ? await run.host.waitForObservation(observe,{confirmLocalStop:true}) : await observe(signal);
            pending.delete(group.index);
            signal.throwIfAborted();
            await run.host.authorize();
            signal.throwIfAborted();
            await commitGroup(run,group,started);
        }
    } finally {
        stop.abort(fail('WORKER_OBSERVATION_DRAINED'));
        await Promise.allSettled(pending.values());
        await Promise.all(wave.map(item=>item.call?.dispose()));
    }
}
async function commitGroup(run:Run,result:Group,started:number) {
    const {host,plan}=run,index=result.index;
    const key=groupKey(plan.batchId,index);
    const saved:Group=JSON.parse(await host.create(key,JSON.stringify({...result,updatedAt:Date.now()})));
    checkGroup(result,saved);
    await run.update(saved);
    log.info('session.batch.group',{operation:'session.batch',operationId:plan.batchId,sessionId:plan.sessionId,
        childSessionId:saved.childSessionId,summaryChars:saved.summary?.length,stage:'settled',index,result:saved.state,code:saved.code,durationMs:Date.now()-started});
}

/** MCP has no parent observation lease. Refill each slot as soon as its own receipt is durable. */
async function runSlots(run:Run,groups:Group[],waiting:Group[]) {
    const abort=new AbortController();
    const signal=AbortSignal.any([run.signal,abort.signal]);
    await mapConcurrent(waiting,run.plan.concurrency,async group=>{
        signal.throwIfAborted();
        const started=Date.now();
        const item=await submitGroup({...run,signal},groups,group.index);
        try {
            const result=await observeGroup(item,signal);
            signal.throwIfAborted();
            await run.host.authorize();
            await commitGroup(run,result,started);
        } catch(error) {abort.abort(error);throw error;}
        finally {await item.call?.dispose();}
    });
}
async function runWorkers(run:Run,groups:Group[]) {
    const {host,plan}=run,waiting=groups.filter(group=>['pending','analyzing'].includes(group.state));
    if(!host.waitForObservation&&host.onBatchProgress)return runSlots(run,groups,waiting);
    for(let offset=0;offset<waiting.length;offset+=plan.concurrency) {
        const started=Date.now();
        run.signal.throwIfAborted();
        const work=waiting.slice(offset,offset+plan.concurrency);
        const wave=await Promise.all(work.map(group=>submitGroup(run,groups,group.index)));
        await settleWave(run,wave,started);
    }
}
function progress(host:AnalysisHost,plan:BatchPlan,groups:Group[]):Update {
    const startedAt=Date.now();
    const previews:Record<number,string>={};
    function remember(group:Group) {
        if(group.state!=='completed'||!host.presentResult)return;
        const preview=host.presentResult(group);
        if(preview)previews[group.index]=preview;
    }
    groups.forEach(remember);
    let tail=Promise.resolve();
    return async group=>{
        groups[group.index]=group;
        const value=batchView(plan,groups);
        host.onBatchProgress?.(value);
        remember(group);
        const presentation=host.presentResult?{startedAt,previews:{...previews}}:undefined;
        tail=tail.then(()=>host.progress(value,presentation)).catch(error=>{
            log.warn('session.batch.progress',{operation:'session.batch',operationId:plan.batchId,sessionId:plan.sessionId,
                stage:'progress',result:'failure',code:codeOf(error)});
        });
        return tail;
    };
}
function validatePlan(plan:BatchPlan) {
    if(![plan.total,plan.batchSize,plan.concurrency].every(n=>Number.isSafeInteger(n)&&n>0)
        || plan.total>50 || plan.batchSize>10 || plan.concurrency>5 || Math.ceil(plan.total/plan.batchSize)>10)
        throw fail('SESSION_BATCH_LIMIT');
    assertPins(plan);
}
export async function runAnalysisBatch(host:AnalysisHost,requested:BatchPlan,prompt:string,previous?:Group[]) {
    await host.authorize();
    validatePlan(requested);
    const prior=requested.retryOf&&await inspectBatch(host,requested.retryOf,requested.owner,requested.sessionId,requested.branch);
    const model=await analysisModel(host.services,requested.sessionId,prior?prior.destination:undefined);
    const plan={...requested,destination:model.destination};
    const frozen=JSON.stringify(plan);
    if(await host.create(prefix(plan.batchId),frozen)!==frozen)throw fail('SESSION_BATCH_CONFLICT');
    const groups=await batchGroups(host,plan);
    for(const old of previous??[]) {
        if(old.state==='failed')continue;
        if(old.shardDigest!==groups[old.index]?.shardDigest)throw fail('SESSION_BATCH_MEMBERS_CHANGED');
        groups[old.index]=JSON.parse(await host.create(groupKey(plan.batchId,old.index),JSON.stringify(old)));
    }
    await host.onPlan?.(plan);
    const signal=host.signal;
    const update=progress(host,plan,groups);
    await update(groups[0]);
    if(!groups.some(g=>g.state==='pending'||g.state==='analyzing'))return batchView(plan,groups,true);
    await runWorkers({host,plan,signal,model,prompt,update},groups);
    await host.authorize();
    return batchView(plan,groups,true);
}
