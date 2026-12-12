import {permitsRecovery,replyDigest,type AutomaticSource,type ReplyEvidence} from '../kanban/automatic-source';
import {recordDeliveryFailure,resolveDeliveryFailures,reportHandoffFailure} from '@nestos/kanban-development';
import {registeredTaskResult,registerTaskResultRecovery} from '@nestos/kanban/integration';
import {completedPublication} from './kanban-completed-result';
import {currentNativeSessionReader} from '../kanban/native-session-observer';
import {nativeSessionActivity} from '../kanban/native-session-activity';
import {registerSessionLearnings} from '../kanban/session-learnings';
import type {ChannelMessage} from '../run/channel-results';
import {kanbanJournalOptions} from '../kanban/host-policy';
import {consumeChannelMessages} from '../run/channel-messages';
import {createModuleLogger,sha256HexSync} from '@nestos/common';
import {DirectorySubscriptions} from '../run/directory-subscriptions';
import type {DevelopmentWorkspaceRecord} from './kanban-development';
import {readContextCatalog, type ContextInspector} from '../projects/harness-context-catalog';
import type {PreparedWorktree} from '@nestos/git-delivery/worktrees';
import {journalCommand,safeCode} from '@nestos/kanban/integration';
import type {IFileSystem} from '@nestos/vfs-core';
import type {ProjectService} from '@nestos/app-contracts/services';
import type {KanbanBoard,KanbanItem,KanbanCommand} from '@nestos/kanban/contracts';
import {unresolvedWorkIssues, type WorkMessage,type WorkMessageScope} from '@nestos/kanban/execution';
import {KanbanAutomationJournal} from '@nestos/kanban/integration';
import {REMOTE_PROJECT_REFERENCE} from '../kanban/resource-catalog';
import type {PersonalKanbanAutomationOptions} from '../kanban/personal-automation';
import type {UserEventService} from '../events/service';

type Input = Parameters<NonNullable<PersonalKanbanAutomationOptions['observeWork']>>[0];
interface Options {learningService(): import('@nestos/kanban/contracts').KanbanService; exchange?: ReturnType<typeof import('./kanban-channel-exchange').developmentWorkExchange>;
    replyTask?: NonNullable<import('@nestos/kanban/contracts').KanbanClient['replyTask']>;
    recoverMissingResult?(boardId:string,itemId:string,operationId:string):Promise<boolean>;
    verifyDelivery?(dispatchId: string): Promise<void>;
    handoffReports?(board:string,item:string,dispatch:string,service:import('@nestos/kanban/contracts').KanbanService):Promise<unknown>;
    lifecycle?: Pick<ReturnType<typeof import('./kanban-development-lifecycle').developmentLifecycle>, 'enqueue' | 'scan' | 'dispose' | 'settled'>;
    kernel: ContextInspector; fs: IFileSystem; events: UserEventService; projects: Pick<ProjectService, 'get' | 'openWorkspace'> & Partial<Pick<ProjectService,'forFolder'>>;
    remote?: Pick<import('../projects/remote-mounts').ProjectRemoteMountService, 'projectHarness' | 'sessionChannel'> & Partial<Pick<import('../projects/remote-mounts').ProjectRemoteMountService,'sessionStatus'>>; wake(): void}

