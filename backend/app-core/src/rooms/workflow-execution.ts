import {createModuleLogger} from '@nestos/common';
import type {Kernel} from '@nestos/durable-kernel';
import {openExecutionSession} from './open-execution-session';
import type {LocalApplicationServices, NodeInvocation, BlackboardEntry, RunnableNode} from '@nestos/app-contracts/services';
import {estimateRoomTokens} from './token-estimate';
import {compileBoardContext,advanceWorkflow,requireWorkflowInputs} from '@nestos/llm-swarm';
import {WorkflowExternalExecution,type WorkflowExternalPort} from './workflow-external';
import {evaluateWorkflowGate} from './swarm-policy';
import {RoomStore} from './store';
import {changeRoomRecord, effectiveReason} from './state';
import {listTargets} from './targets';
import type {RoomExecution} from './execution';
import {roomExecutionSession} from './execution-session';
import {fail} from './rules';
import {workflowEffect, workflowProgram, type WorkflowJob} from './workflow-program';
import type {WorkflowRepository, WorkflowRepositoryFactory} from './workflow-repository';
import {closeWorkflowRoom,drainHandoffs} from './workflow-handoff';
import {roomErrorCode,workflowAuthorizationErrors} from './turn-result';

const log = createModuleLogger('room-workflow');
type BranchView=ReturnType<WorkflowRepository['readWorkflow']>;
type Work={job:WorkflowJob;db:WorkflowRepository;row:NodeInvocation;node:RunnableNode;view:BranchView};
type Services = Pick<LocalApplicationServices,'vfs'|'projects'|'agentService'>;
type Lease = {acquireMetadataLease(id:string):Promise<boolean>; acquireLater(id:string):Promise<boolean>};
const sessionId = (job:WorkflowJob) => roomExecutionSession({projectId:job.projectId,roomId:'workflow:'+job.runId+':'+job.branchId});

export class WorkflowExecution {
    private readonly external:WorkflowExternalExecution;
    constructor(private readonly kernel: Kernel, private readonly services: Services, private readonly rooms: Pick<RoomExecution,'admit'>,
        private readonly lease: Lease, private readonly repository: WorkflowRepositoryFactory,
        private readonly authorize: (project:string)=>Promise<void>,external?:WorkflowExternalPort) {
        this.external=new WorkflowExternalExecution(external);
        kernel.registerProgram(workflowProgram);
        kernel.registerEffect({...workflowEffect,recoveryPolicy:'idempotent-retry',execute:async (input,context) => {
            const job=input as WorkflowJob;
            if (context.sessionId!==sessionId(job)) return fail('ROOM_CHAIN_SCOPE');
            return this.advance(job);
        }});
    }

    async arm(job: WorkflowJob, op: string) {
        await this.authorize(job.projectId);
        const id=sessionId(job);
        if (!await this.lease.acquireMetadataLease(id)) return fail('ROOM_EXECUTION_OWNED');
        const session=await openExecutionSession(this.kernel,id);
        if (!await this.lease.acquireLater(id)) return fail('ROOM_EXECUTION_OWNED');
        await session.submit({program:workflowProgram.manifest, input:{...job,operationId:op},requestId:'workflow-'+op});
    }
    async armDiscussion(projectId:string,roomId:string,operationId:string) {
        await this.authorize(projectId);
        await this.rooms.admit({projectId,roomId,operationId});
    }

    async recover() {
        const projects=await this.repository.pendingProjects?.() ?? [];
        for (const projectId of projects) {
            try {
                await this.authorize(projectId);
                const db=await this.repository(projectId);
                for (const wake of db.wakes?.pending() ?? []) await this.reconcileWake(projectId,db,wake);
            } catch (error) {
                log.warn('workflow.recovery',{stage:'open',result:'failure',code:roomErrorCode(error)});
            }
        }
    }

    private async reconcileWake(projectId:string,db:WorkflowRepository,
        {operationId,runId,branchId,discussionId}:ReturnType<NonNullable<WorkflowRepository['wakes']>['pending']>[number]) {
        const started=performance.now();
        try {
            if (!discussionId) await this.arm({projectId,runId,branchId},operationId);
            else if (db.roomDocument(discussionId)?.room.active?.id===operationId)
                await this.armDiscussion(projectId,discussionId,operationId);
            db.wakes!.acknowledge(operationId);
            log.info('workflow.recovery',{stage:'wake',operationId,result:'success',durationMs:Math.round(performance.now()-started)});
        } catch (error) {
            log.warn('workflow.recovery',{stage:'wake',operationId,result:'failure',code:roomErrorCode(error),
                durationMs:Math.round(performance.now()-started)});
        }
    }

