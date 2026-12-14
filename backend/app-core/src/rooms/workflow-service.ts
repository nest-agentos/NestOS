import {readBenchmark} from '../presets/swarm-benchmark';
import {readIcDemo} from '../presets/ic-due-diligence';
import {bindDemoDiscussionGroups} from '../presets/swarm-demo-groups';
import {discussionGroups} from './discussion-groups';
import {WorkflowSessionMaterials} from './workflow-session';
import {createModuleLogger,sha256HexSync} from '@nestos/common';
import type {LocalApplicationServices, RoomChainScope, RoomWorkflowOperatorPort} from '@nestos/app-contracts/services';
import {chainProject, chainUUID, RoomChainStore} from './chain-store';
import {previewWorkflowPlan,previewWorkflowRevision} from './workflow-plan';
import {fail} from './rules';
import {queryBlackboard} from '@nestos/llm-swarm';
import type {WorkflowExecution} from './workflow-execution';
import type {WorkflowRepositoryFactory} from './workflow-repository';
import {roomErrorCode} from './turn-result';
import {RoomStore,type RoomDocument} from './store';
import {previewAppend} from './workflow-discussion';
import {changeRoomRecord} from './state';
import {listTargets} from './targets';
import type {SubPlanSpec} from '@nestos/app-contracts/services';

type Services = Pick<LocalApplicationServices,'projects'|'agentService'|'vfs'>;
type OperatorPort = RoomWorkflowOperatorPort;
const log = createModuleLogger('room-workflow');

type WorkflowCommand=Parameters<OperatorPort['change']>[0];
type PreviewRequest=Parameters<OperatorPort['preview']>[0];

export class WorkflowOperator implements OperatorPort {
    constructor(private readonly services: Services, private readonly repository: WorkflowRepositoryFactory,
        private readonly execution: WorkflowExecution, private readonly authorize: (project:string)=>Promise<void>,
        private readonly actor: string,private readonly authorizeRead:(id:string)=>Promise<void>,private readonly sessions:WorkflowSessionMaterials,
        private readonly external?:import('./workflow-external').WorkflowExternalPort,private readonly changed?:(request:RoomChainScope)=>void) {}

    private async scope(request: RoomChainScope, write=false) {
        if (typeof request.projectId!=='string' || !chainProject.test(request.projectId)
            || typeof request.operationId!=='string' || !chainUUID.test(request.operationId)) return fail('ROOM_CHAIN_INVALID');
        if (write) await this.authorize(request.projectId);
        else await this.authorizeRead(request.projectId);
    }

    async preview(request: PreviewRequest) {
        return this.review(request,'plan',async()=>(await this.resolveInput(request)).preview);
    }
    private async roomStore() {return new RoomStore(await this.services.vfs.openFileSystem('/'),this.repository);}
    async previewAppend(request:Parameters<OperatorPort['previewAppend']>[0]) {
        return this.review(request,'append-stage',async()=>previewAppend(this.services,await this.roomStore(),
            await this.repository(request.projectId),request));
    }