export function developmentObserver(options: Options) {
    const journal = new KanbanAutomationJournal(options.fs, kanbanJournalOptions);
    const watches = new DirectorySubscriptions(),nativeActivity=nativeSessionActivity(journal); let stopped = false;
    const sessionObservation=options.remote?.sessionStatus&&options.projects.forFolder?currentNativeSessionReader({cached:nativeActivity.read,
        status:options.remote.sessionStatus,projects:{forFolder:options.projects.forFolder.bind(options.projects)}}):nativeActivity.read;
    const reader:Reader={options,journal,watches,nativeActivity,active:()=>!stopped};
    const observe:NonNullable<PersonalKanbanAutomationOptions['observeWork']>=input=>observeExecution(reader,input);
    return {observe,sessionObservation:(...args:Parameters<typeof sessionObservation>)=>stopped?nativeActivity.read(...args):sessionObservation(...args),
        scan:()=>options.lifecycle?.scan(),
        async quiesce(){stopped=true;await options.lifecycle?.dispose();},
        async dispose(){stopped=true;await options.lifecycle?.dispose();await watches.dispose();nativeActivity.clear();}};
}
interface Reader {
    options:Options;journal:KanbanAutomationJournal;watches:DirectorySubscriptions;
    nativeActivity:ReturnType<typeof nativeSessionActivity>;active():boolean;
}
interface Execution extends Reader {
    input:Input;item:KanbanItem;board:KanbanBoard;observedAt:number;stopping:boolean;
}
interface Observation extends Execution {
    workspace:DevelopmentWorkspaceRecord;projectId:string;scope:WorkMessageScope;
}
type NativeTurn={status?:string;sessionId?:string;turnId?:string;observedAt?:number;operationId?:string};
type Envelope={messages:ChannelMessage[];execution?:NativeTurn};
type Origin=Pick<ReplyEvidence,'turnId'|'sessionId'>;
interface Reports {
    messages:WorkMessage[];unresolved:WorkMessage[];publications:ChannelMessage[];
    execution?:NativeTurn;origin?:Origin;verified:boolean;
}
type Result=Promise<Input['observation']>;
async function observeExecution(reader:Reader,input:Input):Result {
    const observedAt=Date.now(),{journal,options}=reader;
    if(!reader.active())return input.observation;
    const [worktree,workspace]=await Promise.all([journal.get<PreparedWorktree>('worktree:'+input.dispatch.id),
        journal.get<DevelopmentWorkspaceRecord>('development-workspace:'+input.dispatch.id)]);
    if(!worktree&&!workspace?.directoryOnly)return input.observation;
    const board=await input.service.read(input.boardId);
    const item=board.items.find(row=>row.id===input.dispatch.itemId)??(await input.service.item(input.boardId,input.dispatch.itemId)).item;
    const execution={...reader,input,observedAt,board,item,stopping:board.lifecycle!==undefined};
    if(['failed','cancelled'].includes(input.observation.outcome))return observeStopped(execution);
    const projectId=item.externalRefs?.find(ref=>ref.system===REMOTE_PROJECT_REFERENCE)?.id;
    if(!projectId)throw Object.assign(new Error('Missing workspace project binding'),{code:'WORKSPACE_PROJECT_MISSING'});
    if(!workspace?.channelId||!options.remote)throw Object.assign(new Error('Session channel required'),{code:'SESSION_CHANNEL_REQUIRED'});
    const scope=workScope(item,input);
    const context={...execution,workspace,projectId,scope};
    await watchWorkspace(context,worktree);
    return advanceWorkspace(context,await readReports(context),worktree?.id??input.dispatch.id);
}
function workScope(item:KanbanItem,input:Input):WorkMessageScope {
    const runId=item.externalRefs?.find(ref=>ref.system==='nestos-decision-run')?.id??input.dispatch.planId;
    return {runId,itemId:item.id,attemptId:input.dispatch.id};
}
async function observeStopped({options,input,item,stopping,watches}:Execution):Result {
    const started=Date.now();
    if (!stopping && item.control?.action !== 'cancel') try {await options.lifecycle?.enqueue(input.boardId, input.dispatch, item, input.observation);}
    catch (error) {
        const code = (error as {code?: string}).code;
        createModuleLogger('kanban').warn('Stopped execution postload unavailable', {operation:'kanban.observe', operationId:input.dispatch.id, stage:'lifecycle.enqueue', result:'failure',
            code:code && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'LIFECYCLE_PREPARATION_FAILED', durationMs:Date.now()-started});
    }
    await watches.close(input.dispatch.id); return input.observation;
}

