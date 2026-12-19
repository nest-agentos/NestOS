import {afterEach, beforeEach, expect, it} from 'vitest';
import {once} from 'node:events';
import {Worker} from 'node:worker_threads';
import {workflowSchemaV1,type WorkflowDatabase} from '../src/storage/room-workflow-schema';
import {mkdir, mkdtemp, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SqliteRoomWorkflowStore,type WorkflowAttempt} from '../src/storage/room-workflow-store';

let directory: string;
const stores: SqliteRoomWorkflowStore[] = [];
const plan = {title:'review',nodes:[],policy:{maxDepth:2,maxConcurrency:4,rootTokenBudget:20,wallClockTimeoutMs:30000,approvalTimeoutMs:30000}};
const attempt = {runId:'run',branchId:'main',nodeId:'one',scopeTag:'',pinnedSnapshotIds:[],pinnedEntryIds:[]};
async function openStore() {
    const store = await SqliteRoomWorkflowStore.open(directory,'project');
    stores.push(store); return store;
}
beforeEach(async () => {directory=await mkdtemp(join(tmpdir(),'workflow-storage-'));});
afterEach(async () => {for (const store of stores.splice(0)) store.close(); await rm(directory,{force:true,recursive:true});});

it('fences a late attempt across SQLite connections and verifies published blob references after reopen',async () => {
    const first=await openStore(), second=await openStore();
    first.createRun('s','run','main',plan,'confirmed');
    const old=first.beginAttempt('begin1',attempt), current=second.beginAttempt('begin2',attempt);
    for (const row of [old,current]) {
        first.transition('queue'+row.attemptSeq,row.invocationId,'pending','queued');
        first.transition('run'+row.attemptSeq,row.invocationId,'queued','running');
    }
    expect(current.roomId).not.toBe(old.roomId);
    expect(() => first.commitBlackboardSnapshot('old',old,[],[])).toThrow('STALE_INVOCATION');
    const data=new TextEncoder().encode('原始证据\r\n😀\n\n最后一行');
    const [sha,duplicate]=await Promise.all([first.blobs.write(data),second.blobs.write(data)]);
    expect(duplicate).toBe(sha);
    expect(() => second.commitBlackboardSnapshot('broken',current,[],['missing'])).toThrow('BLOB_MISSING');
    const receipt=second.commitBlackboardSnapshot('publish',current,[],[sha]);
    const restored=await openStore();
    expect(restored.commitBlackboardSnapshot('publish',current,[],[sha])).toEqual(receipt);
    expect(() => restored.commitBlackboardSnapshot('publish',current,[],[])).toThrow('IDEMPOTENCY_MISMATCH');
    expect(restored.blobs.fetchBlobLines(receipt.snapshotId,sha,2,4).lines).toEqual(['😀','','最后一行']);
    expect(() => restored.blobs.fetchBlobLines('unrelated',sha,1,1)).toThrow('BLOB_NOT_REFERENCED');
    const orphan=await restored.blobs.write(new Uint8Array(2*1024*1024));
    expect(orphan).not.toBe(sha);
    await expect(restored.blobs.write(new Uint8Array(2*1024*1024+1))).rejects.toThrow('BLOB_TOO_LARGE');
    expect(restored.blobs.collect(Date.now()+1)).toBe(1);
    expect(restored.blobs.fetchBlobLines(receipt.snapshotId,sha,1,1).lines).toEqual(['原始证据']);
});

it('records each charge once and refuses an overdraw from a second connection', async () => {
    const first=await openStore(), second=await openStore();
    first.createRun('start','run','main',plan,'confirmed');
    expect(first.deductBudget('charge1','run',14).spent).toBe(14);
    expect(second.deductBudget('charge1','run',14).spent).toBe(14);
    expect(() => second.deductBudget('charge2','run',7)).toThrow('BUDGET_EXCEEDED');
    expect(second.deductBudget('charge3','run',6).spent).toBe(20);
});

it('atomically approves an override and guards explicit reads from already pinned downstream work', async () => {
    const a=await openStore(), b=await openStore();
    a.createRun('start','run','main',plan,'confirmed');
    const source=a.beginAttempt('begin',attempt);
    a.transition('queue',source.invocationId,'pending','queued');
    a.transition('run',source.invocationId,'queued','running');
    const provenance={...source,authorType:'agent' as const,authorId:'reviewer',createdAt:new Date().toISOString()};
    const entries=['original','derived','indirect'].map((entryId,i)=>({entryId,kind:'claim' as const,body:entryId,title:entryId,
        status:'active' as const,citations:i===0 ? [] : [i===1?'original':'derived'],provenance}));
    const snapshot=a.commitBlackboardSnapshot('commit',source,entries,[]);
    const inputs={...attempt,pinnedSnapshotIds:[snapshot.snapshotId],pinnedEntryIds:entries.map(row=>row.entryId)};
    const check=a.beginAttempt('checkpoint',{...inputs,nodeId:'check'});
    const downstream=b.beginAttempt('other',{...inputs,nodeId:'downstream'});
    a.transition('wait',check.invocationId,'pending','waiting_approval');
    const edit={supersedes:['original'],citations:[],title:'Correction',body:'Corrected premise'};
    expect(()=>a.applyHumanOverride('bad',check.invocationId,snapshot.snapshotId,'operator',[edit,edit])).toThrow('ENTRY_NOT_IN_VIEW');
    expect(b.board.read(downstream.invocationId).every(row=>row.entry.status==='active')).toBe(true);
    const corrected=a.applyHumanOverride('approve',check.invocationId,snapshot.snapshotId,'operator',[edit]);
    expect(corrected.disputedEntryIds).toEqual(['derived','indirect']);
    const review=b.readSnapshot('run','main',snapshot.snapshotId);
    expect(review.entries.filter(e=>e.status==='disputed').map(e=>e.entryId)).toEqual(['derived','indirect']);
    expect(b.applyHumanOverride('approve',check.invocationId,snapshot.snapshotId,'operator',[edit])).toEqual(corrected);
    const visible=b.board.read(downstream.invocationId);
    const override=visible.find(row=>row.entry.kind==='human_override')!.entry.entryId;
    expect(visible.find(row=>row.entry.entryId==='original')?.invalidation?.warning).toContain(override);
    expect(visible.filter(row=>row.entry.status==='disputed').map(row=>row.entry.entryId).sort()).toEqual(['derived','indirect']);
    expect(()=>b.board.checkCitations('main',['original'])).toThrow('CITATION_INVALIDATED');
});