    async inspectSession(request:Parameters<OperatorPort['inspectSession']>[0]) {
        await this.scope(request);
        const binding=await this.sessions.binding(request.projectId,request);
        const [cards,page]=await Promise.all([this.repository(request.projectId).then(db=>db.sessionCards(binding)),
            request.materials?this.sessions.catalog(request,request.after):{options:[]}]);
        if (request.materials && (await this.sessions.binding(request.projectId,request)).epoch!==binding.epoch) return fail('WORKFLOW_SESSION_HISTORY_CHANGED');
        return {cards,...page};
    }
    private async resolveInput(request:PreviewRequest) {
        if (request.benchmark && (request.projectId!=='root' || request.plan || request.playbook)) return fail('INVALID_BENCHMARK_SCOPE');
        const demo=request.benchmark?await this.resolveDemo(request.benchmark,request.operationId):undefined;
        const db=request.plan?.nodes?.some(n=>n?.executor?.nodeKind==='sub_chain')?await this.repository(request.projectId):undefined;
        const input=demo?[demo.instructions,request.initialInput].filter(Boolean).join('\n'):request.initialInput;
        const spec=demo?{...request,benchmark:undefined,plan:demo.plan,playbook:undefined,initialInput:input}:request;
        const [plan,source]=await Promise.all([previewWorkflowPlan(this.services,spec,db,this.external,this.repository),request.sessionSource &&
            this.sessions.resolve(request.projectId,request.sessionSource)]);
        const materials=[...(source?.materials ?? []),...(demo?.materials ?? [])];
        const preview=source || demo?{...plan,confirmDigest:sha256HexSync(JSON.stringify([plan.confirmDigest,source?.binding,
            materials.map(item=>[item.key,item.sha])]))}:plan;
        return {preview,source,materials,input};
    }
    private async resolveDemo(benchmark: NonNullable<PreviewRequest['benchmark']>, operationId: string) {
        const load = benchmark.scenario === 'ic-due-diligence' ? readIcDemo : readBenchmark;
        const demo = load(benchmark);
        const groups = await discussionGroups(this.services.vfs, {kind: 'catalog', operationId});
        return {...demo, plan: bindDemoDiscussionGroups(demo.plan, benchmark, groups.kind === 'catalog' ? groups.entries : [])};
    }
    async previewRevision(request:Parameters<OperatorPort['previewRevision']>[0]) {
        return this.review(request,'checkpoint',async()=>{
            const db=await this.repository(request.projectId);
            return previewWorkflowRevision(this.services,db,request);
        });
    }

    private async review<T>(request:RoomChainScope,stage:string,resolvePlan:()=>Promise<T>) {
        const started=performance.now(),operationId=chainUUID.test(request.operationId)?request.operationId:undefined;
        try {
            await this.scope(request,true);
            const result=await resolvePlan();
            log.info('workflow.preview',{operationId,stage,result:'ready',durationMs:Math.round(performance.now()-started)});
            return result;
        } catch (error) {
            log.warn('workflow.preview',{operationId,stage,result:'failed',code:roomErrorCode(error),durationMs:Math.round(performance.now()-started)});
            throw error;
        }
    }

    async readSnapshot(request:Parameters<OperatorPort['readSnapshot']>[0]) {
        await this.scope(request);
        return (await this.repository(request.projectId)).readSnapshot(request.runId,request.branchId,request.snapshotId);
    }

    async readSource(request:Parameters<OperatorPort['readSource']>[0]) {
        await this.scope(request);
        return (await this.repository(request.projectId)).readSource(request.runId,request.branchId,request.snapshotId,
            request.blobSha,request.startLine,request.endLine);
    }

    async listRuns(request:Parameters<OperatorPort['listRuns']>[0]) {
        await this.scope(request);
        const current=this.repository.exists && !await this.repository.exists(request.projectId)?Promise.resolve({runs:[]}):
            this.repository(request.projectId).then(db=>db.listRuns(request.after,request.rootsOnly,request.status,request.archived));
        if (!request.includeLegacy || request.after) return current;
        const legacy=this.services.vfs.openFileSystem('/').then(fs=>new RoomChainStore(fs,request.projectId).list());
        const [page,history]=await Promise.all([current,legacy.then(legacyRuns=>({legacyRuns}),
            error=>({legacyErrorCode:roomErrorCode(error)}))]);
        return {...page,...history};
    }

    async change(command: WorkflowCommand) {
        const started=performance.now();
        try {
            await this.scope(command,true);
            const {projectId,runId,operationId}=command,branchId=command.kind==='fork' || command.kind==='forkDiscussion'?command.newBranchId:command.branchId;
            const db=await this.repository(projectId);
            const receipt=await this.apply(db,command);
            await this.wake(db,command,branchId);
            log.info('workflow.command',{operationId,stage:command.kind,result:'accepted',durationMs:Math.round(performance.now()-started)});
            const edit=receipt as {snapshotId:string;disputedEntryIds:string[]};
            if (command.kind==='editBlackboardAndApprove' || command.kind==='injectHumanSteerAndResume')
                return {operationId,runId,branchId,snapshotId:edit.snapshotId,disputedEntryIds:edit.disputedEntryIds};
            if (command.kind==='appendStage') return {operationId,runId,branchId,snapshotId:edit.snapshotId};
            return {operationId,runId,branchId};
        } catch (error) {
            log.warn('workflow.command',{operationId:chainUUID.test(command.operationId)?command.operationId:undefined,stage:'command',code:roomErrorCode(error),
                result:'failed',durationMs:Math.round(performance.now()-started)});
            throw error;
        }
    }

