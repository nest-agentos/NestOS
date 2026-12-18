import {freezeIntegrationPreview,integrationAnalysisInstruction} from './kanban-integration-analysis';
import {prepareIntegrationWorkspace,type IntegrationWorkspacePorts} from './kanban-integration-workspace';
import {managementPrompts} from '@nestos/kanban-development';
import {kanbanResolvedPromptLimit} from './kanban-configuration-files';
import {currentDeliveryRecord} from './kanban-delivery-options';
import {reviewCancellation} from './kanban-review-cancellation';
import {workProjectId} from '../kanban/task-projects';
import {planningConversationControl} from './kanban-planning-control';
import {cancellationKey,blocksOperation,type ReviewCancellation} from '@nestos/kanban/integration';
import {compatibleRuntimeDelivery} from './kanban-runtime-acceptance';
import {retainedExecutionContexts} from '../projects/harness-context-selection';
import {verifyFileDigest} from '../run/file-digest';
import {verifyReadOnlyDelivery} from '@nestos/git-delivery/policy';
import {describeManagedBuild,deploymentProjectDigest,managedServiceDeployment,serviceDeploymentView,verifyManagedBuildArtifact} from './managed-service-deployment';
import {operationReceipt} from '../run/operation-receipt';
import {maintenanceInstruction} from './kanban-maintenance';
import {indexResourceJob,journalCommand} from '@nestos/kanban/integration';
import {DirectorySubscriptions} from '../run/directory-subscriptions';
import {preloadCommitContexts} from './kanban-commit-query';
import {developmentChannelExchange} from './kanban-channel-exchange';
import type {createSessionSubmission as sessionSubmission} from '@nestos/llm-session';
import {t, sha256HexSync, randomUUID} from '@nestos/common';
import type {KanbanBoard, KanbanItem, KanbanService} from '@nestos/kanban/contracts';
import type {IndependentCallService} from '@nestos/llm-session';
import type {SubmissionRequest} from '@nestos/llm-session/contracts';
import type {Kernel} from '@nestos/durable-kernel';
import type {IFileSystem} from '@nestos/vfs-core';
import type {ReviewAdapter, ReviewSnapshot, ReviewJob} from '@nestos/kanban-development';
import {KanbanAutomationJournal} from '@nestos/kanban/integration';
import {requireValue} from '../kanban/validation';
import {readContextCatalog} from '../projects/harness-context-catalog';
import {snapshotGitSource} from '@nestos/git-delivery/snapshots';
import {kanbanGitIntegration,usesHostMergeProposal} from './kanban-git-integration';
import {verifyGitIntegration} from '@nestos/git-delivery/integration';
import type {GitIntegrationPreview} from '@nestos/git-delivery/integration-transaction';
import {readGitCommitIdentity} from '@nestos/git-delivery/identity';
import type {PreparedWorktree} from '@nestos/git-delivery/worktrees';
import {currentChannelBinding, openDevelopmentChannel, type DevelopmentWorkspaceRecord} from './kanban-development';
import {developmentWorkspace} from './kanban-development-workspace';
import type {ProjectRemoteMountService, RemoteFileSourceProvider} from '../projects/remote-mounts';
import type {ProjectService} from '@nestos/app-contracts/services';
import {developmentPolicy,requiresDevelopmentProject} from './kanban-development-policy';
import {publishPromptBundle} from '../run/prompt-bundle';
import {publishImmutableFile,freezePrompts} from '../run/prompt-bundle';
import {readChannelResult, channelMessages} from '../run/channel-results';
import {registerSessionLearnings} from '../kanban/session-learnings';
import {channelDigest} from '../run/channel-protocol';
import {workResourceExecution} from './kanban-work-resource-execution';

