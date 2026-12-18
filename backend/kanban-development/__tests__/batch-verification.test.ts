import {afterEach,expect,it,vi} from 'vitest';
import {createVFS,MemoryBackend} from '@nestos/vfs-core';
import {jobKey,KanbanAutomationJournal} from '@nestos/kanban/integration';
import type {KanbanRecordPage,KanbanRequest,KanbanService,KanbanTaskProjection} from '@nestos/kanban/contracts';
import {authorizeBatchRepair,batchRepairIdentity,createSoftwareBatchVerification,settleBatchRepair,type BatchVerificationWork,type ReviewJob} from '@nestos/kanban-development';
import {publishVerification,rebuildVerification,viewKey} from '../src/verification-view';
import {createBatchVerification} from '../src/batch-verification';

const dispose:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of dispose.splice(0).reverse())await close();});
const project={serverId:'cell',serverProjectId:'repo',principalId:'owner',alias:'repo',root:'/repo'};
const candidate={serviceId:'test',version:'release-1',sourceCommit:'a'.repeat(40),project};
const work=(recordId:string,mergedAt=1)=>({boardId:'board',recordId,recordRevision:1,taskBoardId:'board',
    itemId:'task-'+recordId,projectId:'repo',title:recordId,mergeOperationId:'merge-'+recordId+'-'+mergedAt,
    sourceCommit:'b'.repeat(40),mergedAt,instructions:'One shared check'});
const records=(...ids:string[])=>({revision:1,total:ids.length,items:ids.map(id=>({id,kind:'decision',status:'confirmed',
    progress:{state:'completed',lastActivityAt:1}}))}) as KanbanRecordPage;

async function fixture(attemptTimeoutMs?:number,cadence?:'production'){
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});dispose.push(()=>manager.dispose());
    const journal=new KanbanAutomationJournal(await manager.openFileSystem('/'),{projection:{
        version:'check/1',rebuild:rebuildVerification,publish:publishVerification,update:async()=>{}
    }});await journal.open();
    const execute=vi.fn(async(_board:string,_request:KanbanRequest)=>({revision:1}));
    const service={read:vi.fn(async()=>({revision:1,members:[{kind:'human',id:'owner',roles:['coordinator']}]})),
        currentPrincipal:async()=>({kind:'human',id:'owner'}),execute} as unknown as KanbanService;
    const target=vi.fn(async(_row:BatchVerificationWork):Promise<typeof candidate|undefined>=>candidate);
    const verify=vi.fn(async(input:import('@nestos/app-contracts/services').RuntimeVerificationRequest,_signal:AbortSignal):Promise<import('@nestos/app-contracts/services').RuntimeVerificationResult[]|undefined>=>
        input.checks.map(row=>({id:row.id,outcome:'passed' as 'passed'|'failed'|'retry',evidence:'fixture receipt',finding:undefined as string|undefined})));
    const signal=vi.fn(async(_work:BatchVerificationWork,_id:string,_instruction:string)=>'/session/coordination'),escalate=vi.fn(async()=>{});
    const wake=vi.fn();
    const create=()=>createBatchVerification({journal,service,wake,target,verify,signal,escalate,attemptTimeoutMs,
        scheduleIntervalMs:cadence==='production'?undefined:0,
        projectNames:async()=>new Map([['repo','Repository'],['other','Other']])});
    const batch=create();dispose.push(()=>batch.quiesce());return {batch,create,journal,service,verify,target,signal,escalate,execute,wake};
}

it('checks new pending work on the hourly background cadence',async()=>{
    const f=await fixture(undefined,'production'),start=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(start);
    try{
        await f.batch.scan();
        await f.batch.register(work('one'));await f.batch.scan();
        expect(await f.batch.verificationPending('board')).toBe(1);
        expect(await f.batch.verificationPending('unrelated')).toBe(0);
        expect((await f.batch.capabilities.batchVerification('board')).projectTasks[0].pending).toBe(1);
        clock.mockReturnValue(start+60*60_000-1);await f.batch.scan();
        expect(f.target).not.toHaveBeenCalled();
        clock.mockReturnValue(start+60*60_000);await f.batch.scan();
        expect(f.verify).toHaveBeenCalledOnce();
    }finally{clock.mockRestore();}
});

