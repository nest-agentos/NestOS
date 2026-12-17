import {expect,it,vi} from 'vitest';
import {KernelErrorCode,type EffectSessionState,type JsonValue,type SharedStateEntry} from '@nestos/durable-kernel';
import {bodyReadBudget} from '../src/superadmin/mail-body-budget';
import {inspectBatch,runAnalysisBatch,type AnalysisHost,type BatchPlan} from '../src/session/analysis-batch';
import {resumeTextSession,submitTextSession} from '../src/configuration/text-session';

vi.mock('../src/configuration/text-session',()=>({submitTextSession:vi.fn(),resumeTextSession:vi.fn()}));

it('accounts for all 50 concurrent body receipts without starving a shard or weakening the limits',async()=>{
    let entry:SharedStateEntry|undefined,externalWrite=true;
    const sessionState:EffectSessionState={
        async get<T extends JsonValue>(){return entry as SharedStateEntry<T>|undefined;},
        async set(key,value,expected){
            if(externalWrite||(entry?.version??null)!==expected){
                externalWrite=false;
                throw Object.assign(Error(),{code:KernelErrorCode.CONFLICT});
            }
            return entry={key,value,version:(entry?.version??0)+1,updatedAt:Date.now()};
        },
    };
    const execution={taskId:'task',sessionId:'session',sessionState,abortSignal:new AbortController().signal};
    const read=(id:string)=>bodyReadBudget({...execution,effectId:id},{refId:id,requestId:id,mode:'full',delegated:true});
    await Promise.all(Array.from({length:50},(_,i)=>read(String(i)).commit(12)));
    expect(entry?.value).toHaveLength(50);
    await expect(read('extra').commit(12)).rejects.toThrow('MAIL_BODY_BUDGET_EXCEEDED');
    await read('0').commit(12);
    await expect(read('0').commit(13)).rejects.toThrow('MAIL_BODY_BUDGET_EXCEEDED');
    await expect(read('0').commit(11)).rejects.toThrow('MAIL_BODY_EXECUTION_CONFLICT');
    expect(entry?.version).toBe(50);
});
const plan:BatchPlan={batchId:'sb-'+'a'.repeat(32),owner:'u',sessionId:'s',branch:'main',sourceId:'selection',
    taskId:'task',total:13,batchSize:5,concurrency:2,digest:'digest',
    snapshotDigest:'a'.repeat(64),members:Array.from({length:13},(_,i)=>String(i).padStart(64,'0'))};

function fixture() {
    vi.resetAllMocks();
    const storage=new Map<string,string>(),abort=new AbortController();
    const execute=vi.fn(async(_command:string,args:{requestId:string})=>({sessionId:args.requestId}));
    const services={commandBus:{execute},sessionRepository:{getSessionSettings:async()=>({})},
        agentService:{getDefaultConnection:async()=>({id:'chat',providerId:'test',model:'chat',hasApiKey:true}),
            getProvider:()=>({id:'test',models:[{id:'chat'}]})}};
    const material=vi.fn(async()=>({source:'private',truncated:1}));
    const dispose=vi.fn(),read=vi.fn(async(_signal:AbortSignal)=>'summary');
    vi.mocked(submitTextSession).mockResolvedValue({dispose,read});
    vi.mocked(resumeTextSession).mockResolvedValue({dispose,read});
    const host:AnalysisHost={services:services as never,signal:abort.signal,bindChild:async()=>{},authorize:async()=>{},
        load:async key=>storage.get(key),create:async(key,value)=>{
            if(!storage.has(key))storage.set(key,value);
            return storage.get(key)!;
        },progress:vi.fn(async()=>{}),material,title:g=>'group '+g.index};
    return {host,material,storage,abort,execute,dispose,read};
}

it('reattaches after an observation drain, reuses settled results and checks the plan scope',async()=>{
    const {host,material,storage,execute,dispose}=fixture();
    const drain=Object.assign(new Error('drained'),{code:'WORKER_OBSERVATION_DRAINED'});
    host.waitForObservation=async()=>{throw drain;};
    await expect(runAnalysisBatch(host,plan,'prompt')).rejects.toBe(drain);
    expect(dispose).toHaveBeenCalledTimes(2);
    delete host.waitForObservation;
    const report=await runAnalysisBatch(host,plan,'prompt');
    expect(report).toMatchObject({completed:13,truncated:3});
    expect(report.groups.map(g=>g.count)).toEqual([5,5,3]);
    expect(await runAnalysisBatch(host,plan,'prompt')).toEqual(report);
    expect(resumeTextSession).toHaveBeenCalledTimes(2);
    for(const action of [execute,material,submitTextSession])expect(action).toHaveBeenCalledTimes(3);
    expect(JSON.stringify([...storage])).not.toContain('private');
    await expect(runAnalysisBatch(host,{...plan,digest:'other'},'other')).rejects.toThrow('SESSION_BATCH_CONFLICT');
    for(const [owner,id,branch] of [['other','s','main'],['u','else','main'],['u','s','other']])
        await expect(inspectBatch(host,plan.batchId,owner,id,branch)).rejects.toThrow('SESSION_BATCH_SCOPE_DENIED');
});