export interface DevelopmentReviewOptions {
    integrationWorkspace?:IntegrationWorkspacePorts;
    connections?:Parameters<typeof planningConversationControl>[0]['connections'];
    cancelSubmission?:ReturnType<typeof import('@nestos/llm-session').createSubmissionControl>;
    serviceControl?:import('@nestos/app-contracts/services').RuntimeServiceControl;
    submission?: ReturnType<typeof sessionSubmission>; wake?(): void;
    fs: IFileSystem; journal: KanbanAutomationJournal; service: KanbanService; calls: Pick<IndependentCallService, 'list'>;
    kernel: Pick<Kernel, 'sessionActivity' | 'inspectSession' | 'task'>; remote: ProjectRemoteMountService; provider: RemoteFileSourceProvider;
    projects: Pick<ProjectService, 'get' | 'openWorkspace'>; runningVersion?: string;
}
type Options=DevelopmentReviewOptions;
interface MaintenanceInput {extraPrompts?:import('../run/prompt-bundle').PromptFile[];deployment?:import('@nestos/app-contracts/services').RuntimeServiceDescriptor;id: string; board: KanbanBoard; item: KanbanItem; snapshot: ReviewSnapshot; action?: Exclude<import('@nestos/kanban-development').ReviewAction, 'accept'>; context?: unknown;retry?:import('@nestos/kanban-development').ReviewRetry}
interface ReviewResource {id: string; tree: PreparedWorktree; record: DevelopmentWorkspaceRecord; planningCall?:true;sourceRecord?:DevelopmentWorkspaceRecord}
export function developmentReviewAdapter(options: Options): ReviewAdapter {
    const watches = new DirectorySubscriptions();
    const watch = async (job: ReviewJob, terminal=false) => {
        const record = await options.journal.get<DevelopmentWorkspaceRecord>('development-workspace:' + job.id);
        requireValue(record?.communicationDirectory, 'OPERATION_WORKSPACE_UNAVAILABLE');
        if(terminal)await readChannelResult(options.remote,record.projectId,job.id,options.journal,{reportErrors:true});
        await watches.ensure(job.id, async () => {const client = await options.remote.projectHarness(record.projectId);
            requireValue(client.subscribeChannel, 'SESSION_CHANNEL_REQUIRED');
            const stop = client.subscribeChannel(job.id, () => options.wake?.());
            return async () => {stop?.(); await client.close();};});
        return record;
    };
    const managed=managedServiceDeployment(options.serviceControl,async item=>{const projectId=workProjectId(item);requireValue(projectId,'SINGLE_PROJECT_TASK_REQUIRED');return serviceDeploymentView(await options.projects.openWorkspace((await options.projects.get(projectId)).path),options.remote,projectId);},async job=>{requireValue((await snapshot(options,await options.service.read(job.boardId),(await options.service.item(job.boardId,job.itemId)).item)).version===job.snapshot.version,'OPERATION_SOURCE_CHANGED_REBUILD');});
    const cancel=options.cancelSubmission&&options.connections?reviewCancellation({journal:options.journal,submission:options.cancelSubmission,native:planningConversationControl({remote:options.remote,connections:options.connections},options.journal)}):undefined;
    return {managed,cancel,integrationTarget:snapshot=>integrationTarget(options.remote,snapshot),gitIntegration:kanbanGitIntegration(options),runtimeVersion:async(_board,item)=>(await managed?.describe?.(item))?.version??options.runningVersion,runningVersion: () => options.runningVersion, supports: (board, item) => !!item.externalRefs?.some(ref => ref.system === 'nestos-worktree')||requiresDevelopmentProject(board)&&!!item.externalRefs?.some(ref=>ref.system==='nestos-remote-project'),
        acceptanceVersion:async(board,item,expectedVersion)=>{
            const current=await resource(options,item,board.id),target=await managed?.describe?.(item),proof=await options.serviceControl?.provenance?.(expectedVersion,target?.id);
            if(!target||!proof||proof.serviceId!==target.id||proof.version!==target.version||proof.version!==options.runningVersion)return;
            return developmentWorkspace(options.remote,options.provider,current.record.projectId,process=>compatibleRuntimeDelivery(process,current.record,proof,expectedVersion));
        },
        snapshot: (board, item) => snapshot(options, board, item), close: () => watches.dispose(),
        prepareAnalysis: input => prepareAnalysis(options, input), prepareOperation: async input => prepareAnalysis(options,{...input,...(input.action==='build'?{deployment:await describeManagedBuild(managed,input.item,input.id)}:{})}),
        exchange: options.submission ? async (job, observation, beforeResume) => {
            const record = await watch(job,observation.outcome==='succeeded');
            return developmentChannelExchange({...options, submission: {...options.submission!,start:async request=>{requireValue(!blocksOperation(await options.journal.get<ReviewCancellation>(cancellationKey(job.id))),'OPERATION_CANCELLING');return options.submission!.start(request);}}}, {id: job.id, record, service: options.service,
                base: job.request!, observation, targetHead: job.snapshot.targetVersion,
                beforeResume: async () => {await beforeResume?.();requireValue(!blocksOperation(await options.journal.get<ReviewCancellation>(cancellationKey(job.id))),'OPERATION_CANCELLING');requireValue((await snapshot(options, await options.service.read(job.boardId), (await options.service.item(job.boardId, job.itemId)).item)).version === job.snapshot.version, 'MERGE_PLAN_SOURCE_CHANGED');},
                report: (stage, id, code) => journalCommand(options.journal, options.service, job.boardId, 'review-context-log:' + job.id + ':' + stage + ':' + id,
                    {type: 'message', itemId: job.itemId, message: t(('kanban.fileExchange.' + stage) as Parameters<typeof t>[0]) + (code ? ': ' + code : ''), recipientSessionIds: []})});
        } : undefined,
        readOperation: async job => {const value = await readOperation(options, job); if (value !== undefined) await watches.close(job.id); return value;},
        readAnalysis: async job => {const value = await readAnalysis(options, job); if (value !== undefined) await watches.close(job.id); return value;}};
}
function integrationTarget(remote:ProjectRemoteMountService,snapshot:ReviewSnapshot):string {
    const context=snapshot.context as {projectId?:string;targetBranch?:string};
    requireValue(context.projectId&&context.targetBranch,'OPERATION_SCOPE_MISMATCH');
    const root=remote.list(context.projectId).find(mount=>mount.at==='/');
    requireValue(root?.serverId&&root.serverProjectId,'REMOTE_WORKSPACE_REQUIRED');
    return 'review-integration-target:'+sha256HexSync(JSON.stringify([root.serverId,root.serverProjectId,context.targetBranch]));
}
async function resource(options: Options, item: KanbanItem, boardId: string): Promise<ReviewResource> {
    const refs = item.externalRefs?.filter(row => row.system === 'nestos-worktree') ?? [];
    const dispatch = Object.values((await options.service.workflow(boardId)).dispatches).filter(row => row.itemId === item.id).sort((a, b) => b.attempt - a.attempt)[0];
    const primary = dispatch ? await options.journal.get<PreparedWorktree>('worktree:' + dispatch.id) : undefined;
    const ref = primary ? {system:'nestos-worktree',id:primary.id} : refs.length === 1 ? refs[0] : undefined;
    requireValue(ref, 'OPERATION_WORKSPACE_REQUIRED');
    const [tree, record, cleanup] = await Promise.all([options.journal.get<PreparedWorktree>('worktree:' + ref.id),
        options.journal.get<DevelopmentWorkspaceRecord>('development-workspace:' + (primary ? dispatch!.id : ref.id)), options.journal.get('worktree-cleanup:' + ref.id)]);
    requireValue(tree && record && !cleanup && tree.directory === record.directory, 'OPERATION_WORKSPACE_UNAVAILABLE');
    requireValue(item.externalRefs?.some(row => row.system === 'nestos-remote-project' && row.id === record.projectId), 'WORKTREE_PROJECT_CHANGED');
    return {id: ref.id, tree, record:await currentDeliveryRecord(options.service,record)};
}
async function snapshot(options: Options, board: KanbanBoard, item: KanbanItem): Promise<ReviewSnapshot> {
    const current = await resource(options, item, board.id), {record, tree} = current;
    requireValue((record.context as {board?: {id?: string}; task?: {id?: string}})?.board?.id === board.id
        && (record.context as {task?: {id?: string}})?.task?.id === item.id, 'OPERATION_WORKSPACE_SCOPE_MISMATCH');
    return developmentWorkspace(options.remote, options.provider, record.projectId, async process => {
        const {input:_input,...commitContext}=record.commitContext??{};
        const value=await snapshotGitSource(process,{projectId:record.projectId,tree,repositories:record.repositories,availableRepositories:record.availableRepositories,
            commit:record.policy.commit,...(record.commitContext?{commitContext}:{})});
        verifyReadOnlyDelivery(record,value.context.repositories,options.runningVersion);return value;
    });
}
async function prepareAnalysis(options: Options, input: MaintenanceInput): Promise<SubmissionRequest> {
    const current=await resource(options,input.item,input.board.id);
    return options.integrationWorkspace&&(!input.action||['analyze','merge'].includes(input.action))
        ?prepareIndependentIntegration(options,input,current):prepareReviewInResource(options,input,current);

}
async function prepareIndependentIntegration(options:Options,input:MaintenanceInput,source:ReviewResource):Promise<SubmissionRequest> {
    const original=(await options.calls.list({sessionId:source.id})).find(call=>call.input.request.expectedTarget);
    const target=original?.input.request.expectedTarget;
    requireValue(target&&original.callerState?.settled&&original.executionTree?.settled,'OPERATION_ORIGINAL_SESSION_UNAVAILABLE');
    const work=await prepareIntegrationWorkspace(options.integrationWorkspace!,options.journal,
        {board:input.board,item:input.item,sourceId:source.id,record:source.record,target});
    const catalog=await readContextCatalog(options.kernel,work.id),candidates=Object.values(catalog.value.bindings);
    const bindings=retainedExecutionContexts(candidates);
    requireValue(bindings.length<=1&&(!candidates.length||bindings.length===1)&&bindings.every(binding=>binding.connectionId==='work-'+work.id&&binding.validity==='valid'),
        'OPERATION_ORIGINAL_CONTEXT_UNAVAILABLE');
    const binding=bindings[0];
    if(binding)await requireIdleReviewSession(options,work.id);
    requireValue(!binding?.activeOperation&&(!binding||binding.nativeRef?.sessionId),'OPERATION_ORIGINAL_SESSION_BUSY');
    const phase=input.action??'analyze',name='management-integration-pre.md',content=managementPrompts[name];
    const directory=work.record.directory+'/_nestos/kanban/review/'+input.id;
    const frozen=await freezeAnalysis(options,{...work,sourceRecord:source.record},{...input,extraPrompts:[{name,content,sha256:sha256HexSync(content),source:'nestos-management-policy'}]},
        work.id,directory,binding?.nativeRef?.sessionId);
    await indexResourceJob(options.journal,work.id,'review',input.id);
    const text=phase==='analyze'&&frozen?integrationAnalysisInstruction:maintenanceInstruction(phase,[name]);
    return {expectedSessionId:work.id,expectedBranch:'main',expectedTarget:work.target,
        target:{kind:work.target.kind,id:work.target.id,version:work.target.version},source:{kind:'composer',text,attachments:[],values:{}},
        submission:{id:input.id,source:{kind:'conversation',ownerId:work.id,id:input.id}},overrides:{branchMode:'continue',
            harnessConversation:binding?{mode:'resume',bindingId:binding.id,expectedBindingRevision:binding.revision,expectedGeneration:binding.generation}:{mode:'new'}}};
}
export async function prepareReviewInResource(options:Options,input:MaintenanceInput,current:ReviewResource):Promise<SubmissionRequest> {
    const calls = await options.calls.list({sessionId: current.id});
    const reasons = await workResourceExecution(options,current.id,current.record.projectId,{purpose:'resume',operationId:input.id});
    requireValue(!reasons.length, reasons[0]==='WORKTREE_IN_USE'?'OPERATION_ORIGINAL_SESSION_BUSY':reasons[0]);
    const original = calls.find(row => row.receipt.executionSessionId && row.input.request.expectedTarget
        && (!current.planningCall||row.input.request.submission?.id===current.id));
    requireValue(original?.receipt.executionSessionId && calls.every(row => row.callerState?.settled && row.executionTree?.settled), 'OPERATION_ORIGINAL_SESSION_UNAVAILABLE');
    const sessionId = original.receipt.executionSessionId;
    await requireIdleReviewSession(options,sessionId);
    const branch = original.input.request.expectedBranch!, catalog = await readContextCatalog(options.kernel, sessionId);
    const bindings = retainedExecutionContexts(Object.values(catalog.value.bindings).filter(row => row.branchId === branch && row.connectionId === 'work-' + current.id));
    requireValue(bindings.length === 1 && bindings[0].validity === 'valid' && !bindings[0].activeOperation, 'OPERATION_ORIGINAL_CONTEXT_UNAVAILABLE');
    const binding = bindings[0], target = original.input.request.expectedTarget!, directory = current.record.directory + '/_nestos/kanban/review/' + input.id;
    requireValue(binding.nativeRef?.sessionId,'OPERATION_ORIGINAL_CONTEXT_UNAVAILABLE');
    const frozen=await freezeAnalysis(options,current,input,sessionId,directory,binding.nativeRef.sessionId);
    return {expectedSessionId: sessionId, expectedBranch: branch, expectedTarget: target, target: {kind: target.kind, id: target.id, version: target.version},
        source: {kind: 'composer', text: frozen?integrationAnalysisInstruction:maintenanceInstruction(input.action??'analyze',input.extraPrompts?.some(file=>file.name==='management-integration-pre.md')?['management-integration-pre.md']:[]), attachments: [], values: {}},
        submission: {id: input.id, source: {kind: 'conversation', ownerId: sessionId, id: input.id}},
        overrides: {...original.input.request.overrides, baseRoundId: undefined, newBranchName: undefined, branchMode: 'continue',
            harnessConversation: {mode: 'resume', bindingId: binding.id, expectedBindingRevision: binding.revision, expectedGeneration: binding.generation}}};
}
async function requireIdleReviewSession(options:Options,sessionId:string):Promise<void> {
    const {counts}=await options.kernel.sessionActivity(sessionId);
    requireValue(!Object.entries(counts).some(([key,count])=>['running','queued','created','waiting','blocked','paused'].includes(key)&&count>0),'OPERATION_ORIGINAL_SESSION_BUSY');
}
async function freezeProjectBuild(journal: KanbanAutomationJournal, input: MaintenanceInput, existing?: DevelopmentWorkspaceRecord) {
    if (input.action !== 'build' || input.deployment?.build) return {};
    if (existing) {
        const saved = (existing.context as {operation?: {projectTask?: unknown}}).operation?.projectTask;
        return saved ? {projectTask: saved} : {};
    }
    const expectedRevision = input.snapshot.targetVersion;
    const projectTask = await journal.update('project-build:' + input.id, old => old ?? {
        taskId: 'build', operationId: randomUUID(), expectedRevision,
    });
    requireValue((projectTask as {expectedRevision: string}).expectedRevision === expectedRevision, 'OPERATION_SOURCE_CHANGED_REBUILD');
    return {projectTask};
}

