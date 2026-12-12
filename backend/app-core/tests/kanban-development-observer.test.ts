import {kanbanJournalOptions} from '../src/kanban/host-policy';
import {memoryChannels} from './helpers/session-channels';
import {afterEach, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {createKanbanModule} from '@nestos/kanban';
import {SeqKanbanStore} from '@nestos/kanban/storage';
import type {KanbanCommand, KanbanService} from '@nestos/kanban/contracts';
import {KanbanAutomationJournal} from '@nestos/kanban/integration';
import {UserEventService} from '../src/events/service';
import {publishPromptBundle} from '../src/run/prompt-bundle';
import {developmentObserver} from '../src/presets/kanban-development-observer';

const closes: Array<() => Promise<void>> = [];
afterEach(async () => {for (const close of closes.splice(0).reverse()) await close();});
async function fixture(verifyDelivery?: (dispatchId: string) => Promise<void>, lifecycle?: Parameters<typeof developmentObserver>[0]['lifecycle'], exchange?: Parameters<typeof developmentObserver>[0]['exchange'], deniedLearning = false, replyTask?:Parameters<typeof developmentObserver>[0]['replyTask'],recoverMissingResult?:Parameters<typeof developmentObserver>[0]['recoverMissingResult']) {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}); closes.push(() => manager.dispose());
    const fs = await manager.openFileSystem('/'), store = await SeqKanbanStore.open(fs), journal = new KanbanAutomationJournal(fs, kanbanJournalOptions);
    await journal.open();
    const actor = {kind: 'human' as const, id: 'admin'}, principal = {kind: 'service' as const, id: 'worker'};
    const service = createKanbanModule({store, actor, authorize: async () => {}});
    const coordinator = Object.assign(Object.create(service), {execute: vi.fn(async (board: string, request: Parameters<KanbanService['execute']>[1]) => {
        if (request.command.type === 'append-record') throw Object.assign(new Error('Coordinator cannot append records'), {code: 'FORBIDDEN'});
        return service.execute(board, request);
    })});
    const worker = createKanbanModule({store, actor: principal, authorize: async () => {}});
    await service.create({id: 'board', title: 'Board', scope: {kind: 'system'}, policy: {requireEstimate: false, review: 'independent'},
        members: [{...actor, responsibility: 'Review', roles: ['coordinator', 'reviewer']}, {...principal, responsibility: 'Work', roles: ['worker']}]});
    let seq = 0;
    const command = async (client: KanbanService, command: KanbanCommand) => client.execute('board', {
        operationId: 'request-' + ++seq, expectedRevision: (await client.read('board')).revision, command});
    await command(service, {type:'create-item',item:{id:'management-root',taskType:'coordination',title:'Manage work',responsibility:'Coordinate',acceptance:'All children accepted'}});
    await command(service, {type: 'publish-plan', plan: {schema: 'kanban.plan/1',rootItemId:'management-root', id: 'plan', revision: 1, sealed: true,
        items: [{id: 'item', title: 'Task', responsibility: 'Work', acceptance: 'Evidence', assignee: principal, dependsOn: [], outputs: ['result']}]}});
    await command(service, {type: 'link-reference', itemId: 'item', reference: {system: 'nestos-remote-project', id: 'project'}});
    await command(worker, {type: 'prepare-dispatch', itemId: 'item', dispatchId: 'attempt'});
    const dispatch = (await service.workflow('board')).dispatches.attempt;
    const directory = '/workspace/_nestos/worktrees/attempt/_nestos/kanban', scope = {runId: 'plan', itemId: 'item', attemptId: 'attempt'};
    await journal.update('worktree:attempt', () => ({directory: '/workspace/_nestos/worktrees/attempt', branch: 'work/attempt', baseCommit: 'a'.repeat(40)}));
    const channels=memoryChannels();
    await journal.update('development-workspace:attempt',()=>({channelId:'attempt',projectId:'project',directory:'/workspace/_nestos/worktrees/attempt',policy:{commit:'changes',prompts:{version:1,files:[]}},repositories:[],availableRepositories:[]}));
    const events = await UserEventService.open(fs);
    let learningService = deniedLearning ? coordinator : service;
    const observer = developmentObserver({learningService: () => learningService, fs, events, verifyDelivery, lifecycle, exchange, replyTask,recoverMissingResult, kernel: {inspectSession: async () => ({getShared: async () => undefined})},
        remote:{sessionChannel:channels.channel,projectHarness:async()=>({subscribeChannel:()=>()=>{},close:async()=>{}}) as never},
        projects: {get: async () => ({path: '/project'}) as never, openWorkspace: async () => ({fs, dispose: async () => {}}) as never}, wake() {}});
    closes.push(() => observer.dispose());
    const publish = async(id: string,type:string)=>{channels.report('attempt',id,{type,content:'Business message'});};
    return {observer,coordinator,authorizeLearning: () => {learningService = service;},fs, directory, scope, publish, channels, service, events, journal, dispatch, observe: (outcome: 'running' | 'succeeded' | 'failed' | 'cancelled', executionSessionId?: string) => observer.observe({boardId: 'board', dispatch,
        service: coordinator, worker, observation: {outcome, executionSessionId, ...(outcome === 'succeeded' ? {outputs: []} : {})}})};
}
it.each([false,true])('registers terminal learnings with the host record service and recovers a rejected frozen receipt (%s)', async denied => {
    const f = await fixture(undefined, undefined, undefined, denied);
    await f.service.execute('board', {operationId: 'bind-learning-session', expectedRevision: (await f.service.read('board')).revision,
        command: {type: 'observe-execution', dispatchId: f.dispatch.id, fence: f.dispatch.fence, outcome: 'running', executionSessionId: 'session'}});
    await f.service.execute('board', {operationId: 'link-learning-session', expectedRevision: (await f.service.read('board')).revision,
        command: {type: 'link-reference', itemId: 'item', reference: {system: 'nestos-execution-session', id: 'session', revision: f.dispatch.id}}});
    f.channels.report('attempt', 'learning-result', {type: 'result', content: 'Done', payload: {learnings: [{id: 'receipt', itemId: 'item',
        event: 'Lost receipt', handling: 'Inspect original operation', reason: 'Avoid duplicate work', result: 'Recovered', conditions: 'Stable identity'}]}});
    await f.observe('running', 'session');
    expect((await f.service.records('board')).total).toBe(0);
    if (denied) {
        expect(await f.observe('succeeded', 'session')).toMatchObject({outcome: 'unknown', code: 'FORBIDDEN'});
        expect((await f.service.records('board')).total).toBe(0); f.authorizeLearning();
    }
    expect(await f.observe('succeeded', 'session')).toMatchObject({outcome: 'succeeded'});
    expect(await f.observe('succeeded', 'session')).toMatchObject({outcome: 'succeeded'});
    expect((await f.service.records('board', {itemId: 'item'})).total).toBe(1);
});
it('requires a result and native completion before returning a reviewable observation', async () => {
    const f = await fixture();
    expect(await f.observe('succeeded')).toMatchObject({outcome: 'unknown', code: 'WORKSPACE_RESULT_MISSING'});
    await f.publish('result', 'result');
    expect(await f.observe('running')).toMatchObject({outcome: 'running'});
    expect(await f.observe('succeeded')).toMatchObject({outcome: 'succeeded'});
    expect((await f.service.item('board', 'item')).item.status).toBe('claimed');
});
it('projects a management blocker reported after the dispatch was marked result missing',async()=>{
    const f=await fixture();
    const observation=await f.observe('succeeded');
    await f.service.execute('board',{operationId:'observe-missing',expectedRevision:(await f.service.read('board')).revision,
        command:{type:'observe-execution',dispatchId:f.dispatch.id,fence:f.dispatch.fence,outcome:observation.outcome,code:observation.code}});
    f.channels.report('attempt','missing-delivery',{type:'error',content:'No implementation or acceptance evidence',payload:{handler:'parent'}});
    expect(await f.observe('succeeded')).toMatchObject({outcome:'running',code:'WORKSPACE_ERROR_REPORTED'});
    expect((await f.service.item('board','item')).item.issues).toMatchObject([{id:'missing-delivery',handler:'parent',summary:'No implementation or acceptance evidence'}]);
});
it('continues a confirmed automatic task once after recording a missing formal result',async()=>{
 const recover=vi.fn(async()=>true);
 const f=await fixture(undefined,undefined,undefined,false,undefined,recover);
 vi.spyOn(f.coordinator,'record').mockResolvedValue({status:'confirmed'} as never);
 await f.journal.update<Record<string,unknown>>('development-workspace:attempt',old=>({...old,context:{
   decision:{sourceBoardId:'board',recordId:'decision',snapshot:{completion:'automatic'}},
 }}));
 f.channels.ensure('attempt').execution={sessionId:'native',turnId:'turn',operationId:'operation',status:'completed'};
 expect(await f.observe('succeeded')).toMatchObject({code:'WORKSPACE_RESULT_MISSING'});
 expect(recover).not.toHaveBeenCalled();
 Object.assign(f.dispatch,{outcome:'unknown',code:'WORKSPACE_RESULT_MISSING'});
 await f.observe('succeeded');await f.observe('succeeded');
 expect(recover).toHaveBeenCalledExactlyOnceWith('board','item',expect.stringMatching(/^auto-result-/));
});
it('queues a self-handled issue only after its native turn ends and preserves the blocker',async()=>{
    const reply=vi.fn<NonNullable<Parameters<typeof developmentObserver>[0]['replyTask']>>();
    const f=await fixture(undefined,undefined,undefined,false,reply);
    vi.spyOn(f.coordinator,'record').mockResolvedValue({status:'confirmed'} as never);
    await f.journal.update<Record<string,unknown>>('development-workspace:attempt',old=>({...old,context:{
        decision:{sourceBoardId:'board',recordId:'decision',snapshot:{completion:'automatic'}},
    }}));
    reply.mockImplementation(async (_board,request)=>{await f.journal.update('task-reply-delivered:'+request.operationId,()=>true);});
    const channel=f.channels.ensure('attempt');
    channel.execution={sessionId:'native',turnId:'turn',operationId:'operation',status:'running'};
    f.channels.report('attempt','self-issue',{type:'error',content:'Incomplete implementation',payload:{handler:'self'}});
    await f.observe('running');
    expect(reply).not.toHaveBeenCalled();
    channel.execution.status='completed';
    await f.observe('succeeded');
    await f.observe('succeeded');
    expect(reply).toHaveBeenCalledExactlyOnceWith('board',expect.objectContaining({itemId:'item',attemptId:'attempt',replyTo:'self-issue'}));
    expect((await f.service.item('board','item')).item.blocked?.reason).toBe('WORKSPACE_ERROR_REPORTED');
});
it('blocks clarification, emits one global notification, and does not let a result bypass it', async () => {
    const f = await fixture(); await f.publish('question', 'clarification');
    await f.observe('running'); await f.observe('running');
    expect((await f.service.item('board', 'item')).item.blocked?.reason).toBe('WORKSPACE_INPUT_REQUIRED');
    expect((await f.events.listNotifications()).items.filter(row => row.event.value.type === 'kanban.workspace.clarification')).toHaveLength(1);
    await f.publish('result', 'result');
    expect(await f.observe('succeeded')).toMatchObject({outcome: 'running', code: 'WORKSPACE_INPUT_REQUIRED'});
});