it('runs a manual check immediately and postpones the scheduled round by an hour after it finishes',async()=>{
    const f=await fixture(undefined,'production'),start=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(start);
    const hour=60*60_000,manualStart=start+60_000,manualFinish=start+120_000;
    try{
        await f.batch.scan();
        await f.batch.register(work('one'));
        clock.mockReturnValue(manualStart);
        f.verify.mockImplementationOnce(async input=>{
            clock.mockReturnValue(manualFinish);
            return input.checks.map(row=>({id:row.id,outcome:'passed',evidence:'manual receipt'}));
        });
        await f.batch.capabilities.runBatchVerification('board','verify-now');await f.batch.scan();
        expect(f.verify).toHaveBeenCalledOnce();
        await f.batch.capabilities.runBatchVerification('board','verify-now');await f.batch.scan();
        expect(f.verify).toHaveBeenCalledOnce();
        await f.batch.register(work('two'));
        await f.batch.quiesce();
        const replacement=f.create();dispose.push(()=>replacement.quiesce());
        clock.mockReturnValue(start+hour);await replacement.scan();
        clock.mockReturnValue(manualStart+hour);await replacement.scan();
        clock.mockReturnValue(manualFinish+hour-1);await replacement.scan();
        expect(f.verify).toHaveBeenCalledOnce();
        clock.mockReturnValue(manualFinish+hour);await replacement.scan();
        expect(f.verify).toHaveBeenCalledTimes(2);
    }finally{clock.mockRestore();}
});

it('creates one durable project task on first admission across boards, and keeps it after clearing the queue',async()=>{
    const f=await fixture();
    await Promise.all([f.batch.register(work('one')),f.batch.register({...work('two'),boardId:'other-board',taskBoardId:'other-board'})]);
    const first=(await f.batch.capabilities.batchVerification('board')).projectTasks[0];
    const other=(await f.batch.capabilities.batchVerification('other-board')).projectTasks[0];
    expect(first).toMatchObject({projectId:'repo',projectName:'Repository',pending:1,state:'waiting-deployment'});
    expect(other).toMatchObject({id:first.id,createdAt:first.createdAt,pending:1});
    await f.batch.scan();await f.batch.quiesce();
    const resumed=f.create();dispose.push(()=>resumed.quiesce());
    await resumed.scan();
    expect((await resumed.capabilities.batchVerification('board')).projectTasks).toEqual([
        expect.objectContaining({id:first.id,createdAt:first.createdAt,pending:0,state:'idle',lastCheckedAt:expect.any(Number)}),
    ]);
    expect(f.verify).toHaveBeenCalledTimes(2);
});

it('backfills a project task for previously queued entries during a deployment scan, without side effects on reads',async()=>{
    const f=await fixture();
    await f.journal.update('verification-entry:legacy',()=>({...work('legacy'),id:'legacy',state:'waiting-deployment',updatedAt:1}));
    await f.journal.update('verification-board:board',()=>({entries:['legacy'],history:[]}));
    await f.journal.update('verification-boards',()=>['board']);
    expect((await f.batch.capabilities.batchVerification('board')).projectTasks).toEqual([]);
    f.target.mockResolvedValue(undefined);await f.batch.scan();
    const page=await f.batch.capabilities.batchVerification('board');
    expect(page.projectTasks).toEqual([expect.objectContaining({projectId:'repo',pending:1,state:'waiting-deployment',lastCheckedAt:expect.any(Number)})]);
    expect(f.verify).not.toHaveBeenCalled();
});