async function freezeAnalysis(options: Options, current: ReviewResource,
    input: MaintenanceInput, sessionId: string, directory: string,nativeSessionId?:string): Promise<boolean> {
    const existing=await options.journal.get<DevelopmentWorkspaceRecord>('development-workspace:'+input.id);
    const gitIdentity=existing?existing.gitIdentity:current.record.gitIdentity??(input.action==='merge'
        ?await developmentWorkspace(options.remote,options.provider,current.record.projectId,readGitCommitIdentity):undefined);
    const phase=input.action??'analyze';
    const gitPreview=existing?(existing.context as {operation?:{gitPreview?:GitIntegrationPreview}}).operation?.gitPreview
        :phase==='analyze'?await freezeIntegrationPreview(options,input.id,current.record.projectId,input.snapshot):undefined;
    const folder = await options.projects.get(current.record.projectId), view = await options.projects.openWorkspace(folder.path);
    try {
        const policy=await freezeReviewPolicy(options,current.record,input,view.fs);
        const preload = await options.journal.get('merge-context-preload:' + input.id) ?? (phase==='analyze'&&gitPreview?.state!=='clean' ? await developmentWorkspace(options.remote, options.provider, current.record.projectId, process =>
            preloadCommitContexts({...options, record: current.sourceRecord??current.record, process, targetHead: input.snapshot.targetVersion})) : {contexts: [], unresolved: []});
        const context = await options.journal.update('merge-context-preload:' + input.id, old => old ?? preload);
        const task = await freezeProjectBuild(options.journal, input, existing);
        const contextText = JSON.stringify(context);
        await publishImmutableFile(view.fs, directory, 'commit-contexts.json', contextText);
        const approvalText = input.context === undefined ? undefined : JSON.stringify(input.context);
        const retry=input.retry?{...input.retry,task:{title:input.item.title,responsibility:input.item.responsibility,acceptance:input.item.acceptance}}:undefined;
        if (approvalText) await publishImmutableFile(view.fs, directory, 'operation-input.json', approvalText);
        await publishPromptBundle(view.fs, directory, policy.prompts, {operationId: input.id, phase,...task,...(input.deployment?{deployment:input.deployment}:{}),receiptPath:'_nestos/kanban/review/'+input.id+'/result.json',approval: approvalText ? {path: 'operation-input.json', sha256: sha256HexSync(approvalText)} : null, boardId: input.board.id,
            itemId: input.item.id, sessionId, input: current.record.context, commitContexts: {path: 'commit-contexts.json', sha256: sha256HexSync(contextText)}, sourceVersion: input.snapshot.sourceVersion, targetVersion: input.snapshot.targetVersion, resources: input.snapshot.context,...(retry?{retry}:{})});
        await options.journal.update('worktree:' + input.id, old => old ?? current.tree);
        const record = await options.journal.update<DevelopmentWorkspaceRecord>('development-workspace:' + input.id, old => old ?? {...current.record,gitIdentity, channelId: input.id, worktreeId: current.id, communicationDirectory: directory, policy,
            context: {...current.record.context as object, operation: {operationId: input.id, phase,...task,...(gitPreview?{gitPreview}:{}),...(input.deployment?{deployment:input.deployment}:{}),receiptPath:'_nestos/kanban/review/'+input.id+'/result.json',approval: input.context ?? null,
                sourceVersion: input.snapshot.sourceVersion, targetVersion: input.snapshot.targetVersion, commitContexts: context, resources: input.snapshot.context,...(retry?{retry}:{})}}});
        await openDevelopmentChannel(options.remote, input.id, record, {runId: input.id, itemId: input.item.id, attemptId: input.id}, input.item,
            await currentChannelBinding(options.remote,record,nativeSessionId));
        return 'gitPreview' in (record.context as {operation:object}).operation;
    } finally {await view.dispose();}
}
async function freezeReviewPolicy(options:Options,record:DevelopmentWorkspaceRecord,input:MaintenanceInput,fs:IFileSystem) {
    const {profile,commit,modules}=record.policy;
    const base=await developmentPolicy(options.journal,options.fs,fs,input.id,{profile,commit,modules:modules.join(',')});
    const overlay=input.extraPrompts?.filter(file=>!base.prompts.files.some(saved=>saved.name===file.name))??[];
    if(!overlay.length)return base;
    const prompts=await freezePrompts(options.journal,'review-prompts:'+input.id,async()=>base.prompts.files,overlay,kanbanResolvedPromptLimit);
    return {...base,prompts};
}
async function readAnalysis(options: Options, job: ReviewJob): Promise<unknown | undefined> {
    const board = await options.service.read(job.boardId), item = (await options.service.item(job.boardId, job.itemId)).item;
    requireValue((await snapshot(options, board, item)).version === job.snapshot.version, 'MERGE_PLAN_SOURCE_CHANGED');
    const current = await resource(options, item, board.id);
    return readReviewResult(options, current.record.projectId, job);
}