it('continues distinct completed turns with new progress despite historical self-handled issues',async()=>{
    const reply=vi.fn<NonNullable<Parameters<typeof developmentObserver>[0]['replyTask']>>();
    const f=await fixture(undefined,undefined,undefined,false,reply);
    vi.spyOn(f.coordinator,'record').mockResolvedValue({status:'confirmed'} as never);
    await f.journal.update<Record<string,unknown>>('development-workspace:attempt',old=>({...old,context:{
        decision:{sourceBoardId:'board',recordId:'decision',snapshot:{completion:'automatic'}},
    }}));
    reply.mockImplementation(async (_board,request)=>{await f.journal.update('task-reply-delivered:'+request.operationId,()=>true);});
    const channel=f.channels.ensure('attempt');
    channel.execution={sessionId:'native',turnId:'first',status:'completed'};
    for(const id of ['older','latest'])f.channels.report('attempt',id,{type:'error',content:'Remaining work',payload:{handler:'self'}});
    await f.observe('succeeded');
    expect(reply).not.toHaveBeenCalled();
    f.channels.report('attempt','parent-issue',{type:'clarification',content:'External dependency',payload:{handler:'parent'}});
    await f.publish('progress-with-question','progress');
    await f.observe('succeeded');
    expect(reply).not.toHaveBeenCalled();
    f.channels.report('attempt','parent-resolved',{type:'resolved',replyTo:'parent-issue',content:'External dependency supplied'});
    for(let i=0;i<4;i++){
        channel.execution.turnId='turn-'+i;
        await f.publish('progress-'+i,'progress');
        await f.observe('succeeded');
        await f.observe('succeeded');
    }
    expect(reply).toHaveBeenCalledTimes(3);
    for(const [,request] of reply.mock.calls)expect(request).toMatchObject({replyTo:'latest',operationId:expect.stringMatching(/^self-progress-/)});
    expect((await f.service.item('board','item')).item.issues?.filter(issue=>!issue.resolvedBy)).toHaveLength(2);
});