it('checks another project when the first project is waiting for a deployment',async()=>{
    const f=await fixture();
    await f.batch.register(work('waiting'));
    await f.batch.register({...work('deployed'),projectId:'other'});
    f.target.mockImplementation(async row=>row.projectId==='repo'?undefined:candidate);
    await f.batch.scan();
    const page=await f.batch.capabilities.batchVerification('board');
    expect(page.projectTasks).toEqual([
        expect.objectContaining({projectId:'repo',state:'waiting-deployment',pending:1}),
        expect.objectContaining({projectId:'other',state:'idle',pending:0}),
    ]);
    expect(page.batches[0]).toMatchObject({projectId:'other',items:[{title:'deployed',outcome:'passed'}]});
});

it('logs the manual trigger even when the running release cannot be verified',async()=>{
    const f=await fixture(),diagnostic=vi.spyOn(f.journal,'diagnostic');
    await f.batch.register(work('one'));
    f.target.mockResolvedValue(undefined);
    await f.batch.capabilities.runBatchVerification('board','manual-uncovered');await f.batch.scan();
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({operationId:'manual-uncovered',boardId:'board',
        stage:'batch.manual.selection',result:'failure',code:'BATCH_VERIFICATION_NO_ELIGIBLE_TARGET',count:1}));
    expect(f.verify).not.toHaveBeenCalled();
});

it('deduplicates a shared check, preserves per-decision evidence and waits for a covered release',async()=>{
    const f=await fixture();
    await f.batch.register(work('one'));await f.batch.register(work('two'));
    f.target.mockResolvedValue(undefined);await f.batch.scan();
    expect(f.verify).not.toHaveBeenCalled();
    expect((await f.batch.projectRecords('board',records('one','two'))).items.every(row=>row.progress?.state==='waiting-verification')).toBe(true);
    f.target.mockResolvedValue(candidate);
    await f.batch.capabilities.runBatchVerification('board','manual-verify');await f.batch.scan();
    expect(f.verify).toHaveBeenCalledOnce();
    expect(f.verify.mock.calls[0][0].checks).toHaveLength(1);
    const page=await f.batch.capabilities.batchVerification('board');
    expect(page.entries).toEqual([]);
    expect(page.batches[0]).toMatchObject({version:candidate.version,items:[{title:'one',outcome:'passed'},{title:'two',outcome:'passed'}]});
    const projected=await f.batch.projectRecords('board',records('one','two'));
    expect(projected.items.every(row=>row.progress?.state==='completed'&&row.progress.runtimeVerified)).toBe(true);
    expect(f.execute).toHaveBeenCalledTimes(2);
});

it('preserves coordination completion and projects a missing runner and its batch on the decision',async()=>{
    const f=await fixture();
    await f.batch.register(work('one'));
    f.verify.mockImplementationOnce(async()=>undefined);
    await f.batch.scan();

    const page=await f.batch.capabilities.batchVerification('board');
    const verification=[{boardId:'board',projectId:'repo',batchId:page.batches[0].id,state:'manual',
        code:'BATCH_VERIFICATION_RUNNER_UNAVAILABLE'}];
    const recordsPage=records('one');
    const followUps=[{boardId:'board',itemId:'task-one',state:'blocked',phase:'cleanup',code:'WORKTREE_MISSING'}] as const;
    Object.assign(recordsPage.items[0].progress!,{followUps});
    expect((await f.batch.projectRecords('board',recordsPage)).items[0].progress).toMatchObject({
        state:'needs-action',sourceDelivered:true,runtimeVerified:false,followUps,verification,
    });
    const task:KanbanTaskProjection={phase:'completed',actions:['open-session']};
    expect(await f.batch.projectManagementTask('board','task-one',task)).toEqual({...task,verification});
});