it('requires an explicit evidence read before publication and reserves the remaining root budget atomically',async()=>{
    const a=await openStore(), b=await openStore();
    a.createRun('start','run','main',plan,'confirmed');
    const root=a.beginAttempt('first',attempt);
    a.transition('q',root.invocationId,'pending','queued');
    a.transition('r',root.invocationId,'queued','running');
    const source=a.publishDrafts('publish',root,'reviewer',[{entryId:'ev',kind:'evidence',title:'Record',body:'Original',citations:[]}],[]);
    const next=a.beginAttempt('next',{...attempt,nodeId:'consumer',pinnedSnapshotIds:[source.snapshotId],pinnedEntryIds:['ev']});
    a.transition('cq',next.invocationId,'pending','queued');
    a.transition('cr',next.invocationId,'queued','running');
    const draft={entryId:'claim',kind:'claim' as const,title:'Claim',body:'Derived',citations:['ev']};
    expect(()=>b.publishDrafts('claim',next,'reviewer',[draft],[])).toThrow('EVIDENCE_NOT_VERIFIED');
    b.verifyEntries(next.invocationId,['ev']);
    const claim=a.publishDrafts('claim',next,'reviewer',[draft],[]);
    expect(b.readSnapshot('run','main',claim.snapshotId)).toMatchObject({
        comparisonSnapshotIds:[source.snapshotId],diff:{added:['claim'],removed:['ev']},
        citations:[{entryId:'ev',title:'Record',snapshotId:source.snapshotId}],
    });
    expect(()=>b.readSnapshot('other','main',claim.snapshotId)).toThrow('SNAPSHOT_NOT_FOUND');
    a.reserveBudget('turn','run',15);
    expect(()=>b.reserveBudget('concurrent','run',6)).toThrow('BUDGET_EXCEEDED');
    expect(b.reserveBudget('turn','run',15)).toEqual({reserved:15});
    a.settleBudget('finish','turn',6);
    expect(b.settleBudget('finish','turn',6)).toEqual({used:6});
    expect(b.reserveBudget('concurrent','run',14)).toEqual({reserved:14});
});

it.each(['approve','edit'])('accepts the current revision at its loop limit through %s',async(action)=>{
    const db=await openStore(), executor={nodeKind:'single_agent' as const,agentId:'review',fallbackModels:[]};
    const nodes=[{nodeId:'a',dependsOn:[],onSignal:[],executor},{nodeId:'b',dependsOn:['a'],executor,
        onSignal:[{signal:'REVISE' as const,targetNodeId:'a',maxIterations:1}]}];
    db.startWorkflow('init','run','main',{...plan,nodes},'confirmed');
    const latest=()=>db.readWorkflow('run','main').invocations.at(-1)!;
    const complete=(revise:boolean)=>{
        const row=latest();
        expect(db.claimInvocation(row.invocationId)).toBe(true);
        const {snapshotId}=db.publishDrafts(row.invocationId+'-commit',row,'closer',[],[]);
        if (revise) expect(()=>db.submitControlSignal('wrong'+row.attemptSeq,row,{signal:'REVISE',targetNodeId:'a',blackboardCommitId:'foreign'}))
            .toThrow('CONTROL_SNAPSHOT_MISMATCH');
        db.submitControlSignal(row.invocationId+'-signal',row,revise ? {signal:'REVISE',targetNodeId:'a',blackboardCommitId:snapshotId}
            : {signal:'PASS',blackboardCommitId:snapshotId});
        return snapshotId;
    };
    complete(false);complete(true);complete(false);
    const snapshot=complete(true), held=latest();
    expect(held).toMatchObject({nodeId:'b',attemptSeq:2,status:'waiting_approval',errorCode:'REVISION_LIMIT'});
    expect(()=>db.approveWorkflow('wrong-approval','run','main',held.invocationId,'foreign','confirmed')).toThrow('SNAPSHOT_CHANGED');
    expect(held.reviewSnapshotId).toBe(snapshot);
    if (action==='edit') db.applyHumanOverride('approved',held.invocationId,snapshot,'operator',[
        {title:'Correction',body:'Revisit the finding',citations:[],supersedes:[]}]);
    else db.approveWorkflow('approved','run','main',held.invocationId,snapshot,'confirmed');
    db.claimInvocation(held.invocationId);
    expect(db.releaseRevision('run','main',held.invocationId)).toBe(true);
    expect(db.releaseRevision('run','main',held.invocationId)).toBe(true);
    expect(latest()).toMatchObject({nodeId:'a',attemptSeq:3,status:'queued'});
});

async function rawDatabase() {
    const moduleName='node:sqlite';
    const {DatabaseSync}=await import(moduleName) as {DatabaseSync:new(path:string)=>WorkflowDatabase};
    return new DatabaseSync(join(directory,'project','workflows.sqlite'));
}

it('authenticates encrypted spans after reopen, scopes reads and reclaims expired payloads',async()=>{
    const db=await SqliteRoomWorkflowStore.open(directory,'project',650);
    stores.push(db);
    db.createRun('start','run','main',plan,'confirmed');
    const row=db.beginAttempt('first',attempt), secret='confidential test trace 😀';
    const id=db.audit.record(row,'tool-1','tool',{toolExchange:{name:'read_entries',input:secret,output:['found']}},'turn');
    const reopened=await openStore(), raw=await rawDatabase();
    try {
        const {span,payload}=reopened.audit.read('run',id);
        expect(payload.toolExchange?.input).toBe(secret);
        expect(JSON.stringify(span)).not.toContain(secret);
        const trace=reopened.audit.list('run','',100);
        expect(trace.map(s=>s.kind).sort()).toEqual(['branch','invocation','node','run','tool','turn']);
        expect(trace.some(s=>s.spanId===span.parentSpanId && s.kind==='turn')).toBe(true);
        expect(reopened.audit.list('run',trace[1]!.spanId,1)).toEqual([trace[2]]);
        expect(()=>db.audit.read('other-run',id)).toThrow('AUDIT_SPAN_NOT_FOUND');
        const {encrypted_payload}=raw.prepare('SELECT encrypted_payload FROM audit_spans WHERE span_id=?').get(id) as {encrypted_payload:Uint8Array};
        expect(Buffer.from(encrypted_payload).includes(Buffer.from(secret))).toBe(false);
        expect((await stat(join(directory,'.audit-keys','project'))).mode & 0o777).toBe(0o600);
        expect(()=>raw.prepare('DELETE FROM audit_spans WHERE span_id=?').run(id)).toThrow('AUDIT_RETENTION_ACTIVE');
        expect(()=>raw.prepare('UPDATE audit_spans SET encrypted_payload=? WHERE span_id=?').run(new Uint8Array(30),id)).toThrow('IMMUTABLE_AUDIT_SPAN');
        raw.exec('BEGIN IMMEDIATE; DROP TRIGGER immutable_audit_span');
        raw.prepare('UPDATE audit_spans SET encrypted_payload=? WHERE span_id=?').run(new Uint8Array(30),id);
        const {WorkflowAudit}=await import('../src/storage/room-workflow-audit');
        const {readFile}=await import('node:fs/promises');
        const verifier=new WorkflowAudit(raw,'project',await readFile(join(directory,'.audit-keys','project')),650);
        expect(()=>verifier.read('run',id)).toThrow('AUDIT_INTEGRITY');
        raw.exec('ROLLBACK');
        await new Promise(resolve=>setTimeout(resolve,Math.max(0,Date.parse(span.expiresAt)-Date.now()+5)));
        expect(()=>db.audit.read('run',id)).toThrow('AUDIT_SPAN_NOT_FOUND');
        expect(db.audit.list('run','',100)).toEqual([]);
        for (let level=0;level<trace.length;level++) db.audit.collect();
        expect(raw.prepare('SELECT COUNT(*) AS count FROM audit_spans').get()).toMatchObject({count:0});
    } finally {raw.close();}
});