it('blocks policy violations and allows review only after successful verification', async () => {
    let allowed = false;
    const f = await fixture(async () => {if (!allowed) throw Object.assign(new Error('Unauthorized commit'), {code: 'UNAUTHORIZED_COMMIT'});});
    await f.publish('result', 'result');
    expect(await f.observe('succeeded')).toMatchObject({outcome: 'unknown', code: 'UNAUTHORIZED_COMMIT'});
    expect((await f.service.item('board', 'item')).item.blocked).toBeDefined();
    allowed = true;
    expect(await f.observe('succeeded')).toMatchObject({outcome: 'succeeded'});
    expect((await f.service.item('board', 'item')).item.blocked).toBeUndefined();
});

it('waits for declared terminal finalization before reporting successful delivery', async () => {
    let settled = false;
    const f = await fixture(undefined, {enqueue: async () => {}, scan: async () => {}, dispose: async () => {}, settled: async () => settled});
    await f.publish('result', 'result');
    expect(await f.observe('succeeded')).toMatchObject({outcome: 'running', code: 'LIFECYCLE_PENDING'});
    settled = true;
    expect(await f.observe('succeeded')).toMatchObject({outcome: 'succeeded'});
});

it('keeps a reported error recoverable after the turn completes and notifies once',async()=>{
    const f=await fixture();await f.publish('failure','error');
    expect(await f.observe('running')).toMatchObject({outcome:'running'});
    expect(await f.observe('succeeded')).toMatchObject({outcome:'running',code:'WORKSPACE_ERROR_REPORTED'});
    expect(await f.observe('succeeded')).toMatchObject({outcome:'running'});
    f.channels.report('attempt','fixed',{type:'resolved',replyTo:'failure',content:'Git repaired and checked'});
    const channel=f.channels.ensure('attempt');
    channel.execution={sessionId:'original-native',turnId:'resumed-turn',status:'running'};
    expect(await f.observe('succeeded')).toMatchObject({outcome:'running',code:undefined});
    channel.execution={...channel.execution,status:'completed'};
    expect(await f.observe('succeeded')).toMatchObject({outcome:'unknown',code:'WORKSPACE_RESULT_MISSING'});
    expect((await f.service.item('board','item')).item.blocked).toBeUndefined();
    await f.publish('result','result');
    expect(await f.observe('succeeded')).toMatchObject({outcome:'succeeded'});
    expect((await f.events.listNotifications()).items.filter(row=>row.event.value.type==='kanban.workspace.error')).toHaveLength(1);
});