it('checks an unknown Harness receipt on the next hourly scan using the original identity',async()=>{
    const f=await fixture(undefined,'production'),start=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(start);
    try{
        await f.batch.register(work('one'));
        f.verify.mockRejectedValueOnce(Object.assign(new Error(),{code:'BATCH_VERIFICATION_HARNESS_RESULT_UNKNOWN'}));
        await f.batch.scan();
        const pending=await f.batch.capabilities.batchVerification('board');
        expect(pending.entries[0]).toMatchObject({state:'verifying'});
        expect(pending.batches[0].completedAt).toBeUndefined();
        clock.mockReturnValue(start+60*60_000-1);await f.batch.scan();
        expect(f.verify).toHaveBeenCalledOnce();
        expect(f.wake).not.toHaveBeenCalled();
        clock.mockReturnValue(start+60*60_000);await f.batch.scan();
        const verified=await f.batch.capabilities.batchVerification('board');
        expect(verified.batches).toHaveLength(1);
        expect(verified.batches[0]).toMatchObject({id:pending.batches[0].id,items:[{title:'one',outcome:'passed'}]});
        expect(f.verify.mock.calls.map(([request])=>request.operationId)).toEqual([pending.batches[0].id,pending.batches[0].id]);
    }finally{clock.mockRestore();}
});

it('waives the latest failed check once and posts the original result and reason on the coordination task',async()=>{
    const f=await fixture();
    await f.batch.register(work('one'));
    f.verify.mockRejectedValueOnce(Object.assign(new Error(),{code:'BATCH_VERIFICATION_SANDBOX_UNAVAILABLE'}));
    await f.batch.scan();
    const previous=await f.batch.capabilities.batchVerification('board');
    const request={operationId:'waive-1',batchId:previous.batches[0].id,entryId:previous.entries[0].id,reason:'Fixture is unavailable'};
    const waive=f.batch.capabilities.waiveBatchVerification;
    await expect(waive('board',{...request,reason:' '})).rejects.toMatchObject({code:'BATCH_VERIFICATION_WAIVER_REASON_REQUIRED'});
    await waive('board',request);
    await waive('board',request);
    await expect(waive('board',{...request,reason:'Different reason'})).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
    await f.batch.scan();

    const page=await f.batch.capabilities.batchVerification('board');
    expect(page.entries).toEqual([]);
    expect(page.batches[0].items[0]).toMatchObject({outcome:'manual',code:'BATCH_VERIFICATION_SANDBOX_UNAVAILABLE',
        waiver:{reason:request.reason,actor:{kind:'human',id:'owner'}}});
    expect((await f.batch.projectRecords('board',records('one'))).items[0].progress)
        .toMatchObject({state:'completed',sourceDelivered:true,runtimeVerified:false,verification:[{state:'waived'}]});
    expect(await f.batch.projectManagementTask('board','task-one',{phase:'completed',actions:[]}))
        .toMatchObject({phase:'completed',verification:[{state:'waived',waiver:{reason:request.reason}}]});
    const notes=f.execute.mock.calls.map(([,call])=>call.command).filter(command=>command.type==='message');
    expect(notes.filter(note=>note.message.includes(request.reason))).toEqual([
        expect.objectContaining({itemId:'task-one',message:expect.stringContaining(candidate.version)}),
    ]);
});

it('checks every eligible entry once per round across projects and batches',async()=>{
    const f=await fixture(undefined,'production'),start=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(start);
    try{
        for(let i=0;i<26;i++)await f.batch.register({...work('item-'+i),projectId:i===25?'other':'repo',instructions:'check-'+i});
        f.verify.mockImplementation(async input=>input.checks.map(row=>({id:row.id,outcome:'retry',evidence:'retry next round'})));
        await f.batch.scan();
        const checks=()=>f.verify.mock.calls.flatMap(([request])=>request.checks.map(row=>row.id));
        expect(checks()).toHaveLength(26);
        expect(new Set(checks()).size).toBe(26);
        expect(f.verify.mock.calls.map(([request])=>request.checks.length)).toEqual([12,12,1,1]);
        clock.mockReturnValue(start+60*60_000-1);await f.batch.scan();
        expect(checks()).toHaveLength(26);
        clock.mockReturnValue(start+60*60_000);await f.batch.scan();
        expect(checks()).toHaveLength(52);
        expect(new Set(checks().slice(26)).size).toBe(26);
    }finally{clock.mockRestore();}
});