async function watchWorkspace({options,journal,watches,input,workspace,projectId}:Observation,worktree?:PreparedWorktree) {
    await watches.ensure(input.dispatch.id,async()=>{
        const client=await options.remote!.projectHarness(projectId);
        try {
            if (!client.subscribeChannel) throw Object.assign(new Error('Channel subscription unavailable'), {code: 'SESSION_CHANNEL_REQUIRED'});
            const stop=client.subscribeChannel(workspace.channelId!,options.wake);
            return async()=>{stop?.();await client.close();};
        }catch(error){await client.close();throw error;}
    });
    if(worktree)await linkReference(journal, input, {system: 'nestos-worktree', id: workspace?.worktreeId ?? worktree.id ?? input.dispatch.id,
        revision: JSON.stringify({projectId, directory: worktree.directory, branch: worktree.branch, baseCommit: worktree.baseCommit})});
    if(workspace.directoryOnly)await linkReference(journal,input,{system:'nestos-work-directory',id:workspace.channelId!,revision:JSON.stringify({projectId,directory:workspace.directory})});
    await linkResult(options, journal, input, projectId);
}
async function readReports(context:Observation):Promise<Reports> {
    const {options,journal,workspace,projectId,nativeActivity,scope,item,input}=context;
    const envelope=await options.remote!.sessionChannel(projectId,'messages',{scopeId:workspace.channelId}) as Envelope;
    await nativeActivity.record(input.boardId,input.observation.executionSessionId??input.dispatch.executionSessionId,envelope.execution);
    const completed=completedPublication(envelope as Parameters<typeof completedPublication>[0]);
    if(completed)await registerTaskResultRecovery(journal,{boardId:input.boardId,itemId:item.id,dispatchId:input.dispatch.id,resultId:completed.id});
    const messages = await consumeChannelMessages(envelope,scope,journal,
        message => deliver(options, journal, input, message), async (message,rejection) => {
            await options.remote!.sessionChannel(projectId,'acknowledge',{scopeId:workspace.channelId,id:message.id,
                ack:rejection?{status:'rejected',code:rejection}:{status:'delivered'}});
        });
    await reconcileIssues(journal,input,messages);
    return {messages,unresolved:unresolvedWorkIssues(messages),execution:envelope.execution,publications:envelope.messages,
        origin:recoveryOrigin(context,envelope.execution),verified:!!completed};
}
function recoveryOrigin({active,board,stopping}:Execution,turn?:NativeTurn):Origin|undefined {
    if(!active()||stopping||board.deletedAt||board.executionControl?.paused||board.automation?.enabled===false)return;
    if(turn?.status==='completed'&&turn.sessionId&&turn.turnId)return {sessionId:turn.sessionId,turnId:turn.turnId};
}
function issueCode(unresolved:WorkMessage[]) {
    if(unresolved.some(message=>message.type==='error'))return 'WORKSPACE_ERROR_REPORTED';
    if(unresolved.some(message=>message.type==='clarification'))return 'WORKSPACE_INPUT_REQUIRED';
}
async function advanceWorkspace(context:Observation,reports:Reports,worktreeId:string):Result {
    const {options,journal,item,workspace,input}=context;
    const {origin,messages,unresolved,execution,publications}=reports;
    if(origin&&context.active())await continueSelfHandledIssue(options,journal,input,item,unresolved,messages,workspace,worktreeId,origin);
    const code=issueCode(unresolved),working=execution?.sessionId&&['running','submitting'].includes(execution.status??'');
    if(working)return {...input.observation,outcome:'running',outputs:undefined,code};
    const published=messages.some(message=>message.type==='result');
    if(options.exchange&&!workspace.directoryOnly&&!unresolved.length){
        const observation=await observeExchange(options.exchange,journal,input,workspace,published,publications);
        context={...context,input:{...input,observation}};
    }
    return settleWorkspace(context,reports,published,code);
}
async function settleWorkspace(context:Observation,reports:Reports,published:boolean,code?:string):Result {
    const {options,stopping,input,item,watches}=context;
    if(['failed','cancelled'].includes(input.observation.outcome)){
        if(!stopping)await options.lifecycle?.enqueue(input.boardId,input.dispatch,item,input.observation);
        await watches.close(input.dispatch.id);
    }
    if(!['running','succeeded'].includes(input.observation.outcome))return input.observation;
    if(code)return {...input.observation,outcome:'running',outputs:undefined,code};
    if(input.observation.outcome!=='succeeded')return input.observation;
    if(!published)return missingResult(context,reports);
    return verifyWorkspace(context,reports);
}
async function missingResult(context:Observation,reports:Reports):Result {
    const {options,journal,input,item,observedAt,workspace}=context;
    const {messages}=reports;
    const code = 'WORKSPACE_RESULT_MISSING';
    if(reports.origin&&context.active()&&input.dispatch.code===code)
        await continueMissingResult(options,journal,input,item,workspace);
    if (input.dispatch.code !== code) createModuleLogger('kanban').warn('Workspace result publication missing', {
        operation: 'kanban.observe', operationId: input.dispatch.id, stage: 'channel.result', result: 'failure',
        code, durationMs: Date.now() - observedAt, messageCount: messages.length,
    });
    return {...input.observation, outcome: 'unknown', outputs: undefined, code};
}
async function verifyWorkspace(context:Observation,{messages,verified,publications}:Reports):Result {
    const {options,input,item,workspace,journal}=context;
    const results = publications.filter(row => row.message.type === 'result');
    if (results.length !== 1) return {...input.observation, outcome: 'unknown', outputs: undefined, code: 'CHANNEL_RESULT_INVALID'};
    if(workspace.directoryOnly&&!verified)return {...input.observation,outcome:'unknown',outputs:undefined,code:'WORKSPACE_RESULT_UNVERIFIED'};
    const result = results[0];
    if (result) try {
        await registerSessionLearnings({boardId: input.boardId, sessionId: input.observation.executionSessionId ?? input.dispatch.executionSessionId,
            messageId: result.id, payload: result.message.payload, publications, service: options.learningService(), journal});
    } catch (error) {
        return {...input.observation, outcome: 'unknown', outputs: undefined, code: (error as {code: string}).code};
    }
    try {await options.verifyDelivery?.(input.dispatch.id);if(!workspace.directoryOnly)await options.handoffReports?.(input.boardId,item.id,input.dispatch.id,input.service);}
    catch(error){return reportVerificationFailure(context,error);}
    return finishWorkspace(context,messages);
}
async function reportVerificationFailure({options,journal,input,item,scope,stopping,watches}:Observation,error:unknown):Result {
    const raw = (error as {code?: unknown})?.code;
    const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'DELIVERY_VERIFICATION_FAILED';
    const issueId=await recordDeliveryFailure(journal,input.dispatch.id,code);
    const detail=(error as {diagnostic?:unknown}).diagnostic;
    await deliver(options,journal,input,{schema:'work-message/1',...scope,id:issueId,type:'error',
        content:typeof detail==='string'&&detail.length<=1800?code+': '+detail:code});
    if(['VERIFICATION_RUNNING_VERSION_MISMATCH','VERIFICATION_CHANGED_SOURCE'].includes(code)){
        const failed={...input.observation,outcome:'failed' as const,outputs:undefined,code};
        if(!stopping)await options.lifecycle?.enqueue(input.boardId,input.dispatch,item,failed);
        await watches.close(input.dispatch.id);return failed;
    }
    return {...input.observation, outcome: 'unknown', outputs: undefined, code};
}
async function finishWorkspace({journal,input,item,options,watches,stopping}:Observation,messages:WorkMessage[]):Result {
    const resolution=await resolveDeliveryFailures(journal,input.service,{boardId:input.boardId,itemId:item.id,attemptId:input.dispatch.id});
    const {item: current} = await input.worker.item(input.boardId, input.dispatch.itemId);
    if (current.blocked?.reason === 'WORKSPACE_ERROR_REPORTED' && resolution!==undefined)
        await once(journal, input, 'delivery-unblock:'+resolution, {type: 'unblock-item', itemId: current.id, token: input.dispatch.fence});
    if (!stopping) await options.lifecycle?.enqueue(input.boardId, input.dispatch, item, input.observation);
    if (!stopping && options.lifecycle && !await options.lifecycle.settled(input.dispatch.id, input.observation.outcome))
        return {...input.observation, outcome: 'running', outputs: undefined, code: 'LIFECYCLE_PENDING'};
    const outputs=await journal.artifact(input.dispatch.id,messages.filter(message=>message.type==='result'));
    await watches.close(input.dispatch.id); return {...input.observation,outputs};
}
function mayContinue(item:KanbanItem,input:Input) {
    if(item.deletedAt||item.restartPending||item.owner?.token!==input.dispatch.fence)return false;
    return !item.control||item.control.action==='resume'&&item.control.state==='resumed';
}
function recoveryDecision(workspace:DevelopmentWorkspaceRecord) {
    const source=(workspace.context as {decision?:AutomaticSource}|undefined)?.decision;
    if((source?.snapshot as {completion?:string}|undefined)?.completion==='automatic')return source;
}
function selfIssues(issues:WorkMessage[],messages:WorkMessage[]) {
    return issues.every(row=>row.type==='error'&&row.handler==='self')&&!messages.some(row=>row.type==='result');
}
async function automaticSource(options:Options,input:Input,decision:AutomaticSource) {
    const service=decision.sourceBoardId===input.boardId?input.service:options.learningService();
    return permitsRecovery(service,decision);
}

