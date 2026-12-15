import {expect,it,vi} from 'vitest';
import {inspectBatch,runAnalysisBatch,type AnalysisHost,type BatchPlan} from '../src/session/analysis-batch';
import {resumeTextSession,submitTextSession} from '../src/configuration/text-session';

vi.mock('../src/configuration/text-session',()=>({submitTextSession:vi.fn(),resumeTextSession:vi.fn()}));
const plan:BatchPlan={batchId:'sb-'+'a'.repeat(32),owner:'u',sessionId:'s',branch:'main',sourceId:'selection',
    taskId:'task',total:13,batchSize:5,concurrency:2,digest:'digest'};

function fixture() {
    vi.resetAllMocks();
    const storage=new Map<string,string>(),abort=new AbortController();
    const execute=vi.fn(async(_command:string,args:{requestId:string})=>({sessionId:args.requestId}));
    const services={commandBus:{execute},sessionRepository:{getSessionSettings:async()=>({})},
        agentService:{getDefaultConnection:async()=>({id:'chat'})}};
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