it('hides the superseded revision after the replacement passes',async()=>{
    const f=await fixture();
    await f.batch.register(work('one'));
    f.target.mockResolvedValue(undefined);await f.batch.scan();
    f.target.mockResolvedValue(candidate);
    await f.batch.register({...work('one',2),recordRevision:2});
    await f.batch.scan();await f.batch.scan();
    expect(f.verify).toHaveBeenCalledOnce();
    expect((await f.batch.capabilities.batchVerification('board')).entries).toEqual([]);
    expect((await f.batch.projectRecords('board',records('one'))).items[0].progress).toMatchObject({runtimeVerified:true});
});

it('keeps version drift and absent receipts out of passed results',async()=>{
    const f=await fixture();
    await f.batch.register(work('one'));
    f.verify.mockImplementation(async input=>{
        f.target.mockResolvedValue({...candidate,version:'replacement'});
        return input.checks.map(row=>({id:row.id,outcome:'passed',evidence:'retired version',finding:undefined}));
    });
    await f.batch.scan();
    const page=await f.batch.capabilities.batchVerification('board');
    expect(page.entries[0]).toMatchObject({state:'retry',code:'BATCH_VERIFICATION_VERSION_CHANGED'});
    expect(page.batches[0].items[0].outcome).toBe('retry');
    expect(f.execute).not.toHaveBeenCalled();
});

it('bounds a stalled verifier and records a retry without creating repair work',async()=>{
    const f=await fixture(30);
    f.verify.mockImplementationOnce(async()=>new Promise(()=>{}));
    await f.batch.register(work('one'));await f.batch.scan();
    const page=await f.batch.capabilities.batchVerification('board');
    expect(page.entries[0]).toMatchObject({state:'retry',code:'BATCH_VERIFICATION_TIMED_OUT'});
    expect(f.verify.mock.calls[0][1].aborted).toBe(true);
    expect(f.signal).not.toHaveBeenCalled();
});

it('records forbidden access and waits for explicit intervention across scans',async()=>{
    const f=await fixture();
    await f.batch.register(work('one'));
    await f.batch.capabilities.configureBatchVerification('board','enable-repair',true);
    f.verify.mockRejectedValueOnce(Object.assign(new Error('denied'),{code:'BATCH_VERIFICATION_PERMISSION_DENIED'}));
    await f.batch.scan();await f.batch.scan();
    expect(f.verify).toHaveBeenCalledOnce();expect(f.signal).not.toHaveBeenCalled();
    const page=await f.batch.capabilities.batchVerification('board');
    expect(page.entries[0]).toMatchObject({state:'manual',code:'BATCH_VERIFICATION_PERMISSION_DENIED'});
    expect(page.batches[0].items[0]).toMatchObject({outcome:'manual',code:'BATCH_VERIFICATION_PERMISSION_DENIED'});
    await f.batch.capabilities.runBatchVerification('board','permissions-fixed');await f.batch.scan();
    expect(f.verify).toHaveBeenCalledTimes(2);
});

it('recovers a batch interrupted by shutdown with the same operation identity',async()=>{
    const f=await fixture();
    f.verify.mockImplementationOnce(async()=>new Promise(()=>{}));
    await f.batch.register(work('one'));
    const running=f.batch.scan();
    await vi.waitFor(()=>expect(f.verify).toHaveBeenCalledOnce());
    await f.batch.quiesce();await running;
    const replacement=f.create();dispose.push(()=>replacement.quiesce());
    await replacement.scan();
    expect(f.verify.mock.calls.map(([request])=>request.operationId)).toEqual(Array(2).fill(f.verify.mock.calls[0][0].operationId));
    expect((await replacement.capabilities.batchVerification('board')).batches[0].items[0].outcome).toBe('passed');
    expect(f.execute).toHaveBeenCalledOnce();
});