async function continueMissingResult(options:Options,journal:KanbanAutomationJournal,input:Input,item:KanbanItem,workspace:DevelopmentWorkspaceRecord) {
    if(!options.recoverMissingResult||!mayContinue(item,input))return;
    const {boardId,dispatch}=input,operationId='auto-result-'+sha256HexSync(dispatch.id),key='task-auto-missing-result:'+dispatch.id,started=Date.now();
    const decision=recoveryDecision(workspace);
    if(!decision)return;
    try {
        if(await journal.get(key)||!await automaticSource(options,input,decision))return;
        if(!await options.recoverMissingResult(boardId,item.id,operationId))return;
        await journal.update(key,old=>old??true);
        createModuleLogger('kanban').info('Missing result continuation queued',{operationId,boardId,stage:'task.recovery.result',result:'success',durationMs:Date.now()-started});
    }catch(error){
        const code=(error as {code?:string}).code;
        createModuleLogger('kanban').warn('Missing result continuation unavailable',{operationId,boardId,stage:'task.recovery.result',result:'failure',
            code:code&&/^[A-Z0-9_]{1,80}$/.test(code)?code:'WORKSPACE_RESULT_RECOVERY_FAILED',durationMs:Date.now()-started});
    }
}

async function retainedAutomaticWork(options:Options,journal:KanbanAutomationJournal,input:Input,workspace:DevelopmentWorkspaceRecord,worktreeId:string) {
    const decision=recoveryDecision(workspace);
    if(!decision||await journal.get('worktree-cleanup:'+(workspace.worktreeId??worktreeId)))return false;
    return automaticSource(options,input,decision);
}
async function continueSelfHandledIssue(options:Options,journal:KanbanAutomationJournal,input:Input,item:KanbanItem,issues:WorkMessage[],messages:WorkMessage[],workspace:DevelopmentWorkspaceRecord,worktreeId:string,origin:Pick<ReplyEvidence,'turnId'|'sessionId'>) {
    const issue=issues.at(-1),{boardId,dispatch}=input;
    if(!options.replyTask||!issue||!mayContinue(item,input))return;
    if(!selfIssues(issues,messages))return;
    let operationId='self-retry-'+sha256HexSync(dispatch.id);
    const started=Date.now();
    try {
        if(!await retainedAutomaticWork(options,journal,input,workspace,worktreeId))return;
        const selected=await selectSelfContinuation(journal,dispatch.id,operationId,issue,issues.length,messages,origin.turnId);
        if(!selected)return;
        operationId=selected;
        const request={itemId:item.id,attemptId:dispatch.id,replyTo:issue.id,operationId,
            content:operationId.startsWith('self-progress-')
                ? 'Continue in this same workspace and Session. Read the latest progress and remaining self-handled issues. Preserve the original scope and checks, link a resolution to each issue actually fixed, and complete the normal handoff after verification. Report concrete external blockers if any.'
                : 'Continue the reported self-handled issue in this same workspace and Session. Preserve the original scope and checks. If repaired, publish a linked resolved report and complete the normal handoff. Otherwise report the concrete remaining blocker once.'};
        if(!await bindReply(journal,boardId,request,origin))return;
        await options.replyTask(boardId,request);
        createModuleLogger('kanban').info('Self-handled issue continuation queued',{operationId,boardId,stage:'task.recovery.self',result:'success',durationMs:Date.now()-started});
    }catch(error){
        const code=safeCode(error,'WORKSPACE_REPLY_FAILED');
        createModuleLogger('kanban').warn('Self-handled issue continuation unavailable',{operationId,boardId,stage:'task.recovery.self',result:'failure',
            code,durationMs:Date.now()-started});
    }
}