it('publishes artifacts from immutable channel results rather than session summaries',async()=>{
    const f=await fixture();await f.publish('file-result','result');
    const result=await f.observe('succeeded');
    expect(result.outputs).toHaveLength(1);
    const payload=await f.journal.get<string>('artifact:'+result.outputs![0].sha256);
    expect(JSON.parse(payload!)).toEqual([expect.objectContaining({id:'file-result',type:'result',content:'Business message'})]);
});

it('keeps the task claimed and skips delivery/finalization while a context continuation runs', async () => {
    let waiting = true;
    const verify = vi.fn(async () => {}), enqueue = vi.fn(async () => {});
    const exchange = vi.fn(async () => ({outcome: waiting ? 'running' as const : 'succeeded' as const, code: waiting ? 'WORKSPACE_CONTEXT_PENDING' : undefined}));
    const f = await fixture(verify, {enqueue, scan: async () => {}, dispose: async () => {}, settled: async () => true}, exchange);
    const prompts = {version: 1 as const, files: []}, policy = {commit: 'changes', prompts};
    await f.journal.update('development-workspace:attempt', () => ({channelId:'attempt',projectId: 'project', directory: '/workspace/_nestos/worktrees/attempt', policy, repositories: [], availableRepositories: []}));
    await publishPromptBundle(f.fs, f.directory, prompts, {...f.scope, entry: 'prompts/task.md', commit: 'changes', repositories: [], availableRepositories: []});
    expect(await f.observe('succeeded')).toMatchObject({outcome: 'running', code: 'WORKSPACE_CONTEXT_PENDING'});
    expect((await f.service.item('board', 'item')).item.status).toBe('claimed'); expect(verify).not.toHaveBeenCalled(); expect(enqueue).not.toHaveBeenCalled();
    waiting = false; await f.publish('result', 'result'); expect(await f.observe('succeeded')).toMatchObject({outcome: 'succeeded'});
    expect(verify).toHaveBeenCalledOnce(); expect(enqueue).toHaveBeenCalledOnce();
});
it('clears only explicitly linked historical questions/errors and does not let unrelated progress clear them',async()=>{
    const f=await fixture();await f.publish('question','clarification');await f.publish('progress','progress');
    await f.observe('running');expect((await f.service.item('board','item')).item.issues).toContainEqual({id:'question',attemptId:'attempt',type:'clarification',summary:'Business message'});
    await f.publish('result','result');expect(await f.observe('succeeded')).toMatchObject({code:'WORKSPACE_INPUT_REQUIRED'});
    // The final resolution is a separate immutable v2 event.
    f.channels.report('attempt','resolved',{type:'resolved',replyTo:'question',content:'Answer has been incorporated'});
    expect(await f.observe('succeeded')).toMatchObject({outcome:'succeeded'});
    expect((await f.service.item('board','item')).item.blocked).toBeUndefined();
    expect((await f.service.item('board','item')).item.issues?.[0].resolvedBy).toBe('resolved');
});