it.each([false,true])('caps confirmed repairs at five across merges (changing findings: %s)',async(changingFindings)=>{
    const f=await fixture();
    await f.batch.capabilities.configureBatchVerification('board','enable-repair',true);
    let finding='same-regression';
    f.verify.mockImplementation(async input=>input.checks.map(row=>({id:row.id,outcome:'failed',evidence:'reproduced',finding})));
    for(let attempt=0;attempt<=5;attempt++){
        if(changingFindings)finding='finding-'+attempt;
        await f.batch.register(work('one',attempt+1));await f.batch.scan();
        const entry=(await f.batch.capabilities.batchVerification('board')).entries[0];
        const prior=changingFindings?0:attempt;
        expect(entry.repairAttempts).toBe(prior);
        if(attempt===5){expect(entry).toMatchObject({state:'manual',code:'BATCH_VERIFICATION_REPAIR_LIMIT'});break;}
        const instruction=f.signal.mock.calls[attempt][2];
        const receipt=JSON.parse(instruction.split('\n').at(-1)!);
        expect(batchRepairIdentity(receipt.verificationId)).toEqual({id:entry.id,batchId:entry.batchId});
        expect(receipt).toMatchObject({itemId:'task-one',evidence:'reproduced',version:candidate.version});
        const input={id:entry.id,batchId:entry.batchId!,boardId:'board',taskBoardId:'board',recordId:'one',itemId:'task-one',projectId:'repo',proposalId:'proposal-'+attempt};
        await expect(authorizeBatchRepair(f.journal,{...input,batchId:'old-batch'})).rejects.toMatchObject({code:'BATCH_VERIFICATION_REPAIR_UNAVAILABLE'});
        await authorizeBatchRepair(f.journal,input);await settleBatchRepair(f.journal,entry.id,input.proposalId);
        await authorizeBatchRepair(f.journal,input);await settleBatchRepair(f.journal,entry.id,input.proposalId);
        expect((await f.batch.capabilities.batchVerification('board')).entries[0].repairAttempts).toBe(prior+1);
    }
    await f.batch.scan();
    expect(f.signal).toHaveBeenCalledTimes(5);
    expect(f.escalate).toHaveBeenCalledOnce();
    expect((await f.batch.projectRecords('board',records('one'))).items[0].progress?.state).toBe('needs-action');
    await f.batch.capabilities.runBatchVerification('board','manual-after-limit');await f.batch.scan();
    expect(f.verify).toHaveBeenCalledTimes(7);
    expect(f.signal).toHaveBeenCalledTimes(5);
    expect(f.escalate).toHaveBeenCalledOnce();
});

it('supports per-case partial waivers, rejects baseline waivers, and settles the entry once all unresolved cases are waived',async()=>{
    const f=await fixture();
    await f.batch.register(work('one'));
    f.verify.mockImplementationOnce(async input=>input.checks.map(row=>({
        id:row.id,outcome:'manual' as const,code:'BATCH_VERIFICATION_MANUAL_CASES',
        evidence:'release.source [passed]: ok\ncase.env [manual]: timeout\ncase.ui [failed]: mismatch',
        cases:[
            {id:'release.source',kind:'baseline' as const,outcome:'passed' as const,evidence:'ok'},
            {id:'case.env',kind:'check' as const,outcome:'manual' as const,code:'VERIFICATION_TEST_ENVIRONMENT',evidence:'timeout'},
            {id:'case.ui',kind:'check' as const,outcome:'failed' as const,evidence:'mismatch'},
        ],
    })));
    await f.batch.scan();
    const initial=await f.batch.capabilities.batchVerification('board');
    const batchId=initial.batches[0].id,entryId=initial.entries[0].id;
    const waive=f.batch.capabilities.waiveBatchVerification;

    await expect(waive('board',{operationId:'w-base',batchId,entryId,caseIds:['release.source'],reason:'try baseline'}))
        .rejects.toMatchObject({code:'BATCH_VERIFICATION_WAIVER_STALE'});

    await waive('board',{operationId:'w-env',batchId,entryId,caseIds:['case.env'],reason:'Env flake accepted'});
    await f.batch.scan();
    const partial=await f.batch.capabilities.batchVerification('board');
    expect(partial.entries).toHaveLength(1);
    expect(partial.batches[0].items[0].waiver).toBeUndefined();
    expect(partial.batches[0].items[0].cases?.find(c=>c.id==='case.env')?.waiver?.reason).toBe('Env flake accepted');
    expect(partial.batches[0].items[0].cases?.find(c=>c.id==='case.ui')?.waiver).toBeUndefined();

    await waive('board',{operationId:'w-ui',batchId,entryId,caseIds:['case.ui'],reason:'Manual UI check passed'});
    await f.batch.scan();
    const settled=await f.batch.capabilities.batchVerification('board');
    expect(settled.entries).toEqual([]);
    expect(settled.batches[0].items[0].waiver?.reason).toBe('Manual UI check passed');
    const notes=f.execute.mock.calls.map(([,call])=>call.command).filter(command=>command.type==='message').map(note=>note.message);
    expect(notes.some(text=>text.includes('case.env')&&text.includes('Env flake accepted'))).toBe(true);
    expect(notes.some(text=>text.includes('case.ui')&&text.includes('Manual UI check passed'))).toBe(true);
});