    private async advance(job: WorkflowJob) {
        const db=await this.repository(job.projectId);
        db.expire(job.runId,job.branchId);
        let view=db.readWorkflow(job.runId,job.branchId);
        if (view.plan.nodes.some(n=>n.scatterBy)) {
            await this.authorize(job.projectId);
            db.reconcileScatter(job.runId,job.branchId);
            view=db.readWorkflow(job.runId,job.branchId);
        }
        const nodes=new Map(view.plan.nodes.map(n=>[n.nodeId,n]));
        return advanceWorkflow(view,{
            now:Date.now,
            drain:rows=>drainHandoffs(this.kernel,db,job.projectId,job.branchId,rows),
            stop:row=>this.stop(job,db,row,nodes.get(row.nodeId)),
            advance:row=>this.step({job,db,row,node:nodes.get(row.nodeId)!,view}),
        });
    }

    private async stop(job: WorkflowJob, db: WorkflowRepository, row: NodeInvocation,node?:RunnableNode) {
        if (node?.executor.nodeKind==='external_agent') {
            if (!await this.external.step(db,job.projectId,row,node.executor,()=>this.authorize(job.projectId),true)) return;
            if (db.turnState(row.roomId!).status==='canceling') db.transition(row.invocationId+'-stopped',row.invocationId,'canceling','canceled');
            return;
        }
        const store=new RoomStore(await this.services.vfs.openFileSystem('/'),this.repository);
        const scope={projectId:job.projectId,roomId:row.roomId!,operationId:row.phaseId ?? row.invocationId};
        const room=await store.find(scope);
        if (room && room.chainId!==job.runId) return fail('ROOM_CHAIN_SCOPE');
        // The per-turn guard prevents another speaker from starting. Let admitted work reach its receipt.
        if (room?.active || room?.reason==='unverified') return;
        if (db.hasLegacyRoomBudget(row.invocationId)) db.settleBudget(row.invocationId+'-legacy-usage',row.invocationId+'-room',room?.usedTokens ?? 0);
        db.transition(row.invocationId+'-stopped',row.invocationId,'canceling','canceled');
    }

    private async step(work:Work) {
        const {job,db,row,node,view}=work;
        const end=view.createdAt+view.plan.policy.wallClockTimeoutMs;
        const started=performance.now();
        try {
            await this.authorize(job.projectId);
            if (Date.now()>=end) fail('WORKFLOW_TIMEOUT');
            if (row.status==='queued' && !db.claimInvocation(row.invocationId)) return;
            if (['REVISION_LIMIT','MAX_ITERATIONS_REACHED'].includes(row.errorCode ?? '') && db.releaseRevision(job.runId,job.branchId,row.invocationId)) return;
            const entries=db.board.read(row.invocationId).map(item=>item.entry);
            if (node.executor.nodeKind==='external_agent') {
                if (!db.externalReceipt((row.phaseId ?? row.invocationId)+'-external')) requireWorkflowInputs(node,entries);
                await this.external.step(db,job.projectId,row,node.executor,async()=>{await this.authorize(job.projectId);this.assertRunning(db,row);});return;
            }
            requireWorkflowInputs(node,entries);
            if (node.executor.nodeKind==='deterministic_gate') {
                const passed=evaluateWorkflowGate(node.executor,entries,node.dependsOn);
                return db.finishGate(row,passed,node.onSignal[0]?.targetNodeId);
            }
            await this.runRoom(work,entries);
        } catch (error) {
            const code=roomErrorCode(error);
            if (code==='WORKFLOW_RATE_QUEUED') return;
            if (!db.failTurn(row.invocationId,row.phaseId,code,workflowAuthorizationErrors.has(code))) return;
            log.warn('workflow.step',{operationId:row.invocationId,stage:'execute',result:'failure',code,durationMs:Math.round(performance.now()-started)});
        }
    }

    private board({view,db,row,node}:Work,entries:BlackboardEntry[],limit:number) {
        const {snapshots,plan:{nodes}}=view;
        const changes=snapshots.filter(s=>s.producer.attemptSeq>1 && node.dependsOn.includes(s.producer.nodeId) && row.pinnedSnapshotIds.includes(s.snapshotId))
            .map(s=>({nodeId:s.producer.nodeId,snapshotId:s.snapshotId,diff:db.readSnapshot(row.runId,row.branchId,s.snapshotId).diff}));
        const budget=node.inputContract?.contextBudget ?? limit;
        const context=compileBoardContext(entries,budget,estimateRoomTokens,changes,row.revisionFocusIds);
        const outputs=nodes.flatMap(n=>n.scatterBy?.sourceNodeId===row.nodeId?[n.scatterBy.entryId]:[]);
        return row.scopeTag || outputs.length || node.outputContract?JSON.stringify({outputContract:node.outputContract,scopeTag:row.scopeTag,assignment:row.scopeTask,
            requestedScatterEntries:outputs.map(entryId=>({entryId,field:'scatterItems',itemFields:['scopeTag','task']})),context:JSON.parse(context)}):context;
    }