it('repairs notification failure from the durable message receipt without changing business execution or acknowledging prematurely',async()=>{
    const f=await fixture();await f.publish('question','clarification');
    const tx=f.events.journal.transaction.bind(f.events.journal);let fail=true;
    vi.spyOn(f.events.journal,'transaction').mockImplementation(async callback=>{if(fail)throw new Error('Notify unavailable');return tx(callback);});
    expect(await f.observe('running')).toMatchObject({outcome:'running'});
    expect((await f.service.item('board','item')).item.issues?.[0]).toMatchObject({id:'question'});
    expect(f.channels.ensure('attempt').acks.has('question')).toBe(false);
    fail=false;await f.observe('running');await f.observe('running');
    expect(f.channels.ensure('attempt').acks.has('question')).toBe(true);expect((await f.events.listNotifications()).items.filter(row=>row.event.value.type==='kanban.workspace.clarification')).toHaveLength(1);
});

it('preserves real cancellation when the legacy business channel is missing',async()=>{
    const f=await fixture();
    await f.journal.update('development-workspace:attempt',()=>({projectId:'project'}));
    expect(await f.observe('cancelled')).toMatchObject({outcome:'cancelled'});
});
it('accepts repeated linked resolutions without overwriting the first closure or blocking a later native turn',async()=>{
    const f=await fixture();await f.publish('question','clarification');await f.observe('succeeded');
    f.channels.report('attempt','answer',{type:'resolved',replyTo:'question',content:'Scope confirmed'});
    f.channels.report('attempt','prepared',{type:'resolved',replyTo:'question',content:'Repository ready'});
    f.channels.ensure('attempt').execution={sessionId:'original-native',turnId:'later-turn',status:'running'};
    expect(await f.observe('succeeded')).toMatchObject({outcome:'running',code:undefined});
    const item=(await f.service.item('board','item')).item;
    expect(item.issues?.[0].resolvedBy).toBe('answer');expect(item.blocked).toBeUndefined();
    expect(f.channels.ensure('attempt').acks.get('prepared')).toEqual({status:'delivered'});
    await f.publish('result','result');expect(await f.observe('succeeded')).toMatchObject({outcome:'running'});
    f.channels.ensure('attempt').execution!.status='completed';expect(await f.observe('succeeded')).toMatchObject({outcome:'succeeded'});
});

