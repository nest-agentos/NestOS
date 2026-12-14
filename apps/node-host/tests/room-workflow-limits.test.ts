import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it,vi} from 'vitest';
import {WorkflowModelLimits} from '../src/storage/room-workflow-limits';
import {SqliteRoomWorkflowStore} from '../src/storage/room-workflow-store';

const limit={rpm:100,tpm:1000,slots:1};
const limits={global:limit,project:limit};
const plan={title:'Shared budget',nodes:[],policy:{rootTokenBudget:100,handoffReserveTokens:20,
    maxDepth:0,maxConcurrency:2,wallClockTimeoutMs:10000,approvalTimeoutMs:10000}};

async function withStores(run:(a:SqliteRoomWorkflowStore,b:SqliteRoomWorkflowStore)=>void) {
    const directory=await mkdtemp(join(tmpdir(),'workflow-limits-'));
    const stores:SqliteRoomWorkflowStore[]=[];
    vi.stubEnv('NESTOS_WORKFLOW_MODEL_LIMITS',JSON.stringify(limits));
    try {
        for (let i=0;i<2;i++) stores.push(await SqliteRoomWorkflowStore.open(directory,'project'));
        stores[0]!.createRun('create','run','main',plan,'digest');
        run(stores[0]!,stores[1]!);
    } finally {
        vi.unstubAllEnvs();
        for (const db of stores) db.close();
        await rm(directory,{recursive:true,force:true});
    }
}

function attempt(db:SqliteRoomWorkflowStore,id:string) {
    return db.beginAttempt('begin-'+id,{runId:'run',branchId:'main',nodeId:id,scopeTag:'',pinnedSnapshotIds:[],pinnedEntryIds:[]});
}

it('requires a fresh permit after the root ledger refuses a model reservation',()=>withStores((a,b)=>{
    const first=attempt(a,'first'),other=attempt(b,'other');
    const admit=()=>a.admitModel('a',first.invocationId,'p','m',50);
    b.reserveBudget('prior','run',60);
    expect(admit()).toBe(true);
    expect(()=>a.reserveBudget('a','run',50,first,true)).toThrow('WORKFLOW_RATE_QUEUED');
    a.releaseModel('a','undispatched');
    b.settleBudget('prior-usage','prior',5);
    expect(b.admitModel('b',other.invocationId,'p','m',20)).toBe(true);
    b.reserveBudget('b','run',20,other);
    a.releaseModel('b','undispatched');
    expect(admit()).toBe(false);
    expect(b.rateWaiting().has(first.invocationId)).toBe(true);
    b.settleBudget('usage-b','b',2);
    b.releaseModel('b',2);
    expect(admit()).toBe(true);
    expect(b.admitModel('b',other.invocationId,'p','m',20)).toBe('settled');
    expect(()=>b.admitModel('b',other.invocationId,'p','other',20)).toThrow('WORKFLOW_RATE_IDENTITY_CHANGED');
    expect(()=>b.admitModel('b',first.invocationId,'p','m',20)).toThrow('WORKFLOW_RATE_IDENTITY_CHANGED');
    expect(()=>b.admitModel('b',other.invocationId,'p','m',25)).toThrow('WORKFLOW_RATE_IDENTITY_CHANGED');
    expect(a.rateWaiting().size).toBe(0);
}));

it('returns both provider charges exactly once only when no request was dispatched',async()=>{
    const sqlite='node:sqlite',{DatabaseSync}=await import(sqlite);
    const quota={rpm:1,tpm:20,slots:1};
    const queue=new WorkflowModelLimits(new DatabaseSync(':memory:'),{global:quota,project:quota});
    const admit=(id:string)=>queue.admit('P',id,id,'provider','model',20,100);
    try {
        expect(admit('rejected')).toBe(true);
        queue.release('P','rejected','undispatched',100);
        expect(admit('next')).toBe(true);
        queue.release('P','rejected','undispatched',100);
        queue.release('P','next',0,100);
        expect(admit('later')).toBe(false);
    } finally {queue.close();}
});

it('protects the closing allowance from stale ordinary quotes across two SQLite connections',()=>withStores((a,b)=>{
    const closer=attempt(b,'closer');
    expect(a.availableBudget('ordinary','run').available).toBe(80);
    b.reserveBudget('parallel','run',40);
    expect(()=>a.reserveBudget('ordinary','run',41)).toThrow('BUDGET_EXCEEDED');
    expect(a.reserveBudget('ordinary','run',40)).toEqual({reserved:40});
    expect(b.availableBudget('ordinary','run').available).toBe(40);
    expect(a.availableBudget('another','run').available).toBe(0);
    expect(b.availableBudget('closing','run',[],'handoff').available).toBe(20);
    expect(b.reserveBudget('closing','run',20,closer,true,'handoff')).toEqual({reserved:20});
    expect(a.reserveBudget('closing','run',20,closer,true,'handoff')).toEqual({reserved:20});
    expect(()=>a.reserveBudget('second-closing','run',1,closer,false,'handoff')).toThrow('BUDGET_EXCEEDED');
    a.settleBudget('ordinary-usage','ordinary',40);
    b.settleBudget('parallel-usage','parallel',40);
    expect(()=>b.reserveBudget('blocked','run',1,closer,true)).toThrow('BUDGET_EXCEEDED');
}));

it('reacquires expired leases and rejects identity drift during active, waiting and settled phases',async()=>{
    const sqlite='node:sqlite',{DatabaseSync}=await import(sqlite);
    const queue=new WorkflowModelLimits(new DatabaseSync(':memory:'),limits);
    const admit=(op:string,time:number,amount=20,invocation=op)=>queue.admit('P',op,invocation,'provider','model',amount,time);
    try {
        expect(admit('a',0)).toBe(true);
        expect(admit('a',100)).toBe(true);
        expect(()=>admit('a',100,21)).toThrow('WORKFLOW_RATE_IDENTITY_CHANGED');
        expect(()=>admit('a',100,20,'other')).toThrow('WORKFLOW_RATE_IDENTITY_CHANGED');
        expect(admit('b',179999)).toBe(false);
        expect(()=>admit('b',179999,20,'other')).toThrow('WORKFLOW_RATE_IDENTITY_CHANGED');
        expect(admit('b',180000)).toBe(true);
        expect(admit('a',180000)).toBe(false);
        queue.release('P','b',15,180001);
        expect(admit('a',180002)).toBe(true);
        expect(admit('c',180003)).toBe(false);
        queue.release('P','a',20,180004);
        expect(()=>admit('a',180005)).toThrow('WORKFLOW_MODEL_ALREADY_SETTLED');
        expect(admit('c',180005)).toBe(true);
    } finally {queue.close();}
});