async function readReviewResult(options: Options, projectId: string, job: ReviewJob): Promise<unknown | undefined> {
    const payload = await readChannelResult(options.remote, projectId, job.id, options.journal,{reportErrors:true});
    if ((payload as {learnings?: unknown} | undefined)?.learnings !== undefined) {
        const publications = await channelMessages(options.remote, projectId, job.id);
        const results = publications.filter(row => row.message.type === 'result'), result = results[0];
        requireValue(results.length === 1 && channelDigest(result.message.payload) === channelDigest(payload), 'CHANNEL_RESULT_CHANGED');
        await registerSessionLearnings({boardId: job.boardId, sessionId: job.sessionId ?? job.request?.expectedSessionId,
            messageId: result.id, payload, publications, service: options.service, journal: options.journal});
    }
    return payload;
}

async function readOperation(options: Options, job: ReviewJob): Promise<unknown | undefined> {
    if (job.action === 'analyze') return readAnalysis(options, job);
    const board = await options.service.read(job.boardId), item = (await options.service.item(job.boardId, job.itemId)).item;
    const current = await resource(options, item, board.id), folder = await options.projects.get(current.record.projectId), view = await options.projects.openWorkspace(folder.path);
    let result: unknown;
    try {const review=await options.journal.get<DevelopmentWorkspaceRecord>('development-workspace:'+job.id);
        result=await operationReceipt(view.fs,review?.communicationDirectory??current.record.directory+'/_nestos/kanban/review/'+job.id,await readReviewResult(options,current.record.projectId,job),options.journal,job.id);
        if (job.action === 'build' && result && (result as {status?: string}).status === 'succeeded') {
            const frozen=await options.journal.get<DevelopmentWorkspaceRecord>('development-workspace:'+job.id);
            const deployment=(frozen?.context as {operation?:{deployment?:import('@nestos/app-contracts/services').RuntimeServiceDescriptor}})?.operation?.deployment;
            if(!await verifyManagedBuildArtifact(options.serviceControl,deployment,result,job.snapshot.targetVersion))await verifyBuildEvidence(view.fs,current.record.directory,result);
            const {deployment:_reportedDeployment,...verified}=result as {deployment?:unknown};
            result=deployment?{...verified,deployment:{serviceId:deployment.id,...(deployment.project?{projectDigest:deploymentProjectDigest(deployment.project)}:{})}}:verified;
        }}
    finally {await view.dispose();}
    if (result === undefined || ['blocked', 'failed'].includes((result as {status: string})?.status)) return result;
    const actual = await snapshot(options, board, item);
    requireValue(actual.sourceVersion === job.snapshot.sourceVersion, 'OPERATION_RESULT_SOURCE_CHANGED');
    if(await usesHostMergeProposal(options.journal,job)){
        requireValue(actual.targetVersion===job.snapshot.targetVersion,'MERGE_PLAN_SOURCE_CHANGED');
        return result;
    }
    if (job.action !== 'merge') requireValue(actual.version === job.snapshot.version, 'OPERATION_RESULT_SCOPE_MISMATCH');
    else {
        await developmentWorkspace(options.remote,options.provider,current.record.projectId,process=>verifyGitIntegration(process,{
            operationId:job.id,incompleteCode:'OPERATION_RESULT_MERGE_UNCONFIRMED',previousTarget:job.snapshot.targetVersion,actualTarget:actual.targetVersion,reportedTarget:(result as {targetHead?:string}).targetHead,
            sources:[actual.context as import('@nestos/git-delivery/contracts').GitSource],approval:job.operationContext as import('@nestos/git-delivery/contracts').GitApproval}));
    }
    return result;
}

async function verifyBuildEvidence(fs: IFileSystem, directory: string, value: unknown): Promise<void> {
    const evidence = (value as {evidence?: {path?: string; sha256?: string}})?.evidence;
    requireValue(typeof evidence?.path === 'string' && evidence.path.length <= 512 && evidence.path.split('/').every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== '.' && part !== '..')
        && (!evidence.path.startsWith('_nestos/kanban/')||evidence.path.startsWith('_nestos/kanban/artifacts/')) && typeof evidence.sha256 === 'string' && /^[a-f0-9]{64}$/.test(evidence.sha256), 'OPERATION_RESULT_ARTIFACT_UNVERIFIED');
    await verifyFileDigest(fs, directory + '/' + evidence.path, evidence.sha256, 8 * 1024 * 1024, (value as {operationId?: string}).operationId);
}

export {snapshot as developmentReviewSnapshot,prepareAnalysis as prepareDevelopmentReviewOperation,verifyBuildEvidence};