    private async wake(db: Awaited<ReturnType<WorkflowRepositoryFactory>>, command: WorkflowCommand, branchId:string) {
        const {projectId,runId,operationId}=command, started=performance.now();
        const notify=['archive','unarchive','forkDiscussion'].includes(command.kind);
        let interactive=false;
        try {
            const discussion=command.kind==='start'?db.roomDocument(runId)?.room:undefined;
            interactive=discussion?.lifecycleMode==='interactive';
            if (interactive) {
                if (discussion?.active?.id===operationId) await this.execution.armDiscussion(projectId,runId,operationId);
            } else if (!notify) await this.execution.arm({projectId,runId,branchId},operationId);
            db.wakes?.acknowledge(operationId);
        } catch (error) {
            log.warn('workflow.command',{operationId,stage:'wake',result:'unknown',code:roomErrorCode(error),
                durationMs:Math.round(performance.now()-started)});
            fail(command.kind==='start'?'WORKFLOW_START_RECONCILE_REQUIRED':'WORKFLOW_COMMAND_RECONCILE_REQUIRED');
        }
        if (notify || interactive || command.kind==='appendStage') {
            try {this.changed?.(command);}
            catch (error) {
                log.warn('workflow.command',{operationId,stage:'notify',result:'failure',code:roomErrorCode(error),
                    durationMs:Math.round(performance.now()-started)});
            }
        }
    }