async function bindReply(journal:KanbanAutomationJournal,boardId:string,request:Parameters<NonNullable<Options['replyTask']>>[1],
    origin:Pick<ReplyEvidence,'turnId'|'sessionId'>) {
    const digest=replyDigest(boardId,request);
    const saved=await journal.update<ReplyEvidence>('task-auto-reply:'+request.operationId,previous=>previous??{...origin,digest});
    return saved.digest===digest&&saved.sessionId===origin.sessionId&&saved.turnId===origin.turnId;
}

async function firstContinuation(journal:KanbanAutomationJournal,dispatchId:string,id:string,issueId:string,turnId?:string,progressId?:string) {
    if(await journal.get('task-reply-delivered:'+id))return false;
    const selected=await journal.update<string>('task-auto-self-retry:'+dispatchId,old=>old??issueId);
    if(selected!==issueId)return false;
    if(turnId)await journal.update<{turnId:string;progressId?:string}>('task-auto-self-first-turn:'+dispatchId,old=>old??{turnId,progressId});
    return true;
}
async function selectSelfContinuation(journal:KanbanAutomationJournal,dispatchId:string,initialId:string,issue:WorkMessage,issueCount:number,messages:WorkMessage[],turnId?:string) {
    const progress=messages.filter(message=>message.type==='progress').at(-1);
    if(issueCount===1&&await firstContinuation(journal,dispatchId,initialId,issue.id,turnId,progress?.id))return initialId;
    if(!turnId||!progress||messages.indexOf(progress)<=messages.indexOf(issue))return;
    const first=await journal.get<{turnId:string;progressId?:string}>('task-auto-self-first-turn:'+dispatchId);
    if(first?.turnId===turnId||first?.progressId===progress.id)return;
    return progressContinuation(journal,dispatchId,progress.id,issue.id,turnId);
}
async function progressContinuation(journal:KanbanAutomationJournal,dispatchId:string,progressId:string,issueId:string,turnId:string) {
    const key='task-auto-self-progress:'+dispatchId;
    type Checkpoint = {progressId:string;issueId:string;turnId:string};
    const checkpoints=await journal.update<Checkpoint[]>(key,old=>{
        const rows=old??[];
        if(rows.length>=3||rows.some(row=>row.progressId===progressId||row.turnId===turnId))return rows;
        return [...rows,{progressId,issueId,turnId}];
    });
    const selected=checkpoints.at(-1);
    if(selected?.progressId!==progressId||selected.issueId!==issueId||selected.turnId!==turnId)return;
    const id='self-progress-'+sha256HexSync(JSON.stringify([dispatchId,progressId]));
    return await journal.get('task-reply-delivered:'+id)?undefined:id;
}