it('exposes later native execution activity without reviving the settled original kernel turn',async()=>{
 const f=await fixture();f.channels.ensure('attempt').execution={sessionId:'native',turnId:'later',status:'running',observedAt:123456};
 const workflow=await f.service.workflow('board');workflow.dispatches.attempt.executionSessionId='execution';
 // The actual observer receives the internal Session identity with every execution observation.
 await f.journal.update('worktree:attempt',()=>({directory:'/workspace/_nestos/worktrees/attempt',branch:'work/attempt',baseCommit:'a'.repeat(40)}));
 const value=await f.observer.observe({boardId:'board',dispatch:workflow.dispatches.attempt,service:f.service,worker:f.service,observation:{outcome:'succeeded',executionSessionId:'execution'}});
 expect(value).toMatchObject({outcome:'running'});
 expect(await f.observer.sessionObservation({id:'board'} as never,'execution','/folder:project/@harness/codex/native')).toMatchObject({state:'running',lastActivityAt:123456,stale:false});
});

it('backfills a delivered legacy issue diagnostic from its immutable channel message',async()=>{
 const f=await fixture(),summary='WebRTC UDP bypasses the sandbox and CSP';
 await f.service.execute('board',{operationId:'legacy-network',expectedRevision:(await f.service.read('board')).revision,command:{type:'report-issue',itemId:'item',issue:{id:'network',attemptId:'attempt',type:'error'}}});
 f.channels.report('attempt','network',{type:'error',content:summary});
 await f.journal.update('workspace-issue:attempt:network',()=>({done:true}));
 await f.observe('running');
 const item=await f.service.item('board','item');
 expect(item.task).toMatchObject({phase:'error',reason:'network',reasonDetail:summary});
 const revision=item.item.revision;await f.observe('running');
 expect((await f.service.item('board','item')).item.revision).toBe(revision);
});

it('closes only verified host delivery failures and gives later failures a fresh identity',async()=>{
 let code:string|undefined='SOFTWARE_REPORT_TYPE_UNSUPPORTED';
 const f=await fixture(async()=>{if(code)throw Object.assign(Error(code),{code,diagnostic:'报告含工具符号链接：artifacts/bin/pnpm'});});
 await f.publish('result','result');await f.observe('succeeded');
 expect((await f.service.item('board','item')).task.reasonDetail).toContain('artifacts/bin/pnpm');
 code='SOFTWARE_REPORT_BUDGET_EXCEEDED';await f.observe('succeeded');
 code=undefined;expect(await f.observe('succeeded')).toMatchObject({outcome:'succeeded'});
 let item=(await f.service.item('board','item')).item;
 expect(item.issues).toHaveLength(2);expect(item.issues?.every(issue=>issue.resolvedBy?.startsWith('verified-delivery-'))).toBe(true);expect(item.blocked).toBeUndefined();
 code='SOFTWARE_REPORT_TYPE_UNSUPPORTED';await f.observe('succeeded');
 item=(await f.service.item('board','item')).item;
 expect(item.issues?.filter(issue=>!issue.resolvedBy)).toMatchObject([{id:'delivery-SOFTWARE_REPORT_TYPE_UNSUPPORTED-1'}]);
 expect(item.issues?.filter(issue=>issue.resolvedBy)).toHaveLength(2);
 code=undefined;await f.observe('succeeded');expect((await f.service.item('board','item')).item.blocked).toBeUndefined();
});
it('repairs a legacy host delivery error only after actual delivery verification succeeds',async()=>{
 const f=await fixture();await f.publish('result','result');
 const issue={id:'delivery-EIO',attemptId:'attempt',type:'error' as const};
 await f.service.execute('board',{operationId:'legacy-delivery-issue',expectedRevision:(await f.service.read('board')).revision,command:{type:'report-issue',itemId:'item',issue}});
 await f.journal.update('delivery-blocked:attempt',()=>({code:'EIO'}));
 expect(await f.observe('succeeded')).toMatchObject({outcome:'succeeded'});
 expect((await f.service.item('board','item')).item.issues?.[0]).toMatchObject({...issue,resolvedBy:'verified-delivery-EIO'});
});