it('upgrades a version-one checkpoint and reconciles its existing Room reservation once',async()=>{
    await mkdir(join(directory,'project'));
    const raw=await rawDatabase();
    try {
        raw.exec(workflowSchemaV1);
        raw.exec("PRAGMA user_version=1; INSERT INTO budget_ledger VALUES('run',100,0,25)");
        raw.prepare('INSERT INTO chain_runs VALUES(?,?,?,?,?)').run('run','run','confirmed',JSON.stringify(plan),Date.now());
        raw.exec("INSERT INTO chain_branches(branch_id,run_id) VALUES('main','run'); INSERT INTO node_slots VALUES('main','one','',1,0,NULL)");
        raw.exec("INSERT INTO node_invocations VALUES('inv','main','one','',1,'running','[]','[]','room',NULL,NULL)");
        raw.exec("INSERT INTO budget_reservations VALUES('inv-room','run',25,0); INSERT INTO workflow_exchanges VALUES('inv',0,'digest')");
        const db=await openStore();
        expect(raw.prepare('PRAGMA user_version').get()).toMatchObject({user_version:11});
        expect(db.turnState('room')).toMatchObject({invocationId:'inv',phaseId:undefined,status:'running'});
        expect(raw.prepare('SELECT phase FROM workflow_exchanges').get()).toMatchObject({phase:'inv'});
        expect(db.hasLegacyRoomBudget('inv')).toBe(true);
        db.settleBudget('inv-legacy-usage','inv-room',12);
        db.settleBudget('inv-legacy-usage','inv-room',12);
        expect(db.hasLegacyRoomBudget('inv')).toBe(false);
        expect(raw.prepare('SELECT spent,reserved FROM budget_ledger').get()).toMatchObject({spent:12,reserved:0});
    } finally {raw.close();}
});

it('serializes a public reservation against a contending SQLite writer on another thread',async()=>{
    const db=await openStore();
    db.createRun('start','run','main',plan,'confirmed');
    const worker=new Worker(`
        const {parentPort,workerData}=require('node:worker_threads');
        const {DatabaseSync}=require('node:sqlite');
        const db=new DatabaseSync(workerData);
        db.exec("BEGIN IMMEDIATE; UPDATE budget_ledger SET spent=19 WHERE root_run_id='run'");
        parentPort.postMessage('locked');
        setTimeout(()=>{db.exec('COMMIT');db.close();},120);
    `,{eval:true,workerData:join(directory,'project','workflows.sqlite')});
    const finished=once(worker,'exit');
    try {
        await once(worker,'message');
        expect(()=>db.reserveBudget('overspend','run',5)).toThrow('BUDGET_EXCEEDED');
        expect(db.reserveBudget('last','run',1)).toEqual({reserved:1});
        expect(await finished).toEqual([0]);
    } finally {await worker.terminate();}
});

it('recovers the committed tool receipt after interruption between SQLite and CAS publication',async()=>{
    const db=await openStore();
    db.createRun('start','run','main',plan,'confirmed');
    const row=db.beginAttempt('first',attempt);
    db.transition('q',row.invocationId,'pending','queued');
    db.transition('r',row.invocationId,'queued','running');
    const write=db.blobs.write.bind(db.blobs);
    db.blobs.write=async()=>{throw new Error('fixture interruption');};
    const response={message:{role:'assistant' as const,content:'handoff'},results:[],invalid:false};
    let applied=0;
    const apply=()=>{
        applied++;
        db.publishDrafts('publish',row,'closer',[],[]);
        return response;
    };
    await expect(db.appendExchange(row.invocationId,row.invocationId,0,apply)).rejects.toThrow('fixture interruption');
    db.blobs.write=write;
    const restored=await openStore();
    expect(restored.exchanges(row.invocationId)).toEqual([response]);
    await restored.appendExchange(row.invocationId,row.invocationId,0,apply);
    expect(applied).toBe(1);
    expect(restored.readWorkflow('run','main').snapshots).toHaveLength(1);
    const raw=await rawDatabase();
    try {
        const result=raw.prepare('SELECT exchange,pending FROM workflow_exchanges').get();
        expect(result).toMatchObject({exchange:expect.stringMatching(/^[a-f0-9]{64}$/),pending:null});
    } finally {raw.close();}
});

it.each([[10,8],[3,2]])('restores %i scopes, requires quorum %i and holds conflicting claims',async(count,quorum)=>{
    const first=await openStore(),db=await openStore();
    const executor={nodeKind:'deterministic_gate' as const,registeredGateId:'evidence-present'};
    const source={nodeId:'inventory',dependsOn:[],onSignal:[],executor};
    const worker={...source,nodeId:'review',dependsOn:['inventory'],scatterBy:{sourceNodeId:'inventory',entryId:'items',reducerNodeId:'merge',
        failurePolicy:{kind:'quorum' as const,minimumSucceeded:quorum}}};
    const merge={...source,nodeId:'merge',dependsOn:['review']},workflow={...plan,nodes:[source,worker,merge]};
    first.startWorkflow('start','run','main',workflow,'ok');
    const state=()=>db.readWorkflow('run','main'),up=state().invocations[0]!;
    first.claimInvocation(up.invocationId);
    const scatterItems=Array.from({length:count},(_,i)=>({scopeTag:count===3?['order','payment','inventory'][i]!:'scope-'+i,task:'Inspect '+i}));
    const commit=first.publishDrafts('list',up,'inventory',[{entryId:'items',title:'Inventory',body:'Modules',kind:'evidence',citations:[],scatterItems}],[]);
    first.submitControlSignal('pass',up,{signal:'PASS',blackboardCommitId:commit.snapshotId});
    first.reconcileScatter('run','main');db.reconcileScatter('run','main');
    const scopes=state().invocations.filter(i=>i.scopeTag);
    expect(scopes.map(i=>i.scopeTask)).toEqual(scatterItems.map(i=>i.task));
    for (const [i,scope] of scopes.entries()) {
        expect(db.claimInvocation(scope.invocationId)).toBe(true);
        if (i>=quorum) {db.failTurn(scope.invocationId,undefined,'SCOPED_TIMEOUT',false);continue;}
        db.verifyEntries(scope.invocationId,['items']);
        const {snapshotId}=db.publishDrafts('s'+i,scope,'worker',[
            {entryId:'fact',kind:'evidence',title:'Source',body:'Same evidence',citations:[]},
            {entryId:'rec',kind:'claim',title:'Storage',body:i%2?'异步支付回调':'同步支付',assertion:{subject:'payment completion',value:i%2?'async':'sync'},citations:['items']}
        ],[]);
        db.submitControlSignal('p'+i,scope,{signal:'PASS',blackboardCommitId:snapshotId});
    }
    db.reconcileScatter('run','main');first.reconcileScatter('run','main');
    const parent=state().invocations.find(i=>i.nodeId==='review' && !i.scopeTag)!;
    expect(parent.status).toBe('partial_completed');
    const board=db.readSnapshot('run','main',parent.publishedSnapshotId!).entries;
    expect(board.filter(e=>e.kind==='evidence')).toHaveLength(1);
    expect(board.filter(e=>e.status==='disputed')).toHaveLength(quorum);
    expect(board.filter(e=>e.kind==='open_question')).toHaveLength(1);
    const held=state().invocations.find(r=>r.nodeId==='merge')!;
    expect(held).toMatchObject({status:'waiting_approval',errorCode:'REDUCER_CONFLICT'});
    const checkpoint=held.reviewSnapshotId!;
    expect(()=>db.approveWorkflow('skip','run','main',held.invocationId,checkpoint,'ok')).toThrow('UNRESOLVED_REDUCER_CONFLICT');
    expect(()=>db.applyHumanOverride('partial',held.invocationId,checkpoint,'user',[{title:'Test',body:'Review',supersedes:[],citations:[]}])).toThrow('UNRESOLVED_REDUCER_CONFLICT');
    db.applyHumanOverride('resolve',held.invocationId,checkpoint,'user',[{title:'Decision',body:'Use the agreed store',citations:[],
        supersedes:board.filter(e=>e.status==='disputed' || e.kind==='open_question').map(e=>e.entryId)}]);
    expect(state().invocations.find(r=>r.nodeId==='merge')?.status).toBe('queued');
});