    private async runRoom(work:Work,entries:BlackboardEntry[]) {
        const {view,job,db,row,node}=work;
        if (node.executor.nodeKind!=='swarm_room') return fail('UNSUPPORTED_EXECUTOR');
        const board=this.board(work,entries,node.executor.settings.tokenBudget);
        const room=await this.discuss(job,db,row,node.executor,board);
        if (!room) return;
        const reason=effectiveReason(room);
        if (reason==='running' || reason==='stopping') return;

        if (room.errorCode && workflowAuthorizationErrors.has(room.errorCode) && db.recoverFailedTurn(row.invocationId,row.phaseId)) return;
        const early=view.plan.policy.handoffReserveTokens && reason==='budget' && room.messages.some(m=>m.speaker!=='user');
        if (!early && reason!=='concluded' && reason!=='turn-limit') return fail(room.errorCode ?? 'ROOM_'+reason.toUpperCase().replaceAll('-','_'));
        await closeWorkflowRoom(this.kernel,db,job.projectId,row,node,room,board,row.publishedSnapshotId,async()=>{
            await this.authorize(job.projectId);
            this.assertRunning(db,row);
        },async(id,model)=>{
            const provider=(await this.services.agentService.getConnection(id))?.providerId ?? id;
            const definition=this.services.agentService.getProvider(provider)?.models?.find(m=>m.id===model);
            return {provider,maxOutput:definition?.maxOutput,contextWindow:definition?.contextWindow};
        },view.plan.policy.maxDepth);
    }

    private assertRunning(db:WorkflowRepository, row:NodeInvocation) {
        const current=db.turnState(row.roomId!);
        if (Date.now()>=current.deadline) fail('WORKFLOW_TIMEOUT');
        if (current?.status!=='running' || current.phaseId!==row.phaseId) fail('WORKFLOW_TURN_STOPPED');
    }

    private async discuss(job: WorkflowJob, db: WorkflowRepository, row: NodeInvocation, executor: Extract<RunnableNode['executor'],{nodeKind:'swarm_room'}>, board: string) {
        const store=new RoomStore(await this.services.vfs.openFileSystem('/'),this.repository);
        const scope={projectId:job.projectId,roomId:row.roomId!,operationId:row.phaseId ?? row.invocationId};
        if (!await store.find(scope)) {
            const initial=changeRoomRecord({...scope,operationId:row.roomId!,kind:'save',revision:0,settings:executor.settings});
            db.openStageRoom(row.roomId!,{room:{...initial,revision:1,chainId:job.runId,workflowBranchId:job.branchId,
                workflowTools:executor.allowedTools,workflowParticipantReads:executor.participantReads},branches:{}});
        }
        const room=await store.read(scope);
        if (room.chainId!==job.runId) return fail('ROOM_CHAIN_SCOPE');
        if (!room.active && db.hasLegacyRoomBudget(row.invocationId) && room.receipts.includes(row.invocationId))
            db.settleBudget(row.invocationId+'-legacy-usage',row.invocationId+'-room',room.usedTokens);
        if (room.receipts.includes(scope.operationId) || room.active || row.publishedSnapshotId) return room;
        if (room.reason==='unverified') return fail('ROOM_UNVERIFIED');
        const targets=await listTargets(this.services,job.projectId);
        const send={...scope,kind:'send' as const,text:'Carry out the assignment using the pinned blackboard and room rules.'};
        const refs={digest:row.invocationId,items:[{reference:{kind:'artifact' as const,id:row.invocationId},title:'Blackboard',markdown:board,truncated:false}]};
        changeRoomRecord(send,room,targets,refs);
        await this.authorize(job.projectId);
        this.assertRunning(db,row);
        if (!await this.admitDiscussion(scope,row.invocationId)) return;
        return store.update(scope,before => {
            this.assertRunning(db,row);
            if (before?.chainId!==job.runId) return fail('ROOM_CHAIN_SCOPE');
            if (before.receipts.includes(scope.operationId)) return before;
            return changeRoomRecord(send,{...before,handoff:undefined},targets,refs);
        });
    }

    private async admitDiscussion(scope: Parameters<RoomExecution['admit']>[0], invocationId: string) {
        const started=performance.now();
        try {
            await this.rooms.admit(scope);
            return true;
        } catch (error) {
            if (roomErrorCode(error)!=='SESSION_NOT_FOUND') throw error;
            log.info('workflow.room.admission',{operationId:scope.operationId,invocationId,stage:'open-session',
                result:'pending',code:'SESSION_NOT_FOUND',durationMs:Math.round(performance.now()-started)});
            return false;
        }
    }
}