    private async apply(db: Awaited<ReturnType<WorkflowRepositoryFactory>>, command: WorkflowCommand) {
        const {runId,branchId,operationId}=command;
        if (command.kind==='start') return this.start(db,command);
        await this.authorize(command.projectId);
        if (command.kind==='appendStage') return this.append(db,command);
        if (command.kind==='archive' || command.kind==='unarchive') {
            if (!db.archiveWorkflow) return fail('ROOM_CHAIN_UNSUPPORTED');
            return db.archiveWorkflow(operationId,runId,branchId,command.kind==='archive');
        }
        if (command.kind==='forkDiscussion') {
            if (![command.roomId,command.newRoomId,command.newBranchId].every(id=>chainUUID.test(id))) return fail('ROOM_CHAIN_INVALID');
            return db.forkDiscussion(command,this.actor);
        }
        this.checkWorkflowAction(db,command);
        if (command.kind==='fork') return db.forkWorkflow(operationId,runId,branchId,command.snapshotId,command.newBranchId,this.actor);
        db.expire(runId,branchId);
        if (command.kind==='pauseRunningNode' || command.kind==='resumeAuth')
            return db.protect(operationId,runId,branchId,command.invocationId,command.kind);
        if (command.kind==='injectHumanSteerAndResume') return db.steer(operationId,runId,branchId,command.invocationId,this.actor,command.edits);
        if (command.kind==='cancel') return db.cancelWorkflow(operationId,runId,branchId,command.invocationId);
        if (command.kind==='retry') return db.retryWorkflow(operationId,runId,branchId,command.invocationId,command.tokenBudgetLimit);
        if (command.kind==='approveSubplan') {
            if (db.acceptedSubplan(command)) return;
            const row=db.readWorkflow(runId,branchId).invocations.find(i=>i.invocationId===command.invocationId);
            if (!row?.proposedPlan) return fail('CHECKPOINT_CHANGED');
            const result=await confirmed(previewWorkflowPlan(this.services,{...command,plan:row.proposedPlan,evidenceEntryIds:[]},db,this.external));
            if (result.confirmDigest!==command.confirmDigest) return fail('CONFIRM_DIGEST_DRIFT');
            await this.authorize(command.projectId);
            return db.approveSubplan(command,result.resolvedPlan,this.actor);
        }
        if (command.kind==='approve' && command.planRevision) {
            if (db.acceptedRevision(command)) return;
            const revised=await confirmed(previewWorkflowRevision(this.services,db,{...command,revision:command.planRevision}));
            if (revised.confirmDigest!==command.confirmDigest) fail('CONFIRM_DIGEST_DRIFT');
            await this.authorize(command.projectId);
            return db.approveRevision(command,revised.resolvedPlan,this.actor);
        }
        if (command.kind==='approve')
            return db.approveWorkflow(operationId,runId,branchId,command.invocationId,command.snapshotId,command.confirmDigest);
        if (command.kind==='editBlackboardAndApprove') {
            const view=db.readWorkflow(runId,branchId);
            if (command.confirmDigest!==view.confirmDigest || !view.invocations.some(row=>row.invocationId===command.invocationId && !row.proposedPlan))
                return fail('CHECKPOINT_CHANGED');
            return db.applyHumanOverride(operationId,command.invocationId,command.snapshotId,this.actor,command.edits);
        }
        return fail('UNSUPPORTED_WORKFLOW_COMMAND');
    }
    private checkWorkflowAction(db:Awaited<ReturnType<WorkflowRepositoryFactory>>,command:WorkflowCommand) {
        if (!['pauseRunningNode','resumeAuth','injectHumanSteerAndResume','retry','cancel'].includes(command.kind)) return;
        const view=db.readWorkflow(command.runId,command.branchId);
        const invocation='invocationId' in command?command.invocationId:undefined;
        const live=view.invocations.find(row=>(!invocation || row.invocationId===invocation) && row.roomId && !row.publishedSnapshotId &&
            view.plan.nodes.some(node=>node.nodeId===row.nodeId && node.lifecycleMode==='interactive'));
        if (live) return fail('ROOM_USE_DISCUSSION_CONTROLS');
    }
    private async append(db:Awaited<ReturnType<WorkflowRepositoryFactory>>,command:Extract<WorkflowCommand,{kind:'appendStage'}>) {
        if (!chainUUID.test(command.roomId)) return fail('ROOM_CHAIN_INVALID');
        const accepted=db.acceptedAppend(command);
        if (accepted) return accepted;
        const store=await this.roomStore();
        const preview=await confirmed(previewAppend(this.services,store,db,command));
        if (preview.confirmDigest!==command.confirmDigest) return fail('CONFIRM_DIGEST_DRIFT');
        await this.authorize(command.projectId);
        await store.adoptDiscussion({...command,roomId:command.roomId},command.revision);
        return db.appendStage(command,preview.resolvedPlan,this.actor);
    }

    private async start(db: Awaited<ReturnType<WorkflowRepositoryFactory>>,command:Extract<WorkflowCommand,{kind:'start'}>) {
        const {operationId,runId,branchId}=command;
        if (db.acceptedStart(operationId,command)) return;
        const {preview:frozen,source,materials,input}=await confirmed(this.resolveInput(command));
        if (command.confirmDigest!==frozen.confirmDigest) fail('CONFIRM_DIGEST_DRIFT');
        const seed=input && {sha:await db.blobs.write(new TextEncoder().encode(input)),body:input.slice(0,2048),actor:this.actor};
        const seeds=await Promise.all(materials.map(async item=>({
            sha:await db.blobs.write(item.bytes),title:item.title,body:item.body,sourceKey:item.key,actor:this.actor})));
        await this.authorize(command.projectId);
        if (source && (await this.sessions.binding(command.projectId,source.binding)).epoch!==source.binding.epoch) return fail('CONFIRM_DIGEST_DRIFT');
        const discussion=await this.prepareDiscussion(command,frozen.resolvedPlan,input);
        return db.startWorkflow(operationId,runId,branchId,frozen.resolvedPlan,frozen.confirmDigest,command.evidenceEntryIds,command,
            seed?[seed,...seeds]:seeds,source?.binding,discussion);
    }