it('bounds twenty model admissions across projects, preserves replay, and removes canceled waits',async()=>{
    const {WorkflowModelLimits}=await import('../src/storage/room-workflow-limits');
    const sqlite='node:sqlite',{DatabaseSync}=await import(sqlite);
    const limits=new WorkflowModelLimits(new DatabaseSync(':memory:'),{global:{rpm:4,tpm:400,slots:3},project:{rpm:3,tpm:300,slots:2}});
    const admit=(project:string,i:number,time=100)=>limits.admit(project,'op-'+i,'inv-'+i,'provider','model',100,time);
    try {
        expect(Array.from({length:20},(_,i)=>admit('A',i)).filter(Boolean)).toHaveLength(2);
        expect(admit('A',0)).toBe(true);
        expect(limits.waiting('A').size).toBe(18);
        expect(admit('B',0)).toBe(true);expect(admit('B',1)).toBe(false);
        limits.withdraw('A','inv-19');expect(limits.waiting('A').has('inv-19')).toBe(false);
        limits.release('A','op-0');expect(admit('A',2)).toBe(true);
        limits.release('A','op-1');expect(admit('A',3)).toBe(false);
        expect(admit('A',3,60100)).toBe(true);
        expect(limits.waiting('A').has('inv-3')).toBe(false);
        expect(limits.admit('C','new','inv','provider','other-model',50,100)).toBe(true);
    } finally {limits.close();}
});

it('rejects a coordinator proposal outside the confirmed allowlist and withdraws budget-exhausted waits',async()=>{
    const db=await openStore();
    const room={nodeKind:'swarm_room' as const,settings:{title:'Research',rules:'',maxTurns:1,tokenBudget:5000,members:[]},fallbackModels:[]};
    const source={nodeId:'Swarm_Evidence',executor:room,onSignal:[],dependsOn:[]};
    const root={...plan,nodes:[source],policy:{...plan.policy,rootTokenBudget:10000,preapprovedSubplans:true,allowedSwarms:[source.nodeId]}};
    db.startWorkflow('start','run','main',root,'confirmed');
    const row=db.readWorkflow('run','main').invocations[0]!;
    db.claimInvocation(row.invocationId);
    const {snapshotId}=db.publishDrafts('publish',row,'coordinator',[{entryId:'plan',title:'Proposal',body:'Test',kind:'decision',citations:[]}],[]);
    const child={...plan,nodes:[{...source,nodeId:'Swarm_ExternalExec'}]};
    db.submitControlSignal('illegal',row,{signal:'PROPOSE_SUBPLAN',subPlanDraft:child,blackboardCommitId:snapshotId});
    expect(db.readWorkflow('run','main').invocations).toMatchObject([{status:'blocked',errorCode:'SUBPLAN_SWARM_NOT_ALLOWED'}]);
    expect(db.audit.list('run','',10,{kind:'control'})).toHaveLength(1);
    for(let i=0;i<4;i++) expect(db.admitModel('busy'+i,'busy'+i,'mock','cheap',1)).toBe(true);
    expect(db.admitModel('queued',row.invocationId,'mock','cheap',1)).toBe(false);
    db.reserveBudget('bill','run',10000,row);
    db.settleBudget('receipt','bill',10000);
    expect(()=>db.admitModel('queued',row.invocationId,'mock','cheap',1)).toThrow('BUDGET_EXCEEDED');
    expect(db.rateWaiting().size).toBe(0);
});