async function observeExchange(exchange:NonNullable<Options['exchange']>,journal:KanbanAutomationJournal,input:Input,
    record:DevelopmentWorkspaceRecord,finalPublished:boolean,publications:ChannelMessage[]):Promise<Input['observation']> {
    const {dispatch,observation}=input,started=Date.now();
    try{return await exchange({id:dispatch.id,record,service:input.service,observation,finalPublished});}
    catch(error){
        if((error as {code?:string}).code!=='CHANNEL_RESULT_CONFLICT'||!finalPublished||observation.outcome!=='succeeded'
            ||!await reportHandoffFailure(journal,dispatch.id,true))throw error;
        const proof=await registeredTaskResult(journal,dispatch.id);
        const results=publications.filter(row=>row.message.type==='result');
        if(proof?.boardId!==input.boardId||proof.itemId!==dispatch.itemId||results.length!==1||proof.resultId!==results[0].id)throw error;
        createModuleLogger('kanban').info('Retrying handoff of the completed result',{operation:'kanban.observe',operationId:dispatch.id,
            stage:'channel.result.handoff',result:'success',code:'CHANNEL_RESULT_CONFLICT',durationMs:Date.now()-started});
        return observation;
    }
}

async function linkResult(options: Options, journal: KanbanAutomationJournal, input: Input, projectId: string): Promise<void> {
    const sessionId = input.observation.executionSessionId;
    if (!sessionId) return;
    const catalog = await readContextCatalog(options.kernel, sessionId);
    const workspace = await journal.get<DevelopmentWorkspaceRecord>('development-workspace:' + input.dispatch.id);
    const binding = Object.values(catalog.value.bindings).find(binding => binding.connectionId === 'work-' + (workspace?.worktreeId ?? input.dispatch.id));
    if (!binding?.nativeRef?.sessionId) return;
    await linkReference(journal, input, {system: 'nestos-native-session', id: binding.nativeRef.sessionId,
        revision: JSON.stringify({projectId, connectionId: binding.connectionId, profileId: binding.nativeRef.profileId,
            turnId: binding.knownHeadRef, dispatchId: input.dispatch.id})});
}
async function linkReference(journal: KanbanAutomationJournal, input: Input, reference: import('@nestos/kanban/contracts').KanbanExternalReference): Promise<void> {
    const {item} = await input.service.item(input.boardId, input.dispatch.itemId);
    if (item.externalRefs?.some(ref => JSON.stringify(ref) === JSON.stringify(reference))) return;
    const key = 'workspace-reference:' + input.dispatch.id + ':' + reference.system + ':' + (reference.revision ?? '');
    await journalCommand(journal, input.service, input.boardId, key, {type: 'link-reference', itemId: item.id, reference});
}

