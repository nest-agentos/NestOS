import {createModuleLogger} from '@nestos/common';
import type {LocalApplicationServices, RoomChainScope, RoomWorkflowPort, SubPlanSpec} from '@nestos/app-contracts/services';
import {chainProject, chainUUID, digestText} from './chain-store';
import {pinRoomChainMember} from './chain-plan';
import {listTargets} from './targets';
import {normalizeSettings, fail} from './rules';
import {queryBlackboard} from './context-compiler';
import {validateWorkflowGraph} from './workflow-routing';
import type {WorkflowExecution} from './workflow-execution';
import type {WorkflowRepositoryFactory} from './workflow-repository';
import {roomErrorCode} from './turn-result';

type Services = Pick<LocalApplicationServices,'projects'|'agentService'>;
type OperatorPort = Pick<RoomWorkflowPort,'preview'|'change'|'readBranch'|'readEntries'|'fetchBlobLines'|'readAudit'|'listAudit'>;
const log = createModuleLogger('room-workflow');

type WorkflowCommand=Parameters<OperatorPort['change']>[0];
type PreviewRequest=Parameters<OperatorPort['preview']>[0];

export class WorkflowOperator implements OperatorPort {
    constructor(private readonly services: Services, private readonly repository: WorkflowRepositoryFactory,
        private readonly execution: WorkflowExecution, private readonly authorize: (project:string)=>Promise<void>,
        private readonly actor: string,private readonly authorizeRead:(id:string)=>Promise<void>) {}

    private async scope(request: RoomChainScope, write=false) {
        if (typeof request.projectId!=='string' || !chainProject.test(request.projectId)
            || typeof request.operationId!=='string' || !chainUUID.test(request.operationId)) return fail('ROOM_CHAIN_INVALID');
        if (write) await this.authorize(request.projectId);
        else await this.authorizeRead(request.projectId);
    }

    async preview(request: PreviewRequest) {
        await this.scope(request,true);
        const {resolvedPlan,bindings}=await resolvePlan(this.services,request.projectId,request.plan);
        const confirmDigest=digestText(JSON.stringify([request.projectId,resolvedPlan,bindings,request.evidenceEntryIds]));
        return {confirmDigest,resolvedPlan};
    }

    async change(command: WorkflowCommand) {
        const started=performance.now();
        try {
            await this.scope(command,true);
            const {projectId,runId,branchId,operationId}=command;
            const db=await this.repository(projectId);
            const receipt=await this.apply(db,command);
            await this.execution.arm({projectId,runId,branchId},operationId);
            log.info('workflow.command',{operationId,stage:command.kind,result:'accepted',durationMs:Math.round(performance.now()-started)});
            const edit=receipt as {snapshotId:string;disputedEntryIds:string[]};
            if (command.kind==='editBlackboardAndApprove' || command.kind==='injectHumanSteerAndResume')
                return {operationId,runId,branchId,snapshotId:edit.snapshotId,disputedEntryIds:edit.disputedEntryIds};
            return {operationId,runId,branchId};
        } catch (error) {
            log.warn('workflow.command',{operationId:chainUUID.test(command.operationId)?command.operationId:undefined,stage:'command',code:roomErrorCode(error),
                result:'failed',durationMs:Math.round(performance.now()-started)});
            throw error;
        }
    }

    private async apply(db: Awaited<ReturnType<WorkflowRepositoryFactory>>, command: WorkflowCommand) {
        const {runId,branchId,operationId}=command;
        if (command.kind==='start') {
            if (db.acceptedStart(operationId,command)) return;
            const frozen=await this.preview(command);
            if (command.confirmDigest!==frozen.confirmDigest) fail('CONFIRM_DIGEST_DRIFT');
            await this.authorize(command.projectId);
            return db.startWorkflow(operationId,runId,branchId,frozen.resolvedPlan,frozen.confirmDigest,command.evidenceEntryIds,command);
        }
        await this.authorize(command.projectId);
        db.expire(runId,branchId);
        if (command.kind==='pauseRunningNode' || command.kind==='resumeAuth')
            return db.protect(operationId,runId,branchId,command.invocationId,command.kind);
        if (command.kind==='injectHumanSteerAndResume') return db.steer(operationId,runId,branchId,command.invocationId,this.actor,command.edits);
        if (command.kind==='cancel') return db.cancelWorkflow(operationId,runId,branchId,command.invocationId);
        if (command.kind==='retry') return db.retryWorkflow(operationId,runId,branchId,command.invocationId);
        if (command.kind==='approve' && !command.planRevision)
            return db.approveWorkflow(operationId,runId,branchId,command.invocationId,command.snapshotId,command.confirmDigest);
        if (command.kind==='editBlackboardAndApprove') {
            const view=db.readWorkflow(runId,branchId);
            if (command.confirmDigest!==view.confirmDigest || !view.invocations.some(row=>row.invocationId===command.invocationId))
                return fail('CHECKPOINT_CHANGED');
            return db.applyHumanOverride(operationId,command.invocationId,command.snapshotId,this.actor,command.edits);
        }
        return fail('UNSUPPORTED_WORKFLOW_COMMAND');
    }

    async readAudit(request:Parameters<OperatorPort['readAudit']>[0]) {
        await this.scope(request,true);
        const db=await this.repository(request.projectId);
        await this.authorize(request.projectId);
        return db.audit.read(request.runId,request.spanId);
    }

    async listAudit(request:Parameters<OperatorPort['listAudit']>[0]) {
        await this.scope(request,true);
        const db=await this.repository(request.projectId);
        await this.authorize(request.projectId);
        return db.audit.list(request.runId,request.after ?? '',request.limit ?? 50);
    }

    async readBranch(request: Parameters<OperatorPort['readBranch']>[0]) {
        await this.scope(request);
        const {runId,branchId}=request;
        const {invocations,snapshots}=(await this.repository(request.projectId)).readWorkflow(runId,branchId);
        return {branch:{runId,branchId,rootRunId:runId},invocations,snapshots};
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

async function resolvePlan(services: Services, project: string, plan: SubPlanSpec) {
    if (!plan?.nodes?.length || !plan.title?.trim() || !plan.policy) return fail('INVALID_WORKFLOW_PLAN');
    for (const key of ['maxDepth','maxConcurrency','rootTokenBudget','wallClockTimeoutMs','approvalTimeoutMs'] as const)
        if (!Number.isSafeInteger(plan.policy[key]) || plan.policy[key]<=0) return fail('INVALID_WORKFLOW_POLICY');
    validateWorkflowGraph(plan);
    const targets=await listTargets(services,project,true), bindings: unknown[]=[];
    const nodes=plan.nodes.map(node=>{
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(node.nodeId) || node.executor.nodeKind!=='swarm_room' || node.scatterBy)
            return fail('UNSUPPORTED_EXECUTOR');
        const settings=normalizeSettings(node.executor.settings);
        const pinned=settings.members.map(member=>pinRoomChainMember(member,targets));
        const closer=pinned.find(p=>p.member.role==='moderator') ?? pinned.at(-1)!;
        if (closer.member.target.kind!=='connection') return fail('CLOSER_REQUIRES_TOOL_CALLS');
        bindings.push(pinned.map(p=>p.display.providerId ?? null));
        return {...node,executor:{...node.executor,settings:{...settings,members:pinned.map(p=>p.member)}}};
    });
    return {resolvedPlan:{...plan,nodes},bindings};
}