it('replays op_999 after SIGKILL of an isolated writer without another invocation or charge',async()=>{
    const {fork}=await import('node:child_process'),{fileURLToPath}=await import('node:url');
    const childPlan={...plan,nodes:[{nodeId:'check',dependsOn:[],onSignal:[],executor:{nodeKind:'deterministic_gate' as const,registeredGateId:'evidence-present'}}]};
    const child=fork(fileURLToPath(new URL('./fixtures-swarm-crash.ts',import.meta.url)),[directory,JSON.stringify(childPlan)],
        {execArgv:['--import','tsx'],stdio:['ignore','ignore','pipe','ipc']});
    const exit=once(child,'exit');
    try {
        const ready=await Promise.race([once(child,'message'),exit]);
        expect(ready[0]).toBe('committed');
        child.kill('SIGKILL');expect(await exit).toEqual([null,'SIGKILL']);
        const db=await openStore();
        expect(db.startWorkflow('op_999','run','main',childPlan,'confirmed')).toEqual({runId:'run',branchId:'main'});
        expect(db.settleBudget('usage-1','model-1',7)).toEqual({used:7});
        const state=db.readWorkflow('run','main');
        expect(state.invocations).toHaveLength(1);
        expect(state.budget).toMatchObject({spent:7,reserved:0});
    } finally {if(child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');await exit;}
},25000);

it('keeps snap_02 pinned when delayed attempt one and attempt three race the downstream reader',async()=>{
    const {ScriptedMockLLM}=await import('../../../backend/app-core/tests/fixtures/mock-llm-script');
    const db=await openStore(),other=await openStore(),firstKey={nodeId:'Swarm_Evidence',attemptSeq:1,turn:1};
    db.createRun('start','run','main',plan,'ok');
    function running(op:string,input:WorkflowAttempt) {
        const row=db.beginAttempt(op,input);
        db.transition(op+'q',row.invocationId,'pending','queued');db.claimInvocation(row.invocationId);
        return row;
    }
    let release!:()=>void;
    const hold=new Promise<void>(r=>{release=r;});
    const model=new ScriptedMockLLM([{match:firstKey,content:'late',delayMs:5000}],async ms=>{expect(ms).toBe(5000);await hold;});
    const first=running('one',attempt);
    const late=model.respond(firstKey,{messages:[]}).then(()=>other.commitBlackboardSnapshot('late',first,[],[]));
    const next=running('two',attempt),blob=await db.blobs.write(new TextEncoder().encode('snap_02'));
    const cut=db.commitBlackboardSnapshot('head2',next,[],[blob]);
    const downstream=running('down',{...attempt,nodeId:'second',pinnedSnapshotIds:[cut.snapshotId]});
    const third=running('three',attempt),fresh=await other.blobs.write(new TextEncoder().encode('snap_03'));
    other.commitBlackboardSnapshot('head3',third,[],[fresh]);
    release();await expect(late).rejects.toThrow('STALE_INVOCATION');
    expect(db.readLines(downstream.invocationId,blob,1,1).lines).toEqual(['snap_02']);
    expect(()=>other.readLines(downstream.invocationId,fresh,1,1)).toThrow('BLOB_NOT_REFERENCED');
});

it('admits exactly the frozen swarm under explicit preapproval and records its inherited root budget',async()=>{
    const db=await openStore(),source={nodeId:'research',onSignal:[],dependsOn:[],executor:{nodeKind:'swarm_room' as const,
        settings:{title:'Research',rules:'',maxTurns:1,tokenBudget:4096,members:[]},fallbackModels:[]}};
    const root={...plan,nodes:[source],policy:{...plan.policy,preapprovedSubplans:true,allowedSwarms:[source.nodeId]}};
    db.startWorkflow('start','run','main',root,'ok');
    const row=db.readWorkflow('run','main').invocations[0]!;
    db.claimInvocation(row.invocationId);
    const {snapshotId}=db.publishDrafts('board',row,'research',[{entryId:'proposal',kind:'decision',title:'Repeat',body:'',citations:[]}],[]);
    db.submitControlSignal('expand',row,{signal:'PROPOSE_SUBPLAN',blackboardCommitId:snapshotId,subPlanDraft:{...plan,nodes:[source]}});
    const state=db.readWorkflow('run','main');
    expect(state.invocations.map(r=>[r.status,r.rootRunId])).toEqual([['completed','run'],['queued','run']]);
    expect(db.audit.list('run','',10,{kind:'plan_revision'})).toHaveLength(1);
});

it('retains actual over-reservation, drains waiters on settlement and replays the bill once',async()=>{
    const db=await openStore();
    const definition={...plan,nodes:[{nodeId:'one',dependsOn:[],onSignal:[],executor:{nodeKind:'deterministic_gate' as const,registeredGateId:'evidence-present'}}]};
    db.startWorkflow('start','run','main',definition,'ok');
    const row=db.readWorkflow('run','main').invocations[0]!;
    for(let i=0;i<4;i++) db.admitModel('busy'+i,'busy'+i,'mock','model',1);
    expect(db.admitModel('wait',row.invocationId,'mock','model',1)).toBe(false);
    db.reserveBudget('model','run',18,row);
    expect(db.availableBudget('other','run')).toEqual({available:2,waiting:true});
    expect(db.availableBudget('model','run').available).toBe(18);
    db.settleBudget('received','model',21);
    db.settleBudget('received','model',21);
    expect(db.readWorkflow('run','main').budget).toEqual({limit:20,spent:21,reserved:0,overReservation:3});
    expect(db.rateWaiting().size).toBe(0);
    expect(()=>db.admitModel('new',row.invocationId,'mock','model',1)).toThrow('BUDGET_EXCEEDED');
});

it('encrypts frozen requests, keeps them through a long pause and expires terminal replay references',async()=>{
    const db=await SqliteRoomWorkflowStore.open(directory,'project',1000);stores.push(db);
    db.createRun('start','run','main',plan,'confirmed');
    const row=db.beginAttempt('begin',attempt);
    const input={sessionId:'test',roundId:'op',connectionId:'model',messages:[{role:'user' as const,content:'SYNTHETIC_REPLAY_MARKER'}]};
    const round=row.invocationId+'-handoff-0';
    await db.prepareExchange(round,input,row.invocationId);
    const raw=await rawDatabase();
    try {
        const ref=()=>raw.prepare('SELECT digest FROM blob_refs WHERE owner_id=?').get(round+'-input') as {digest:string}|undefined;
        const bytes=db.blobs.readBytes(round+'-input',ref()!.digest);
        expect(bytes.includes(Buffer.from('SYNTHETIC_REPLAY_MARKER'))).toBe(false);
        db.replay.collect(Date.now()+5000);
        expect(await db.prepareExchange(round,{...input,messages:[]},row.invocationId)).toEqual(input);
        db.transition('cancel',row.invocationId,'pending','canceling');
        db.transition('stop',row.invocationId,'canceling','canceled');
        db.replay.collect(Date.now()+5000);
        expect(ref()).toBeUndefined();
    } finally {raw.close();}
});

it('resolves same-publication citations without accepting an unread, invented or circular premise',async()=>{
    const {localDraftReferences}=await import('../src/storage/room-workflow-drafts');
    const make=(entryId:string,citations:string[],kind:'evidence'|'claim'|'decision'='decision')=>({entryId,kind,title:entryId,body:entryId,citations});
    const source=make('source',[],'evidence'),view=new Map([['source',{...source,status:'active' as const,provenance:{
        ...attempt,invocationId:'input',attemptSeq:1,createdAt:'now',authorId:'host',authorType:'system_reducer' as const}}]]);
    expect([...localDraftReferences([make('recommend',['observed']),make('observed',['source'],'evidence')],view)]).toEqual(['observed']);
    expect(()=>localDraftReferences([make('claim',['observed'],'claim'),make('observed',['source'],'evidence')],view)).toThrow(expect.objectContaining({code:'EVIDENCE_NOT_VERIFIED',issues:[{field:'citations',entryId:'claim',unpublishedIds:['observed'],upstreamEvidenceIds:['source']}]}));
    expect(()=>localDraftReferences([make('one',['two']),make('two',['one'])],view)).toThrow('CYCLIC_DRAFT_CITATION');
    expect(()=>localDraftReferences([make('one',['raw']),make('raw',[],'evidence')],view)).toThrow('EVIDENCE_NOT_VERIFIED');
});

it('admits an older large request before new small requests in its project and model',async()=>{
    const {WorkflowModelLimits}=await import('../src/storage/room-workflow-limits');
    const sqlite='node:sqlite',{DatabaseSync}=await import(sqlite);
    const limit={rpm:600,tpm:600,slots:3},queue=new WorkflowModelLimits(new DatabaseSync(':memory:'),{global:limit,project:limit});
    const admit=(id:string,tokens:number,now:number)=>queue.admit('A',id,id,'provider','model',tokens,now);
    try {
        expect(admit('used',550,0)).toBe(true);
        queue.release('A','used');
        expect(admit('large',100,0)).toBe(false);
        expect(admit('small',10,10)).toBe(false);
        expect(queue.admit('A','other','other','provider','other-model',10,10)).toBe(true);
        expect(admit('large',100,5000)).toBe(true);
        expect(admit('small',10,6000)).toBe(true);
    } finally {queue.close();}
});

it('reclaims unused tokens once after a model receipt without reclaiming the RPM charge',async()=>{
    const {WorkflowModelLimits}=await import('../src/storage/room-workflow-limits');
    const sqlite='node:sqlite',{DatabaseSync}=await import(sqlite);
    const limit={rpm:3,tpm:600,slots:3},queue=new WorkflowModelLimits(new DatabaseSync(':memory:'),{global:limit,project:limit});
    const admit=(id:string,tokens:number,project='A')=>queue.admit(project,id,id,'provider','model',tokens,100);
    try {
        expect(admit('first',550)).toBe(true);
        expect(admit('second',500)).toBe(false);
        queue.release('A','first',30,100);
        expect(admit('second',500)).toBe(true);
        queue.release('A','first',0,100);
        expect(admit('over-remaining',100,'B')).toBe(false);
        queue.release('A','second',20,100);
        expect(admit('over-remaining',100,'B')).toBe(true);
        expect(admit('over-rpm',10,'C')).toBe(false);
    } finally {queue.close();}
});

it('shrinks a queued handoff quote while preserving a request with an accepted budget reservation',async()=>{
    const db=await openStore();
    db.createRun('start','run','main',plan,'confirmed');
    const row=db.beginAttempt('begin',attempt);
    const op=row.invocationId+'-handoff-0',input={sessionId:'test',roundId:op,connectionId:'model',
        maxTokens:20,messages:[{role:'user' as const,content:'Fixed input'}]};
    expect(await db.prepareExchange(op,input,row.invocationId,true)).toEqual(input);
    expect(await db.prepareExchange(op,{...input,maxTokens:12,messages:[]},row.invocationId,true)).toEqual({...input,maxTokens:12});
    db.reserveBudget(op,'run',15,row);
    expect(await db.prepareExchange(op,{...input,maxTokens:5},row.invocationId,true)).toEqual({...input,maxTokens:12});
});

it('raises the root token budget atomically when retrying a budget-blocked invocation',async()=>{
    const db=await openStore();
    const retryPlan={...plan,nodes:[{nodeId:'one',dependsOn:[],onSignal:[],executor:{nodeKind:'deterministic_gate' as const,registeredGateId:'no-disputes'}}]};
    db.createRun('start','run','main',retryPlan,'confirmed');
    const row=db.beginAttempt('begin',attempt);
    db.transition('q',row.invocationId,'pending','queued');
    db.transition('r',row.invocationId,'queued','running');
    db.reserveBudget('op-1','run',18,row);
    db.settleBudget('settle-1','op-1',18);
    db.transition('fail',row.invocationId,'running','blocked','BUDGET_EXCEEDED');
    expect(()=>db.retryWorkflow('retry-low','run','main',row.invocationId,18)).toThrow('ROOM_BUDGET_BELOW_USAGE');
    db.retryWorkflow('retry-raise','run','main',row.invocationId,200);
    const view=db.readWorkflow('run','main');
    expect(view.budget.limit).toBe(200);
    expect(view.invocations.at(-1)).toMatchObject({nodeId:row.nodeId,attemptSeq:2,status:'queued'});
});

function knowledgePlan(db:SqliteRoomWorkflowStore,revise=false) {
    const executor={nodeKind:'single_agent' as const,agentId:'test',fallbackModels:[]};
    const node=(nodeId:string,...dependsOn:string[])=>({nodeId,dependsOn,executor,onSignal:[]});
    const onSignal=revise?[{signal:'REVISE' as const,targetNodeId:'source',maxIterations:2,iterationBasis:'attempts' as const}]:[];
    const nodes=[node('source'),{...node('analysis','source'),onSignal},
        {...node('check','source'),onSignal,checkpointBeforeStart:!revise},node('consumer','analysis')];
    db.startWorkflow('init','run','main',{...plan,nodes},'ok');
    const find=(id:string)=>db.readWorkflow('run','main').invocations.filter(r=>r.nodeId===id).at(-1)!;
    const claim=(id:string)=>{
        const row=find(id);
        expect(db.claimInvocation(row.invocationId)).toBe(true);
        return row;
    };
    const source=claim('source');
    const draft={entryId:'ev',kind:'evidence' as const,title:'source',body:'test',citations:[]};
    const {snapshotId}=db.publishDrafts('commit',source,'lead',[draft],[]);
    db.submitControlSignal('control',source,{signal:'PASS',blackboardCommitId:snapshotId});
    return {find,claim,draft,snapshotId};
}

it('hides historical stage transcripts from snapshot reads, model tools and cross-run imports',async()=>{
    const db=await openStore();
    db.createRun('init','run','main',plan,'ok');
    const row=db.beginAttempt('start',attempt);
    db.transition('q',row.invocationId,'pending','queued');
    db.claimInvocation(row.invocationId);
    const sha=await db.blobs.write(new TextEncoder().encode('private transcript'));
    const provenance={...row,createdAt:new Date().toISOString(),authorType:'agent' as const,authorId:'lead',sourceBlobShas:[sha]};
    const entry={entryId:'ev',kind:'evidence' as const,status:'active' as const,title:'export',body:'fact',citations:[],provenance};
    const {snapshotId}=db.commitBlackboardSnapshot('archive',row,[entry],[sha]);
    const read=db.beginAttempt('read',{...attempt,nodeId:'other',pinnedSnapshotIds:[snapshotId],pinnedEntryIds:['ev']});
    expect(db.readSnapshot('run','main',snapshotId).entries[0]!.provenance.sourceBlobShas).toEqual([]);
    expect(()=>db.readSource('run','main',snapshotId,sha,1,1)).toThrow('BLOB_NOT_REFERENCED');
    expect(db.verifyEntries(read.invocationId,['ev'])[0]!.entry.provenance.sourceBlobShas).toEqual([]);
    expect(()=>db.readLines(read.invocationId,sha,1,1)).toThrow('BLOB_NOT_REFERENCED');
    const node={nodeId:'check',dependsOn:[],onSignal:[],executor:{nodeKind:'deterministic_gate' as const,registeredGateId:'no-disputes'}};
    db.startWorkflow('reuse','run2','branch2',{...plan,nodes:[node]},'ok',['ev']);
    const consumer=db.readWorkflow('run2','branch2').invocations.at(-1)!;
    expect(db.board.read(consumer.invocationId)[0]!.entry.body).toBe('fact');
    expect(()=>db.readLines(consumer.invocationId,sha,1,1)).toThrow('BLOB_NOT_REFERENCED');
});

it('exposes only the cited clarification after a publication and restart',async()=>{
    const db=await openStore(),{claim,draft,snapshotId}=knowledgePlan(db);
    const row=claim('analysis');
    async function supplement(key:string) {
        const sha=await db.blobs.write(new TextEncoder().encode(key));
        const answer=db.addSupplement(key,row,'which?',key,sha,[snapshotId],['ev'],'lead','evidence',[]);
        return {sha,id:answer.entryId};
    }
    const selected=await supplement('selected'),unrelated=await supplement('unrelated');
    db.verifyEntries(row.invocationId,[selected.id]);
    const claimDraft={...draft,kind:'claim' as const,entryId:'derived',citations:[selected.id]};
    const result=db.publishDrafts('derive',row,'lead',[claimDraft],[]);
    db.submitControlSignal('pass',row,{signal:'PASS',blackboardCommitId:result.snapshotId});
    const reopened=await openStore(),next=reopened.readWorkflow('run','main').invocations.at(-1)!;
    expect(next.nodeId).toEqual('consumer');
    expect(reopened.verifyEntries(next.invocationId,[selected.id])[0]!.entry.body).toEqual('selected');
    expect(reopened.readLines(next.invocationId,selected.sha,1,1).lines).toEqual(['selected']);
    expect(()=>reopened.verifyEntries(next.invocationId,[unrelated.id])).toThrow('ENTRY_NOT_IN_VIEW');
    expect(()=>reopened.readLines(next.invocationId,unrelated.sha,1,1)).toThrow('BLOB_NOT_REFERENCED');
});

it('rejects an ungrounded claim and a PASS invalidated after commit by a sibling checkpoint',async()=>{
    const db=await openStore(),{claim,find,draft,snapshotId}=knowledgePlan(db);
    const row=claim('analysis'),entry={...draft,kind:'claim' as const,entryId:'derived'};
    expect(()=>db.publishDrafts('invalid',row,'lead',[entry],[])).toThrow('EVIDENCE_NOT_VERIFIED');
    db.verifyEntries(row.invocationId,['ev']);
    const result=db.publishDrafts('derive',row,'lead',[{...entry,citations:['ev']}],[]);
    const check=find('check'),edit={title:'Correction',body:'updated',supersedes:['ev'],citations:[]};
    const other=await openStore();
    expect(other.applyHumanOverride('review',check.invocationId,snapshotId,'operator',[edit]).disputedEntryIds).toEqual(['derived']);
    expect(()=>db.submitControlSignal('pass',row,{signal:'PASS',blackboardCommitId:result.snapshotId})).toThrow('WORKFLOW_OUTPUT_INVALIDATED');
    expect(find('analysis').status).toBe('running');
    expect(find('consumer')).toBeUndefined();
});

it('merges simultaneous revisions of the same baseline before either attempt is admitted',async()=>{
    const db=await openStore(),{claim,find,draft}=knowledgePlan(db,true);
    const publications=['analysis','check'].map(id=>{
        const row=claim(id);
        const {snapshotId}=db.publishDrafts(id+'-commit',row,'lead',[{...draft,entryId:id}],[]);
        db.submitControlSignal(id+'-control',row,{signal:'REVISE',targetNodeId:'source',revisionFocusIds:[id],blackboardCommitId:snapshotId});
        return snapshotId;
    });
    const next=find('source');
    expect(next).toMatchObject({attemptSeq:2,status:'queued',revisionFocusIds:['analysis','check']});
    expect(next.pinnedSnapshotIds).toEqual(expect.arrayContaining(publications));
    expect(db.readWorkflow('run','main').invocations.filter(r=>r.status==='queued')).toEqual([next]);
    expect(db.claimInvocation(next.invocationId)).toBe(true);
});

it('records a slot acceptance against the exact snapshot and excludes unrelated original input from the reader',async()=>{
    const db=await openStore(),executor={nodeKind:'single_agent' as const,agentId:'review',fallbackModels:[]};
    const slots=[{slotId:'approved',kind:'decision' as const,minimumCount:1}];
    const producer={nodeId:'source',dependsOn:[],onSignal:[],executor,outputContract:{contractId:'demo',version:1,slots}};
    const inputContract={includeOriginal:false,requirements:[{sourceNodeId:'source',slotIds:['approved']}]};
    const consumer={nodeId:'consumer',dependsOn:['source'],onSignal:[],executor,inputContract};
    const sha=await db.blobs.write(new TextEncoder().encode('original'));
    db.startWorkflow('start','run','main',{...plan,nodes:[producer,consumer]},'ok',[],undefined,[{sha,body:'test',actor:'user'}]);
    const source=db.readWorkflow('run','main').invocations.at(-1)!;
    db.claimInvocation(source.invocationId);
    const decision={kind:'decision' as const,entryId:'published',slotId:'approved',title:'Decision',body:'approved',citations:[]};
    const {snapshotId}=db.publishDrafts('commit',source,'lead',[decision],[]);
    db.submitControlSignal('pass',source,{signal:'PASS',blackboardCommitId:snapshotId});
    const [span]=db.audit.list('run','',5,{kind:'control',invocationId:source.invocationId});
    expect(db.audit.read('run',span!.spanId).payload.acceptance).toMatchObject({
        snapshotId,invocationId:source.invocationId,acceptedSlots:['approved'],outcome:'accepted'});
    const next=db.readWorkflow('run','main').invocations.at(-1)!;
    expect(db.board.read(next.invocationId).map(r=>r.entry.entryId)).toEqual(['published']);
    expect(()=>db.readLines(next.invocationId,sha,1,1)).toThrow('BLOB_NOT_REFERENCED');
});

async function blockerPlan(optIn=true,anchored=true) {
    const db=await openStore(),executor={nodeKind:'swarm_room' as const,
        settings:{title:'Research',rules:'',maxTurns:1,tokenBudget:4000,members:[]},fallbackModels:[]};
    const nodes=['legal','finance','tech','normal'].map(nodeId=>({nodeId,dependsOn:[],onSignal:[],executor}));
    const policy=optIn?{...plan.policy,criticalBlockers:[{sourceNodeId:'legal',targetNodeIds:['finance','tech']}]}:plan.policy;
    const sha=await db.blobs.write(new TextEncoder().encode('original'));
    db.startWorkflow('init','run','main',{...plan,nodes,policy},'ok',[],undefined,[{sha,body:'test',actor:'user'}]);
    const find=(node:string)=>db.readWorkflow('run','main').invocations.find(i=>i.nodeId===node)!;
    const legal=find('legal'),finance=find('finance');
    expect(db.claimInvocation(legal.invocationId)).toBe(true);
    expect(db.claimInvocation(finance.invocationId)).toBe(true);
    const {entryId}=db.board.read(legal.invocationId)[0]!.entry;
    db.verifyEntries(legal.invocationId,[entryId]);
    const citationLines=anchored?[{entryId,blobSha:sha,startLine:1,endLine:1}]:[];
    const draft={entryId:'risk',kind:'claim' as const,title:'Risk',body:'Material finding',citations:[entryId],citationLines};
    const {snapshotId}=db.publishDrafts('commit',legal,'lead',[draft],[]);
    const signal={signal:'BLOCKED' as const,blockerReasonCode:'CRITICAL_BLOCKER',blackboardCommitId:snapshotId};
    return {db,find,legal,finance,signal};
}

it('journals authorized interruptions with the control receipt and replays only that branch after reopening',async()=>{
    const {db,find,legal,finance,signal}=await blockerPlan();
    const receipt=db.submitControlSignal('hold',legal,signal),other=await openStore();
    expect(other.submitControlSignal('hold',legal,signal)).toEqual(receipt);
    expect(find('finance')).toMatchObject({status:'paused_human',errorCode:'CRITICAL_BLOCKER'});
    expect(find('tech')).toMatchObject({status:'waiting_approval',errorCode:'CRITICAL_BLOCKER'});
    expect(find('normal').status).toBe('queued');
    const events=other.events.list('run','main');
    expect(events).toMatchObject([{operationId:'hold',sequence:1,type:'critical_blocker',affectedEntryIds:['risk'],
        interruptions:[{nodeId:'finance',status:'paused_human'},{nodeId:'tech',status:'waiting_approval'}]}]);
    expect(JSON.stringify(events)).not.toContain('Material finding');
    const [span]=other.audit.list('run','',10,{kind:'control',invocationId:legal.invocationId});
    expect(other.audit.read('run',span!.spanId).payload.workflowEvent).toEqual(events[0]);
    const edits=[{supersedes:[],citations:[],title:'Checked',body:'Proceed with caution'}];
    other.steer('resume','run','main',finance.invocationId,'operator',edits);
    const tech=find('tech');
    db.applyHumanOverride('correct',tech.invocationId,tech.reviewSnapshotId!,'operator',edits);
    expect(other.events.list('run','main',1,1)).toMatchObject([{sequence:2,type:'human_override',interruptions:[]}]);
    expect(other.events.list('run','main',2)).toMatchObject([{sequence:3,type:'human_override',interruptions:[]}]);
    expect(other.events.list('run','other')).toEqual([]);
    expect(other.events.list('other','main')).toEqual([]);
    for (const id of ['finance','tech']) {
        expect(find(id).status).toBe('queued');
        expect(find(id).errorCode).toBeUndefined();
    }
});

it.each([[false,true],[true,false]])('requires both opt-in (%s) and original lines (%s) for cross-room holds',async(optIn,anchored)=>{
    const {db,find,legal,signal}=await blockerPlan(optIn,anchored);
    db.submitControlSignal('hold',legal,signal);
    expect(find('legal').status).toBe('blocked');
    expect(find('finance').status).toBe('running');
    expect(find('tech').status).toBe('queued');
    expect(db.events.list('run','main')).toEqual([]);
});

it('rolls back the control, journal and all holds on an interruption failure and retries under the same ID',async()=>{
    const {db,find,legal,signal}=await blockerPlan();
    const raw=await rawDatabase();
    try {
        raw.exec(`CREATE TRIGGER fail_hold BEFORE UPDATE OF status ON node_invocations
            WHEN NEW.error_code='CRITICAL_BLOCKER' AND NEW.status='waiting_approval'
            BEGIN SELECT RAISE(ABORT,'HOLD_FAILED'); END`);
        expect(()=>db.submitControlSignal('hold',legal,signal)).toThrow('HOLD_FAILED');
        expect(find('legal').status).toBe('running');
        expect(find('finance').status).toBe('running');
        expect(db.events.list('run','main')).toEqual([]);
        raw.exec('DROP TRIGGER fail_hold');
        db.submitControlSignal('hold',legal,signal);
        const tech=find('tech');
        db.approveWorkflow('approve','run','main',tech.invocationId,tech.reviewSnapshotId!,'ok');
        expect(find('tech').status).toBe('queued');
        expect(find('tech').errorCode).toBeUndefined();
        expect(db.events.list('run','main')).toHaveLength(1);
    } finally {raw.close();}
});

async function pendingExternalDelivery() {
    const db=await openStore(),cap=7;
    const executor={nodeKind:'single_agent' as const,agentId:'review',fallbackModels:[]};
    const source={nodeId:'source',dependsOn:[],onSignal:[],executor};
    const remote={nodeId:'remote',dependsOn:['source'],onSignal:[],
        inputContract:{requirements:[{sourceNodeId:'source',slotIds:['approved']}]},
        executor:{nodeKind:'external_agent' as const,protocol:'A2A' as const,bindingId:'bound',budgetCap:cap}};
    const review={...source,nodeId:'review',dependsOn:['source'],checkpointBeforeStart:true};
    const sink={...source,nodeId:'sink',dependsOn:['remote']};
    db.startWorkflow('start','run','main',{...plan,nodes:[source,remote,review,sink]},'ok');
    const find=(id:string)=>db.readWorkflow('run','main').invocations.find(i=>i.nodeId===id)!;
    const first=find('source');
    expect(db.claimInvocation(first.invocationId)).toBe(true);
    const draft={entryId:'decision',slotId:'approved',kind:'decision' as const,title:'Approval',body:'Approved',citations:[]};
    const {snapshotId}=db.publishDrafts('commit',first,'lead',[draft],[]);
    db.submitControlSignal('pass',first,{signal:'PASS',blackboardCommitId:snapshotId});
    const row=find('remote'),op=row.invocationId+'-external';
    expect(db.claimInvocation(row.invocationId)).toBe(true);
    expect(db.externalIntent(row,op,cap,false)).toEqual({fresh:true});
    db.trackExternal(op,'remote-task');
    const body=JSON.stringify({result:'completed'}),sha=await db.blobs.write(new TextEncoder().encode(body));
    return {db,op,cap,row,checkpoint:find('review'),result:{body,sha}};
}

it('retains the remote receipt and charge once when a human invalidates the required input in flight',async()=>{
    const {db,op,cap,row,checkpoint,result}=await pendingExternalDelivery(),other=await openStore();
    const edit={supersedes:['decision'],citations:[],title:'Correction',body:'Approval withdrawn'};
    other.applyHumanOverride('override',checkpoint.invocationId,checkpoint.reviewSnapshotId!,'operator',[edit]);
    db.stageExternal(op,result.sha,result.body);
    db.finishExternal(row,op,cap,result);
    const restored=await openStore();
    restored.finishExternal(row,op,cap,result);
    expect(restored.externalReceipt(op)).toEqual({...result,taskId:'remote-task',settled:1});
    const view=restored.readWorkflow('run','main');
    expect(view.budget).toMatchObject({spent:cap,reserved:0});
    expect(view.invocations.find(i=>i.nodeId==='remote')).toMatchObject({
        status:'blocked',errorCode:'WORKFLOW_INPUT_MISSING',publishedSnapshotId:undefined});
    expect(view.snapshots.some(s=>s.producer.nodeId==='remote')).toBe(false);
    expect(view.invocations.some(i=>i.nodeId==='sink')).toBe(false);
    const spans=restored.audit.list('run','',10,{invocationId:row.invocationId,kind:'tool'}).filter(s=>s.operationId===op+'-receipt');
    expect(spans).toHaveLength(1);
    expect(restored.audit.read('run',spans[0]!.spanId).payload.toolExchange?.output).toEqual(result);
    expect(restored.audit.list('run','',10,{invocationId:row.invocationId,kind:'control'})).toEqual([]);
});

it('keeps a staged remote result retryable on storage faults and releases downstream work after recovery',async()=>{
    const {db,op,cap,row,result}=await pendingExternalDelivery(),raw=await rawDatabase();
    db.stageExternal(op,result.sha,result.body);
    try {
        raw.exec(`CREATE TRIGGER fail_remote BEFORE INSERT ON workflow_controls WHEN NEW.node_id='remote'
            BEGIN SELECT RAISE(ABORT,'REMOTE_WRITE_FAILED'); END`);
        expect(()=>db.finishExternal(row,op,cap,result)).toThrow('REMOTE_WRITE_FAILED');
        expect(db.externalReceipt(op)).toMatchObject({...result,settled:0});
        expect(db.readWorkflow('run','main').budget).toMatchObject({spent:0,reserved:cap});
        raw.exec('DROP TRIGGER fail_remote');
    } finally {raw.close();}
    const restored=await openStore();
    restored.finishExternal(row,op,cap,result);
    const view=restored.readWorkflow('run','main');
    expect(view.budget).toMatchObject({spent:cap,reserved:0});
    expect(view.snapshots.filter(s=>s.producer.nodeId==='remote')).toHaveLength(1);
    expect(view.invocations.find(i=>i.nodeId==='sink')?.status).toBe('queued');
});

it('keeps navigation synchronized for Room edits, archive, purge and rollback',async()=>{
    const db=await openStore();
    db.createRun('start','run','main',{...plan,nodes:[{nodeId:'one'}]} as unknown as typeof plan,'confirmed');
    const {roomId}=db.beginAttempt('attempt',attempt);
    const raw=await rawDatabase();
    try{
        const document=JSON.stringify({room:{settings:{title:'Title'},createdAt:10,updatedAt:11,
            lifecycleMode:'interactive',branches:[],messages:['PRIVATE']}});
        raw.prepare('INSERT INTO workflow_room_documents VALUES(?,?,?)').run(roomId,1,document);
        expect(db.adoptedRooms([roomId,'unknown'])).toEqual(new Set([roomId]));
        expect(db.roomSummaries()).toMatchObject([{id:roomId,title:'Title'}]);
        expect(db.listRuns(undefined,true,undefined,false).runs).toHaveLength(1);
        raw.exec("UPDATE workflow_room_documents SET document=json_set(document,'$.room.archive.at',20,'$.room.settings.title','Changed')");
        expect(db.listRuns(undefined,true,undefined,false).runs).toHaveLength(0);
        expect(db.roomSummaries()).toMatchObject([{title:'Changed',archivedAt:20}]);
        raw.exec("BEGIN; UPDATE workflow_room_documents SET document=json_set(document,'$.purged',1); ROLLBACK");
        expect(db.roomSummaries()).toHaveLength(1);
        raw.exec("UPDATE workflow_room_documents SET document=json_set(document,'$.purged',1)");
        expect(db.roomSummaries()).toEqual([]);
        expect(db.listRuns().runs).toEqual([]);
        expect(db.adoptedRooms([roomId])).toEqual(new Set([roomId]));
    }finally{raw.close();}
});