it('propagates cancellation to the whole active wave and starts no further children',async()=>{
    const {host,abort,read,dispose}=fixture();
    const reason=Error('cancelled');
    read.mockImplementation(async signal=>{
        abort.abort(reason);
        signal.throwIfAborted();
        return 'unused';
    });
    await expect(runAnalysisBatch(host,plan,'prompt')).rejects.toBe(reason);
    for(const action of [submitTextSession,read,dispose])expect(action).toHaveBeenCalledTimes(2);
});

it('never retries an uncertain child or exposes summaries through progress',async()=>{
    const {host,read}=fixture();
    read.mockRejectedValueOnce(Error('private'));
    const report=await runAnalysisBatch(host,plan,'prompt');
    expect(report).toMatchObject({completed:8,unknown:5});
    expect(await runAnalysisBatch(host,plan,'prompt')).toEqual(report);
    expect(read).toHaveBeenCalledTimes(3);
    const progress=JSON.stringify(vi.mocked(host.progress).mock.calls);
    expect(progress).not.toContain('private');
    expect(progress).not.toContain('"summary"');
});

it('does not adopt a changed shard or resubmit a child with a missing receipt after restart',async()=>{
    const {host,storage,material}=fixture();
    host.waitForObservation=async()=>{throw Error('drained');};
    await expect(runAnalysisBatch(host,plan,'prompt')).rejects.toThrow('drained');
    delete host.waitForObservation;
    vi.mocked(resumeTextSession).mockResolvedValueOnce(undefined);
    const result=await runAnalysisBatch(host,plan,'prompt');
    expect(result).toMatchObject({status:'unknown',unknown:5,completed:8});
    expect(material).toHaveBeenCalledTimes(3);
    expect(submitTextSession).toHaveBeenCalledTimes(3);
    const key='session.batch.'+plan.batchId+'.group.0';
    const saved=JSON.parse(storage.get(key)!);
    storage.set(key,JSON.stringify({...saved,shardDigest:'different'}));
    await expect(runAnalysisBatch(host,plan,'prompt')).rejects.toThrow('SESSION_BATCH_MEMBERS_CHANGED');
});

it('pins the model before reading material and rejects route changes before dispatch',async()=>{
    const {host}=fixture();
    host.bindChild=async()=>{
        host.services.agentService.getDefaultConnection=async()=>({id:'replacement',providerId:'test',model:'chat',hasApiKey:true} as never);
    };
    const result=await runAnalysisBatch(host,plan,'prompt');
    expect(result.groups[0]).toMatchObject({code:'SESSION_BATCH_MODEL_CHANGED'});
    expect(submitTextSession).not.toHaveBeenCalled();
    await expect(runAnalysisBatch(host,plan,'prompt')).rejects.toThrow('SESSION_BATCH_CONFLICT');
});

it('refills a free asynchronous slot while the first child is still waiting',async()=>{
    const {host,read,storage}=fixture();
    let release!:()=>void;
    const stalled=new Promise<void>(resolve=>{release=resolve;});
    host.onBatchProgress=vi.fn();
    read.mockImplementationOnce(async()=>{await stalled;return 'first';});
    const work=runAnalysisBatch(host,plan,'prompt');
    try {
        await vi.waitFor(()=>expect(read).toHaveBeenCalledTimes(3));
        expect(storage.has('session.batch.'+plan.batchId+'.group.1')).toBe(true);
        expect(storage.has('session.batch.'+plan.batchId+'.group.0')).toBe(false);
    } finally {release();}
    const result=await work;
    expect(result).toMatchObject({status:'completed',completed:13});
    expect(result.groups.map(g=>g.index)).toEqual([0,1,2]);
});

it('commits completed children before a slow sibling and only writes while holding the worker slot',async()=>{
    const {host,read,storage}=fixture();
    let release!:()=>void, observing=false;
    const blocked=new Promise<void>(resolve=>{release=resolve;});
    read.mockImplementationOnce(async()=>{await blocked;return 'late';});
    host.waitForObservation=async observe=>{
        observing=true;
        try {return await observe(host.signal);} finally {observing=false;}
    };
    const create=host.create;
    host.create=(key,value)=>{expect(observing).toBe(false);return create(key,value);};
    host.presentResult=g=>g.summary?.slice(0,3);
    const work=runAnalysisBatch(host,plan,'prompt');
    try {
        await vi.waitFor(()=>expect(storage.has('session.batch.'+plan.batchId+'.group.1')).toBe(true));
        expect(storage.has('session.batch.'+plan.batchId+'.group.0')).toBe(false);
        expect(host.progress).toHaveBeenCalledWith(expect.objectContaining({completed:5}),expect.objectContaining({previews:{1:'sum'}}));
    } finally {release();}
    const result=await work;
    expect(result.groups.map(g=>g.index)).toEqual([0,1,2]);
    expect(read).toHaveBeenCalledTimes(3);
});