it('rechecks a proven completed result after report packaging failed and the channel has late requests',async()=>{
    let failureCode:string|undefined='SOFTWARE_REPORT_BUDGET_EXCEEDED',conflict=false;
    const f=await fixture(async()=>{
        if(failureCode)throw Object.assign(Error('Report handoff'),{code:failureCode});
    },undefined,async ({observation})=>{
        if(conflict)throw Object.assign(Error('Late request'),{code:'CHANNEL_RESULT_CONFLICT'});
        return observation;
    });
    f.channels.ensure('attempt').execution={sessionId:'native',turnId:'turn',operationId:'operation',status:'completed'};
    await f.publish('result','result');
    Object.assign(f.channels.ensure('attempt').messages[0],{origin:{sessionId:'native',turnId:'turn',operationId:'operation'}});
    await expect(f.observe('succeeded')).resolves.toMatchObject({outcome:'unknown',code:'SOFTWARE_REPORT_BUDGET_EXCEEDED'});
    conflict=true;
    f.channels.ensure('attempt').execution={sessionId:'native',turnId:'cleanup-turn',operationId:'cleanup',status:'completed'};
    await expect(f.observe('succeeded')).resolves.toMatchObject({outcome:'unknown',code:'SOFTWARE_REPORT_BUDGET_EXCEEDED'});
    failureCode='ECANCELLED';
    await expect(f.observe('succeeded')).resolves.toMatchObject({outcome:'unknown',code:'ECANCELLED'});
    failureCode=undefined;
    await expect(f.observe('succeeded')).resolves.toMatchObject({outcome:'succeeded'});
    await expect(f.observe('succeeded')).resolves.toMatchObject({outcome:'succeeded'});
    expect((await f.service.item('board','item')).item.issues?.[0].resolvedBy).toBe('verified-delivery-SOFTWARE_REPORT_BUDGET_EXCEEDED');
});

it.each(['paused','disabled','revoked','manual','archived','changed','directory'] as const)('revalidates self recovery for %s workspaces',async mode=>{
    const reply=vi.fn<NonNullable<Parameters<typeof developmentObserver>[0]['replyTask']>>();
    const f=await fixture(undefined,undefined,undefined,false,reply);
    vi.spyOn(f.coordinator,'record').mockResolvedValue({status:mode==='revoked'?'proposed':'confirmed',
        title:mode==='changed'?'Changed':'Original',completion:mode==='manual'?'manual':'automatic',archivedAt:mode==='archived'?10:undefined} as never);
    vi.spyOn(f.coordinator,'read').mockImplementation(async()=>({...await f.service.read('board'),
        automation:{enabled:mode!=='disabled'},executionControl:{paused:mode==='paused'}}));
    if(mode==='directory')await f.journal.update('worktree:attempt',()=>null);
    await f.journal.update<Record<string,unknown>>('development-workspace:attempt',old=>({...old,directoryOnly:mode==='directory',context:{
        decision:{sourceBoardId:'board',recordId:'decision',snapshot:{title:'Original',completion:'automatic'}},
    }}));
    f.channels.ensure('attempt').execution={sessionId:'native',turnId:'turn',operationId:'operation',status:'completed'};
    f.channels.report('attempt','repair',{type:'error',content:'Incomplete',payload:{handler:'self'}});
    await f.observe('succeeded');
    expect(reply).toHaveBeenCalledTimes(mode==='directory'?1:0);
    expect((await f.service.item('board','item')).item.issues?.[0].resolvedBy).toBeUndefined();
});