it('persists board verification timeout within bounds and forwards it to verification requests',async()=>{
    const f=await fixture();
    await expect(f.batch.capabilities.configureBatchVerification('board','bad-low',false,10))
        .rejects.toMatchObject({code:'INVALID_VERIFICATION'});
    await expect(f.batch.capabilities.configureBatchVerification('board','bad-high',false,900))
        .rejects.toMatchObject({code:'INVALID_VERIFICATION'});
    await f.batch.capabilities.configureBatchVerification('board','set-timeout',true,300);
    const page=await f.batch.capabilities.batchVerification('board');
    expect(page.automaticRepair).toBe(true);
    expect(page.timeoutSeconds).toBe(300);
    await f.batch.register(work('one'));
    await f.batch.scan();
    expect(f.verify.mock.calls[0]?.[0]).toMatchObject({timeoutSeconds:300});
});

it('waives a verification blocked by authorization before a batch exists',async()=>{
    const f=await fixture();
    f.target.mockRejectedValue(Object.assign(Error('Denied'),{code:'SERVICE_PROJECT_UNAUTHORIZED'}));
    await f.batch.register(work('one'));
    await f.batch.scan();
    const before=await f.batch.capabilities.batchVerification('board');
    expect(before.batches).toEqual([]);
    expect(before.entries[0]).toMatchObject({state:'manual',code:'SERVICE_PROJECT_UNAUTHORIZED'});
    const request={operationId:'skip-before-batch',entryId:before.entries[0].id,reason:'The coordinator verified this locally.'};
    await f.batch.capabilities.waiveBatchVerification('board',request);
    await f.batch.capabilities.waiveBatchVerification('board',request);
    const after=await f.batch.capabilities.batchVerification('board');
    expect(after.entries).toEqual([]);
    expect(after.batches).toEqual([]);
    const {items}=await f.batch.projectRecords('board',records('one'));
    expect(items[0].progress?.verification?.[0]).toMatchObject({state:'waived',code:'SERVICE_PROJECT_UNAUTHORIZED',
        waiver:{reason:request.reason,actor:{id:'owner'}}});
    expect(f.verify).not.toHaveBeenCalled();
});

async function softwareFixture(){
    const {service,journal,verify,signal,escalate,wake}=await fixture();
    const catalog=vi.fn(async()=>[{id:'board'}]);
    const record=vi.fn(async()=>({status:'confirmed',title:'Current',content:'Edited',deliveryMode:'source'}));
    const mergeContext=vi.fn(async()=>({
        projectId:'repo',taskBoardId:'board',itemId:'task',acceptance:['Check task'],
        decision:{sourceBoardId:'board',recordId:'decision',recordRevision:2,runId:'run',
            snapshot:{content:'Frozen',deliveryMode:'build-cleanup'}},
    }));
    const provenance=vi.fn(async()=>candidate),includesMerge=vi.fn(async()=>true);
    const batch=createSoftwareBatchVerification({
        service:Object.assign(service,{catalog,record}),journal,verify,signal,escalate,wake,mergeContext,
        describe:async()=>({id:candidate.serviceId,version:candidate.version,project}),provenance,includesMerge,
    });
    dispose.push(()=>batch.quiesce());
    const job={id:'merge',boardId:'board',itemId:'task',scopeId:'scope',action:'merge',state:'succeeded',
        phase:'settled',createdAt:1,result:{targetHead:'b'.repeat(40)}} as ReviewJob;
    return {batch,job,journal,verify,mergeContext,provenance,includesMerge};
}