    private async prepareDiscussion(command:Extract<WorkflowCommand,{kind:'start'}>,plan:SubPlanSpec,input?:string):Promise<RoomDocument|undefined> {
        const node=plan.nodes[0];
        if (node?.lifecycleMode!=='interactive' || node.executor.nodeKind!=='swarm_room') return;
        const {projectId,runId:roomId,branchId,operationId}=command;
        const scope={projectId,roomId,operationId};
        const settings={...node.executor.settings,tokenBudget:plan.policy.rootTokenBudget};
        const ready={...changeRoomRecord({...scope,kind:'save',settings,revision:0}),chainId:roomId,
            lifecycleMode:'interactive' as const,workflowBranchId:branchId,revision:1};
        const room=input ? changeRoomRecord({...scope,kind:'send',text:input},{...ready,receipts:[]},await listTargets(this.services,projectId)) : ready;
        return {room,branches:{}};
    }

    async readAudit(request:Parameters<OperatorPort['readAudit']>[0]) {
        await this.scope(request,true);
        const db=await this.repository(request.projectId);
        await this.authorize(request.projectId);
        const result=db.audit.read(request.runId,request.spanId);
        const {span}=result;
        if (!request.withContext || span.kind!=='model' || !span.turnId) return result;
        const related=db.audit.list(request.runId,'',8,{turnId:span.turnId,invocationId:span.invocationId,kind:'model'});
        const sent=related.find(s=>s.operationId.endsWith('-request'));
        const row=db.readWorkflow(span.runId,span.branchId).invocations.find(i=>i.invocationId===span.invocationId);
        return {...result,context:{request:sent && db.audit.read(span.runId,sent.spanId).payload,
            diff:row?.publishedSnapshotId?db.readSnapshot(span.runId,span.branchId,row.publishedSnapshotId).diff:undefined}};
    }

    async listAudit(request:Parameters<OperatorPort['listAudit']>[0]) {
        await this.scope(request,true);
        const db=await this.repository(request.projectId);
        await this.authorize(request.projectId);
        return db.audit.list(request.runId,request.after ?? '',request.limit ?? 50,request);
    }

    async readBranch(request: Parameters<OperatorPort['readBranch']>[0]) {
        await this.scope(request);
        const {runId}=request;
        const db=await this.repository(request.projectId);
        const branchId=request.branchId ?? db.rootBranch(runId) ?? fail('WORKFLOW_RUN_NOT_FOUND');
        const {invocations,snapshots,plan,confirmDigest,budget}=db.readWorkflow(runId,branchId);
        const branches=db.branches(runId),waiting=db.rateWaiting();
        return {branches,branch:branches.find(b=>b.branchId===branchId)!,invocations:invocations.map(i=>waiting.has(i.invocationId) && i.status==='running'?{...i,status:'queued' as const,errorCode:'WORKFLOW_RATE_QUEUED'}:i),snapshots,plan,confirmDigest,budget};
    }

    async readEntries(request: Parameters<OperatorPort['readEntries']>[0]) {
        await this.scope(request);
        const db=await this.repository(request.projectId);
        return queryBlackboard(db.board.read(request.invocationId),request.query);
    }

    async fetchBlobLines(request: Parameters<OperatorPort['fetchBlobLines']>[0]) {
        await this.scope(request);
        return (await this.repository(request.projectId)).readLines(request.invocationId,request.blobSha,request.startLine,request.endLine);
    }
}

async function confirmed<T>(preview:Promise<T>) {
    try {return await preview;}
    catch (error) {
        if (['ROOM_CHAIN_MODEL_UNAVAILABLE','ROOM_CHAIN_GROUP_CHANGED','ROOM_CHAIN_ROOM_UNAVAILABLE','ROOM_TARGET_UNAVAILABLE',
            'WORKFLOW_FALLBACK_UNAVAILABLE'].includes(roomErrorCode(error))) fail('CONFIRM_DIGEST_DRIFT');
        throw error;
    }
}