async function deliver(options: Options, journal: KanbanAutomationJournal, input: Input, message: WorkMessage): Promise<void|{pending:true}> {
    await once(journal, input, message.id + ':log', {type: 'message', itemId: message.itemId, message: message.content, recipientSessionIds: []});
    if(message.type==='resolved') {
        await journalCommand(journal,input.service,input.boardId,'workspace-resolved:'+input.dispatch.id+':'+message.id,{type:'resolve-issue',itemId:message.itemId,attemptId:message.attemptId,issueId:message.replyTo!,resolvedBy:message.id});return;
    }
    if (!['clarification', 'error'].includes(message.type)) return;
    await reportIssue(journal,input,message);
    await once(journal, input, message.id + ':block', {type: 'block-item', itemId: message.itemId, token: input.dispatch.fence,
        reason: message.type === 'clarification' ? 'WORKSPACE_INPUT_REQUIRED' : 'WORKSPACE_ERROR_REPORTED'});
    const started=Date.now();
    try {
    await options.events.journal.transaction(async tx => {
        const key = 'work-message:' + message.attemptId + ':' + message.id;
        if (await tx.getState(key)) return;
        await tx.append(key, {type: 'kanban.workspace.' + message.type, operationId: message.attemptId,
            resourceId: 'kanban:' + JSON.stringify(['personal:user-store', input.boardId, message.itemId]), notification: message.type === 'error' ? 'error' : 'info'}, Date.now());
        await tx.setState(key, 'delivered');
    });
    }catch {
        createModuleLogger('kanban').warn('Workspace notification pending',{operation:'workspace.notify',stage:'global.notify',result:'failure',code:'WORKSPACE_NOTIFICATION_PENDING',operationId:message.id,attemptId:message.attemptId,durationMs:Date.now()-started});
        return {pending:true};
    }
}
async function once(journal: KanbanAutomationJournal, input: Input, suffix: string, command: KanbanCommand): Promise<void> {
    const key = 'workspace-command:' + input.dispatch.id + ':' + suffix;
    await journalCommand(journal, input.worker, input.boardId, key, command);
}

async function reconcileIssues(journal: KanbanAutomationJournal, input: Input, messages: WorkMessage[]): Promise<void> {
    for (const message of messages.filter(m => m.type === 'clarification' || m.type === 'error'))
        await reportIssue(journal,input,message);
    for (const message of messages.filter(m => m.type === 'resolved'))
        await journalCommand(journal,input.service,input.boardId,'workspace-resolved:'+input.dispatch.id+':'+message.id,
            {type:'resolve-issue',itemId:message.itemId,attemptId:message.attemptId,issueId:message.replyTo!,resolvedBy:message.id});
    const {item}=await input.service.item(input.boardId,input.dispatch.itemId);
    if (!unresolvedWorkIssues(messages).length && ['WORKSPACE_INPUT_REQUIRED','WORKSPACE_ERROR_REPORTED'].includes(item.blocked?.reason ?? '')
        && !await journal.get('delivery-blocked:'+input.dispatch.id))
        await journalCommand(journal,input.worker,input.boardId,'workspace-resolution-unblock:'+input.dispatch.id+':'+messages.filter(m=>m.type==='resolved').map(m=>m.id).join(':'),
            {type:'unblock-item',itemId:item.id,token:input.dispatch.fence});
}

async function reportIssue(journal:KanbanAutomationJournal,input:Input,message:WorkMessage):Promise<void> {
    await journalCommand(journal,input.service,input.boardId,'workspace-issue-detail:'+input.dispatch.id+':'+message.id+':'+sha256HexSync(message.content.trim().slice(0,2000)),
        {type:'report-issue',itemId:message.itemId,issue:{id:message.id,attemptId:message.attemptId,
            type:message.type as 'clarification'|'error',summary:message.content.trim().slice(0,2000),...(message.handler?{handler:message.handler}:{})}});
}