it('recovers a settled merge once and validates the deployed commit before and after the batch',async()=>{
    const f=await softwareFixture();
    await f.journal.update(jobKey(f.job.id),()=>f.job);
    await f.batch.scan();
    await f.batch.observeOperation(f.job);
    expect(f.mergeContext).toHaveBeenCalledOnce();
    expect(f.includesMerge).toHaveBeenCalledTimes(3);
    expect(f.verify).toHaveBeenCalledOnce();
    expect(f.verify.mock.calls[0][0].checks).toEqual([expect.objectContaining({instructions:'Frozen\n\nCheck task'})]);
    expect((await f.batch.capabilities.batchVerification('board')).batches[0].items[0].outcome).toBe('passed');
});

it('defers unproven merges and rejects a deployment outside the authorized project history',async()=>{
    const f=await softwareFixture();
    await f.batch.observeOperation({...f.job,state:'failed'});
    await f.batch.observeOperation({...f.job,result:{targetHead:'invalid'}});
    expect(f.mergeContext).not.toHaveBeenCalled();
    expect(await f.journal.get('verification-merge-observed:'+f.job.id)).toBeUndefined();
    await f.batch.observeOperation(f.job);
    f.includesMerge.mockResolvedValue(false);
    await f.batch.scan();
    expect(f.verify).not.toHaveBeenCalled();
    expect((await f.batch.capabilities.batchVerification('board')).entries[0]).toMatchObject({
        state:'waiting-deployment',code:'BATCH_VERIFICATION_VERSION_NOT_DEPLOYED',
    });
});

it('escalates an unavailable repair session without retrying the original notification',async()=>{
    const f=await fixture();
    await f.batch.capabilities.configureBatchVerification('board','enable-repair',true);
    f.verify.mockImplementation(async input=>input.checks.map(row=>({
        id:row.id,outcome:'failed',evidence:'reproduced',finding:'regression',
    })));
    f.signal.mockRejectedValueOnce(Object.assign(new Error('Closed'),{code:'MANAGEMENT_SESSION_NOT_READY'}));
    await f.batch.register(work('one'));
    await f.batch.scan();
    await f.batch.scan();
    expect(f.signal).toHaveBeenCalledOnce();
    expect(f.escalate).toHaveBeenCalledOnce();
    expect((await f.batch.capabilities.batchVerification('board')).entries[0]).toMatchObject({
        state:'manual',code:'MANAGEMENT_SESSION_NOT_READY',
    });
});

it('reads committed display rows without loading execution instructions and frozen work',async()=>{
    const f=await fixture();
    await f.batch.register({...work('one'),instructions:'PRIVATE_TEST_BODY'});
    expect(await f.journal.get(viewKey('board'))).toMatchObject({pending:[{recordId:'one'}]});
    const reads=vi.spyOn(f.journal,'getMany');
    const before=await f.batch.capabilities.batchVerification('board');
    expect(before.entries).toHaveLength(1);
    expect(JSON.stringify(before)).not.toContain('PRIVATE_TEST_BODY');
    expect(reads.mock.calls.flatMap(([keys])=>keys).some(k=>k.startsWith('verification-entry:'))).toBe(false);
    await f.batch.scan();
    reads.mockClear();
    const after=await f.batch.capabilities.batchVerification('board');
    expect(after.batches).toHaveLength(1);
    expect(after.batches[0].items[0].outcome).toBe('passed');
    expect(JSON.stringify(after)).not.toContain('PRIVATE_TEST_BODY');
    expect(reads.mock.calls.flatMap(([keys])=>keys).some(k=>k.startsWith('verification-batch:'))).toBe(false);
});
