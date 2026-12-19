import {WorkflowEvents} from './room-workflow-events';
import {WorkflowWakes} from './room-workflow-wakes';
import {createHash, randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {validateWorkflowAcceptance,insertWorkflowSubplan,reduceWorkflowBoards,scatterItems,scatterOutcome,checkRevision, type RevisionApproval, allocateWorkflowNode, workflowDescendants, readyWorkflowNodes, routeWorkflowSignal, validateWorkflowGraph, type WorkflowAllocation, type WorkflowModelInput, type WorkflowExchange} from '@nestos/app-core';
import {mergePendingRevision,pendingRevision,retireAttempts} from './room-workflow-revisions';
import {publicWorkflowEntry,sourceOwner} from './room-workflow-sources';
import {inheritWorkflowCut} from './room-workflow-fork';
import {reviewWorkflowSnapshot,workflowView} from './room-workflow-view';
import {WorkflowModelLimits} from './room-workflow-limits';
import {privateDirectory} from '../runtime/paths';
import type {WorkflowSeed,WorkflowSessionBinding,WorkflowSessionCard,WorkflowRunCursor, WorkflowRunSummary,WorkflowRunFilter,BlackboardEntry, NodeInvocation, NodeStatus, SubPlanSpec} from '@nestos/app-contracts/services';
import {canTransitionRoomNode} from '@nestos/app-contracts/services';
import {localDraftReferences} from './room-workflow-drafts';
import {WorkflowReplay} from './room-workflow-replay';
import {WorkflowAudit,workflowAuditKey} from './room-workflow-audit';
import {WorkflowBlackboard} from './room-workflow-board';
import type {AgentBoardDraft, HumanBoardEdit, ControlPlaneSignal, InvocationIdentity} from '@nestos/app-contracts/services';
import {RoomWorkflowBlobs} from './room-workflow-blobs';
import {initializeWorkflowSchema, writeTransaction, type WorkflowDatabase} from './room-workflow-schema';
import {discussionEntries,interactivePlan,type AppendStage,type ForkDiscussion,type RoomDocument} from '@nestos/app-core';
import {branchPlan,interactiveStatus,readRoomDocument,roomLink,roomLinkState,roomSummaryRows,updateInteractivePlan,writeRoomDocument} from './room-workflow-documents';

function fail(code: string): never {throw Object.assign(new Error(code), {code});}
function digest(request: unknown) {
    const encoded = JSON.stringify(request, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
    return createHash('sha256').update(encoded).digest('hex');
}

function runStatusFilter(status:WorkflowRunFilter):string {
    const latest=`SELECT i.status FROM node_slots n JOIN node_invocations i USING(branch_id,node_id,scope_tag)
        WHERE n.branch_id=b.branch_id AND n.scope_tag='' AND n.node_id<>'$input' AND i.attempt_seq=n.allocated_seq`;
    if (status==='waiting_approval') return 'EXISTS ('+latest+" AND i.status='waiting_approval')";
    if (status==='running') return 'EXISTS ('+latest+" AND i.status IN ('running','queued','canceling'))";
    if (status==='completed') return '(SELECT count(*) FROM ('+latest+
        ") AS stages WHERE stages.status IN ('completed','partial_completed'))=coalesce(p.stages,r.stages)";
    return fail('INVALID_WORKFLOW_FILTER');
}

export interface WorkflowAttempt {
    runId: string; branchId: string; nodeId: string; scopeTag: string; pinnedSnapshotIds: string[]; pinnedEntryIds: string[];
}

export class SqliteRoomWorkflowStore {
    readonly blobs: RoomWorkflowBlobs;
    readonly board: WorkflowBlackboard;
    readonly wakes:WorkflowWakes;
    readonly events:WorkflowEvents;
    readonly replay:WorkflowReplay;
    private constructor(private readonly db: WorkflowDatabase, directory: string, readonly audit:WorkflowAudit,private readonly projectId:string,readonly limits:WorkflowModelLimits,retentionMs:number) {
        this.board = new WorkflowBlackboard(db);
        this.wakes=new WorkflowWakes(db);
        this.events=new WorkflowEvents(db,this.board);
        this.blobs = new RoomWorkflowBlobs(db,directory);
        this.replay=new WorkflowReplay(db,this.blobs,audit,retentionMs);
    }

    static async open(privateRoot: string, projectId: string, retentionMs=30*86400_000) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(projectId)) return fail('INVALID_PROJECT_ID');
        const directory = await privateDirectory(join(privateRoot, projectId));
        const blobs = await privateDirectory(join(directory,'blobs'));
        if (!Number.isSafeInteger(retentionMs) || retentionMs<1 || retentionMs>3650*86400_000) return fail('INVALID_AUDIT_RETENTION');
        const key=await workflowAuditKey(privateRoot,projectId);
        const sqlite = 'node:sqlite';
        const {DatabaseSync} = await import(sqlite) as {DatabaseSync: new (path: string) => WorkflowDatabase};
        const db = new DatabaseSync(join(directory,'workflows.sqlite'));
        try {
            initializeWorkflowSchema(db);
            const quotas=new DatabaseSync(join(privateRoot,'provider-limits.sqlite'));
            let limits:WorkflowModelLimits;
            try {limits=new WorkflowModelLimits(quotas,process.env.NESTOS_WORKFLOW_MODEL_LIMITS?JSON.parse(process.env.NESTOS_WORKFLOW_MODEL_LIMITS):undefined);}
            catch (error) {quotas.close();throw error;}
            const store=new SqliteRoomWorkflowStore(db,blobs,new WorkflowAudit(db,projectId,key,retentionMs),projectId,limits,retentionMs);
            await store.replay.migrate();
            await store.recoverExchanges();
            return store;
        } catch (error) {db.close(); throw error;}
    }
    close(): void {this.db.close();this.limits.close();}
    admitModel(op:string,invocation:string,provider:string,model:string,amount:number):boolean|'settled' {
        const receipt=this.db.prepare(`SELECT assigned.invocation_id,assigned.amount,assigned.settled,assigned.root_run_id,
            r.root_run_id AS expected,l.spent>=l.token_limit AS exhausted FROM node_invocations i JOIN chain_branches b USING(branch_id)
            JOIN chain_runs r USING(run_id) JOIN budget_ledger l USING(root_run_id)
            LEFT JOIN budget_reservations assigned ON assigned.op=? WHERE i.invocation_id=?`).get(op,invocation) as
            {invocation_id:string|null;amount:number|null;settled:number|null;root_run_id:string|null;expected:string;exhausted:number}|undefined;
        if (receipt && receipt.amount!==null) {
            if (receipt.amount!==amount || receipt.root_run_id!==receipt.expected ||
                receipt.invocation_id!==null && receipt.invocation_id!==invocation) return fail('WORKFLOW_RATE_IDENTITY_CHANGED');
            if (receipt.settled) {
                this.limits.verifyReceipt(this.projectId,op,invocation,provider,model);
                return 'settled';
            }
        } else if (receipt?.exhausted) {
            this.limits.withdraw(this.projectId,invocation);
            return fail('BUDGET_EXCEEDED');
        }
        return this.limits.admit(this.projectId,op,invocation,provider,model,amount);
    }
    releaseModel(op:string,used?:number|'undispatched') {
        // A competing worker could already own the accepted reservation for this operation.
        if (used==='undispatched' && this.db.prepare('SELECT 1 FROM budget_reservations WHERE op=?').get(op)) return;
        this.limits.release(this.projectId,op,used);
    }
    rateWaiting() {return this.limits.waiting(this.projectId);}

    /** Domain writes and the idempotency receipt share one immediate transaction. */
    private mutate<T>(operationId: string, request: unknown, apply: () => T): T {
        const fingerprint = digest(request);
        return writeTransaction(this.db, () => {
            const record = this.db.prepare('SELECT request_digest,receipt FROM operation_intents WHERE operation_id=?')
                .get(operationId) as {request_digest:string;receipt:string} | undefined;
            if (record) {
                if (fingerprint !== record.request_digest) return fail('IDEMPOTENCY_MISMATCH');
                return JSON.parse(record.receipt) as T;
            }
            this.db.prepare('INSERT INTO operation_intents VALUES (?,?,NULL)').run(operationId,fingerprint);
            const result = apply();
            this.db.prepare('UPDATE operation_intents SET receipt=? WHERE operation_id=?').run(JSON.stringify(result),operationId);
            return result;
        });
    }

    private command<T>(branch:string,operationId:string,request:unknown,apply:()=>T) {
        return this.mutate(operationId,request,()=>{
            const receipt=apply();
            this.wakes.enqueue(operationId,branch);
            return receipt;
        });
    }

    createRun(operationId: string, runId: string, branchId: string, plan: SubPlanSpec, confirmDigest: string) {
        return this.mutate(operationId,['start',runId,branchId,plan,confirmDigest], () => {
            this.insertRun(runId,branchId,plan,confirmDigest);
            return {runId,branchId};
        });
    }

    private insertRun(runId: string, branchId: string, plan: SubPlanSpec, confirmDigest: string, createdAt=Date.now()) {
        this.db.prepare('INSERT INTO budget_ledger(root_run_id,token_limit) VALUES (?,?)').run(runId,plan.policy.rootTokenBudget);
        this.db.prepare('INSERT INTO chain_runs(run_id,root_run_id,confirm_digest,plan,created_at) VALUES (?,?,?,?,?)')
            .run(runId,runId,confirmDigest,JSON.stringify(plan),createdAt);
        this.db.prepare('INSERT INTO chain_branches(branch_id,run_id) VALUES (?,?)').run(branchId,runId);
    }

    rootBranch(run:string) {
        return (this.db.prepare('SELECT branch_id FROM chain_branches WHERE run_id=? AND parent_branch_id IS NULL').get(run) as {branch_id:string}|undefined)?.branch_id;
    }
    roomDocument(roomId:string) {return readRoomDocument(this.db,roomId);}
    roomLink(roomId:string) {return roomLink(this.db,roomId);}
    roomSummaries() {return roomSummaryRows(this.db);}
    adoptedRooms(ids:string[]){
        const rows=this.db.prepare('SELECT room_id FROM workflow_room_documents_navigation WHERE room_id IN (SELECT value FROM json_each(?))')
            .all(JSON.stringify(ids)) as Array<{room_id:string}>;
        return new Set(rows.map(row=>row.room_id));
    }

    enrollDiscussion(op:string,document:RoomDocument,plan:SubPlanSpec,confirmation:string,spent:number) {
        const {room}=document,run=room.id;
        this.mutate(op,['discussion',run,room.revision,plan],()=>{
            this.insertRun(run,run,plan,confirmation,room.createdAt);
            this.db.prepare('UPDATE budget_ledger SET spent=? WHERE root_run_id=?').run(spent,run);
            this.allocate({runId:run,branchId:run,nodeId:plan.nodes[0]!.nodeId,scopeTag:'',pinnedEntryIds:[],pinnedSnapshotIds:[]},run);
            this.openStageRoom(run,document);
            return {roomId:run};
        });
    }

    openStageRoom(roomId:string,document:RoomDocument) {
        this.db.prepare('INSERT OR IGNORE INTO workflow_room_documents VALUES(?,?,?)')
            .run(roomId,document.room.revision,JSON.stringify(document));
    }

    writeRoomDocument(roomId:string,expected:number,document:RoomDocument,operationId:string,actor?:string) {
        writeTransaction(this.db,()=>{
            const before=this.roomDocument(roomId);
            if (!before || before.room.revision!==expected) return fail('ROOM_CONFLICT');
            const binding=roomLinkState(this.db,roomId);
            if (binding?.link.lifecycleMode==='interactive') {
                if (binding.link.snapshotId) return fail('ROOM_SNAPSHOT_SEALED');
                this.syncDiscussion(before,document,binding,operationId,actor);
            }
            writeRoomDocument(this.db,roomId,expected,document);
        });
    }

    private syncDiscussion(before:RoomDocument,document:RoomDocument,{link,nodeId,planNodeId}:NonNullable<ReturnType<typeof roomLinkState>>,
        operationId:string,actor?:string) {
        const {room}=document;
        if (nodeId!==planNodeId || JSON.stringify(before.room.settings)!==JSON.stringify(room.settings)) {
            const plan=interactivePlan(room.settings,nodeId);
            updateInteractivePlan(this.db,room.id,plan,link,digest(plan));
        }
        const status=interactiveStatus(document);
        this.db.prepare('UPDATE node_invocations SET status=?,phase=?,error_code=? WHERE invocation_id=?')
            .run(status,room.active?.id ?? null,room.errorCode ?? null,link.invocationId);
        if (status!=='running') this.limits.withdraw(this.projectId,link.invocationId);
        if (before.room.nativeDispatch && !room.nativeDispatch && room.reason==='paused')
            this.reconcileDiscussionTurn(link.invocationId,before.room.nativeDispatch,room.usedTokens-before.room.usedTokens);
        if (before.room.artifacts.length!==room.artifacts.length || JSON.stringify(before.room.artifacts)!==JSON.stringify(room.artifacts))
            this.updateDiscussionCard(link.branchId,room.artifacts.map(a=>a.name+' · '+a.content).join('\n'));
        const last=room.messages.at(-1);
        if (!actor || !before.room.active || last?.speaker!=='user' || last.id!==operationId) return;
        const edit={id:last.id,actor,body:last.text,createdAt:last.createdAt ?? Date.now(),roomBranchId:room.activeBranchId};
        document.overrides=[...(document.overrides ?? []),edit];
        this.audit.record(this.turnState(room.id),operationId,'human_edit',{actorId:actor,humanEdits:[{
            title:'Human instruction',body:edit.body,citations:[],supersedes:[],
        }]});
    }
    private reconcileDiscussionTurn(invocation:string,turnId:string,used:number) {
        const op='model-'+turnId;
        const pending=this.db.prepare('SELECT amount FROM budget_reservations WHERE op=? AND invocation_id=? AND settled=0')
            .get(op,invocation) as {amount:number}|undefined;
        if (!pending) return;
        this.settleBudget(op+'-usage',op,used>0?used:pending.amount);
        this.releaseModel(op,used>0?used:undefined);
    }

    acceptedAppend(command:AppendStage) {
        const row=this.db.prepare('SELECT request_digest,receipt FROM operation_intents WHERE operation_id=?')
            .get(command.operationId) as {request_digest:string;receipt:string}|undefined;
        if (!row) return;
        if (row.request_digest!==digest(['appendStage',command])) return fail('IDEMPOTENCY_MISMATCH');
        return JSON.parse(row.receipt) as {snapshotId:string};
    }

    appendStage(command:AppendStage,plan:SubPlanSpec,actor:string) {
        return this.command(command.branchId,command.operationId,['appendStage',command],()=>{
            const {runId,branchId,roomId,revision}=command,prior=workflowView(this.db,runId,branchId);
            const link=this.roomLink(roomId),document=this.roomDocument(roomId);
            if (link?.runId!==runId || link.branchId!==branchId || link.lifecycleMode!=='interactive' || !document)
                return fail('WORKFLOW_BRANCH_SCOPE');
            if (document.room.revision!==revision || document.room.active || document.room.archive || prior.budget.reserved>0)
                return fail('ROOM_CUT_CHANGED');
            if (prior.plan.nodes.length!==1 || JSON.stringify(prior.plan.nodes[0])!==JSON.stringify(plan.nodes[0])) return fail('ROOM_CUT_CHANGED');
            if (prior.budget.limit<=prior.budget.spent && command.stages.length) return fail('BUDGET_EXCEEDED');
            branchPlan(this.db,branchId,plan,command.confirmDigest);
            if (command.stages.length) this.db.prepare('UPDATE chain_runs SET execution_started_at=coalesce(execution_started_at,?) WHERE run_id=?')
                .run(Date.now(),runId);
            if (!link.snapshotId) return this.sealDiscussion(command,document,actor);
            const view=workflowView(this.db,runId,branchId);
            for (const next of readyWorkflowNodes(view)) this.schedule(runId,branchId,next);
            return {snapshotId:link.snapshotId};
        });
    }

    private sealDiscussion(command:AppendStage,document:RoomDocument,actor:string) {
        const row=this.turnState(command.roomId);
        const live=this.board.read(row.invocationId).map(item=>item.entry)
            .filter(entry=>entry.provenance.invocationId===row.invocationId && entry.status!=='invalidated');
        const entries=[...live,...discussionEntries(document,row,Date.now())];
        if (!entries.length && !this.board.read(row.invocationId).some(({entry})=>entry.provenance.nodeId!=='$input' && entry.status!=='invalidated'))
            return fail('ROOM_BOARD_EMPTY');
        this.db.prepare("UPDATE node_invocations SET status='running' WHERE invocation_id=?").run(row.invocationId);
        const receipt=this.publish(command.operationId,row,entries,[],true);
        this.submitControlSignal(command.operationId+'-seal',row,{signal:'PASS',blackboardCommitId:receipt.snapshotId});
        this.audit.record(row,command.operationId+'-confirmed','human_edit',{actorId:actor});
        return {snapshotId:receipt.snapshotId};
    }

    forkDiscussion(command:ForkDiscussion,actor:string) {
        const {runId,branchId,newBranchId,newRoomId,roomId,snapshotId,operationId}=command;
        this.mutate(operationId,['forkDiscussion',command],()=>{
            const link=this.roomLink(roomId),origin=this.roomDocument(roomId);
            if (!origin || link?.runId!==runId || link.branchId!==branchId || link.lifecycleMode!=='interactive' || link.snapshotId!==snapshotId)
                return fail('ROOM_CUT_CHANGED');
            this.checkSnapshot(runId,branchId,snapshotId);
            const plan=interactivePlan(origin.room.settings);
            this.db.prepare('INSERT INTO chain_branches(branch_id,run_id,parent_branch_id,fork_snapshot_id) VALUES(?,?,?,?)').run(newBranchId,runId,branchId,snapshotId);
            branchPlan(this.db,newBranchId,plan,digest(plan));
            inheritWorkflowCut(this.db,this.board,branchId,newBranchId,snapshotId,true);
            const cut=workflowView(this.db,runId,newBranchId).snapshots;
            this.allocate({runId,branchId:newBranchId,nodeId:plan.nodes[0]!.nodeId,scopeTag:'',
                pinnedSnapshotIds:cut.map(s=>s.snapshotId),pinnedEntryIds:[...new Set(cut.flatMap(s=>s.entryIds))]},newRoomId);
            const room={...origin.room,id:newRoomId,revision:1,workflowBranchId:newBranchId,receipts:[operationId],
                reason:'ready' as const,modelTask:undefined,modelTasks:undefined,nativeReceipt:undefined,nativeSession:undefined,errorCode:undefined};
            this.openStageRoom(newRoomId,{...origin,room});
            this.audit.record({runId,branchId:newBranchId},operationId,'fork',{actorId:actor,forkPoint:{branchId,snapshotId}});
            return {roomId:newRoomId};
        });
    }

    acceptedStart(op: string, command: unknown): boolean {
        const row=this.db.prepare('SELECT request_digest FROM operation_intents WHERE operation_id=?').get(op) as {request_digest:string}|undefined;
        if (row && row.request_digest!==digest(['workflow',command])) return fail('IDEMPOTENCY_MISMATCH');
        return !!row;
    }

    startWorkflow(op: string, run: string, branch: string, plan: SubPlanSpec, confirmation: string, evidenceIds: readonly string[]=[], command:unknown=[run,branch,plan,confirmation,evidenceIds],inputs:WorkflowSeed[]=[],binding?:WorkflowSessionBinding,discussion?:RoomDocument) {
        validateWorkflowGraph(plan);
        return this.mutate(op,['workflow',command], () => {
            this.insertRun(run,branch,plan,confirmation);
            if (binding) this.db.prepare('INSERT INTO workflow_session_cards(branch_id,session_id,session_branch,epoch) VALUES(?,?,?,?)')
                .run(branch,binding.sessionId,binding.branch,binding.epoch);
            if (evidenceIds.length || inputs.length) this.importEvidence(run,branch,evidenceIds,inputs);
            const view = workflowView(this.db,run,branch);
            if (!discussion || discussion.room.active?.id===op) this.wakes.enqueue(op,branch,discussion?.room.id);
            if (discussion) this.startDiscussion(run,branch,view,discussion);
            else for (const node of readyWorkflowNodes(view)) this.schedule(run,branch,node);
            return {runId:run,branchId:branch};
        });
    }
    private startDiscussion(run:string,branch:string,view:ReturnType<typeof workflowView>,discussion:RoomDocument) {
        const seed=view.snapshots.filter(snapshot=>snapshot.producer.nodeId==='$input');
        const row=this.allocate({nodeId:view.plan.nodes[0]!.nodeId,runId:run,branchId:branch,scopeTag:'',
            pinnedSnapshotIds:seed.map(snapshot=>snapshot.snapshotId),pinnedEntryIds:seed.flatMap(snapshot=>snapshot.entryIds)},discussion.room.id);
        this.openStageRoom(discussion.room.id,discussion);
        this.db.prepare('UPDATE node_invocations SET status=?,phase=? WHERE invocation_id=?')
            .run(interactiveStatus(discussion),discussion.room.active?.id ?? null,row.invocationId);
    }

    private importEvidence(runId: string, branchId: string, ids: readonly string[],inputs:WorkflowSeed[]=[]) {
        const sender=this.allocate({runId,branchId,nodeId:'$input',scopeTag:'',pinnedSnapshotIds:[],pinnedEntryIds:[]});
        this.db.prepare("UPDATE node_invocations SET status='running' WHERE invocation_id=?").run(sender.invocationId);
        const blobs=new Set<string>();
        const entries=ids.map(id => {
            const rows=this.db.prepare(`SELECT e.entry,e.snapshot_id FROM blackboard_entries e JOIN blackboard_snapshots s USING(snapshot_id)
                JOIN node_invocations i USING(invocation_id) LEFT JOIN branch_validity v ON v.branch_id=i.branch_id AND v.entry_id=e.entry_id
                WHERE e.entry_id=? AND i.node_id!='$input' AND json_extract(e.entry,'$.kind')='evidence' AND v.status IS NULL LIMIT 2`).all(id) as {entry:string;snapshot_id:string}[];
            if (rows.length!==1) return fail('EVIDENCE_NOT_UNIQUE_OR_VISIBLE');
            const entry=publicWorkflowEntry(this.db,rows[0]!.entry);
            for (const sha of entry.provenance.sourceBlobShas ?? []) blobs.add(sha);
            return entry;
        });
        for (const input of inputs) {
            blobs.add(input.sha);
            entries.push({entryId:randomUUID(),kind:'evidence',status:'active',title:input.title ?? 'Original input',body:input.body,citations:[],
                provenance:{...sender,authorId:input.actor,authorType:'human',createdAt:new Date().toISOString(),sourceBlobShas:[input.sha],sourceKey:input.sourceKey}});
        }
        const snapshot=randomUUID();
        this.db.prepare("INSERT INTO blackboard_snapshots VALUES (?,?,'[]',?)").run(snapshot,sender.invocationId,Date.now());
        for (const entry of entries) this.db.prepare('INSERT INTO blackboard_entries VALUES (?,?,?)').run(snapshot,entry.entryId,JSON.stringify(entry));
        for (const blob of blobs) this.blobs.attach(snapshot,blob);
        this.db.prepare("UPDATE node_slots SET head=?,published_seq=1 WHERE branch_id=? AND node_id='$input'").run(snapshot,branchId);
        this.db.prepare("UPDATE node_invocations SET status='completed' WHERE invocation_id=?").run(sender.invocationId);
    }

    sessionCards(binding:WorkflowSessionBinding):WorkflowSessionCard[] {
        return this.db.prepare(`SELECT r.run_id AS runId,b.branch_id AS branchId,json_extract(r.plan,'$.title') AS title,c.summary,
            (SELECT i.status FROM node_invocations i JOIN node_slots n USING(branch_id,node_id,scope_tag) WHERE i.branch_id=b.branch_id AND i.attempt_seq=n.allocated_seq AND i.scope_tag=''
             ORDER BY (i.status IN ('running','waiting_approval','paused_human','paused_auth','queued','canceling','pending')) DESC,(i.status='blocked') DESC,i.rowid DESC LIMIT 1) AS status
            FROM workflow_session_cards c JOIN chain_branches b USING(branch_id) JOIN chain_runs r USING(run_id)
            WHERE c.session_id=? AND c.session_branch=? AND c.epoch=? ORDER BY r.created_at DESC,r.run_id DESC`)
            .all(binding.sessionId,binding.branch,binding.epoch) as WorkflowSessionCard[];
    }

    private finishCard(branch:string,snapshot:string) {
        this.db.prepare(`UPDATE workflow_session_cards SET summary=coalesce((SELECT substr(group_concat(text,char(10)),1,1024)
            FROM (SELECT json_extract(entry,'$.title')||' · '||json_extract(entry,'$.body') AS text FROM blackboard_entries
            WHERE snapshot_id=? ORDER BY (json_extract(entry,'$.kind')='decision') DESC,entry_id LIMIT 4)), '')
            WHERE branch_id=? AND NOT EXISTS(SELECT 1 FROM node_invocations i JOIN node_slots n USING(branch_id,node_id,scope_tag)
                WHERE i.branch_id=? AND i.scope_tag='' AND i.attempt_seq=n.allocated_seq AND i.status NOT IN ('completed','partial_completed'))`)
            .run(snapshot,branch,branch);
    }
    private updateDiscussionCard(branch:string,summary:string) {
        if (!summary) return;
        this.db.prepare('UPDATE workflow_session_cards SET summary=? WHERE branch_id=?').run(summary.slice(0,1024),branch);
    }

    cancelWorkflow(op: string, run: string, branch: string, invocation?: string) {
        return this.command(branch,op,['cancel',run,branch,invocation], () => {
            const view=workflowView(this.db,run,branch);
            const sender=view.invocations.find(row=>row.invocationId===invocation);
            if (invocation && !sender) return fail('WORKFLOW_INVOCATION_NOT_FOUND');
            const targets=sender ? workflowDescendants(view.plan,sender.nodeId) : view.plan.nodes.map(node=>node.nodeId);
            for (const node of targets) {
                this.db.prepare('INSERT OR IGNORE INTO canceled_nodes VALUES (?,?)').run(branch,node);
                this.db.prepare(`UPDATE node_invocations SET status='canceling' WHERE branch_id=? AND node_id=?
                    AND status NOT IN ('canceled','completed','partial_completed','blocked')`).run(branch,node);
            }
            for (const row of view.invocations.filter(i=>targets.includes(i.nodeId))) this.limits.withdraw(this.projectId,row.invocationId);
            return {targets};
        });
    }

    retryWorkflow(op: string, run: string, branch: string, invocation: string, tokenBudgetLimit?: number) {
        return this.command(branch,op,['retry',run,branch,invocation,tokenBudgetLimit ?? null], () => {
            const view=workflowView(this.db,run,branch), row=view.invocations.find(item=>item.invocationId===invocation);
            if (!row || row.inherited || row.scopeTag || row.errorCode==='EXTERNAL_RECEIPT_UNKNOWN' || row.status!=='blocked') return fail('INVOCATION_NOT_RETRYABLE');
            const current=this.db.prepare('SELECT allocated_seq FROM node_slots WHERE branch_id=? AND node_id=? AND scope_tag=?')
                .get(branch,row.nodeId,row.scopeTag ?? '') as {allocated_seq:number};
            if (current.allocated_seq!==row.attemptSeq) return fail('STALE_INVOCATION');
            if (tokenBudgetLimit !== undefined) {
                if (!Number.isSafeInteger(tokenBudgetLimit) || tokenBudgetLimit <= view.budget.spent + view.budget.reserved)
                    return fail('ROOM_BUDGET_BELOW_USAGE');
                const changed=this.db.prepare('UPDATE budget_ledger SET token_limit=? WHERE root_run_id=? AND spent+reserved<?')
                    .run(tokenBudgetLimit,row.rootRunId,tokenBudgetLimit);
                if (!changed.changes) return fail('ROOM_BUDGET_BELOW_USAGE');
                this.audit.record(row,op,'control',{budgetAdjustment:{previousLimit:view.budget.limit,tokenBudgetLimit}});
            }
            const node=view.plan.nodes.find(item=>item.nodeId===row.nodeId)!;
            return this.schedule(run,branch,allocateWorkflowNode(view,node,[row])) ?? fail('WORKFLOW_CANCELED');
        });
    }

    approveWorkflow(op: string, run: string, branch: string, invocation: string, snapshot: string, digest: string) {
        return this.command(branch,op,['approve',run,branch,invocation,snapshot,digest], () => {
            const view = workflowView(this.db,run,branch);
            const row = view.invocations.find(item => item.invocationId===invocation);
            if (row?.errorCode==='REDUCER_CONFLICT') return fail('UNRESOLVED_REDUCER_CONFLICT');
            if (!row || row.proposedPlan || row.status!=='waiting_approval' || view.confirmDigest!==digest) return fail('CHECKPOINT_CHANGED');
            if (row.reviewSnapshotId!==snapshot) return fail('SNAPSHOT_CHANGED');
            this.approveRevisionIfHeld(invocation);
            this.db.prepare(`UPDATE node_invocations SET status='queued',
                error_code=CASE WHEN error_code='CRITICAL_BLOCKER' THEN NULL ELSE error_code END WHERE invocation_id=?`).run(invocation);
            return {invocationId:invocation};
        });
    }

    private approveRevisionIfHeld(invocation:string) {
        this.db.prepare(`INSERT INTO revision_approvals(invocation_id,snapshot_id)
            SELECT invocation_id,published_snapshot FROM node_invocations WHERE invocation_id=? AND error_code IN ('REVISION_LIMIT','MAX_ITERATIONS_REACHED')`)
            .run(invocation);
    }

    beginAttempt(operationId: string, input: WorkflowAttempt) {
        return this.mutate(operationId,['begin',input], () => this.allocate(input));
    }

    private allocate(input: WorkflowAttempt,roomId:string=randomUUID()) {
        const {runId,branchId,nodeId,scopeTag,pinnedSnapshotIds,pinnedEntryIds} = input;
        if (!this.db.prepare('SELECT 1 FROM chain_branches WHERE run_id=? AND branch_id=?').get(runId,branchId))
            return fail('WORKFLOW_BRANCH_SCOPE');
        this.board.validatePins(branchId,pinnedSnapshotIds,pinnedEntryIds);
        const slot = this.db.prepare(`INSERT INTO node_slots(branch_id,node_id,scope_tag,allocated_seq) VALUES (?,?,?,1)
            ON CONFLICT(branch_id,node_id,scope_tag) DO UPDATE SET allocated_seq=allocated_seq+1 RETURNING allocated_seq`)
            .get(branchId,nodeId,scopeTag) as {allocated_seq:number};
        const invocationId = randomUUID();
        this.db.prepare(`INSERT INTO node_invocations(invocation_id,branch_id,node_id,scope_tag,attempt_seq,status,pinned_snapshots,pinned_entries,room_id)
            VALUES (?,?,?,?,?,'pending',?,?,?)`).run(invocationId,branchId,nodeId,scopeTag,slot.allocated_seq,
            JSON.stringify(pinnedSnapshotIds),JSON.stringify(pinnedEntryIds),roomId);
        return {runId,branchId,nodeId,scopeTag,invocationId,attemptSeq:slot.allocated_seq,roomId};
    }

    private schedule(runId: string, branchId: string, allocation: WorkflowAllocation) {
        if (this.db.prepare('SELECT 1 FROM canceled_nodes WHERE branch_id=? AND node_id=?').get(branchId,allocation.nodeId)) return;
        const seed=this.db.prepare("SELECT head FROM node_slots WHERE branch_id=? AND node_id='$input' AND scope_tag=''").get(branchId) as {head:string}|undefined;
        if (allocation.includeOriginal!==false && seed && !allocation.pinnedSnapshotIds.includes(seed.head)) {
            allocation.pinnedSnapshotIds.unshift(seed.head);
            const rows=this.db.prepare('SELECT entry_id FROM blackboard_entries WHERE snapshot_id=? ORDER BY entry_id').all(seed.head) as {entry_id:string}[];
            allocation.pinnedEntryIds.push(...rows.map(row=>row.entry_id));
        }
        retireAttempts(this.db,branchId,allocation.nodeId,'');
        const row = this.allocate({...allocation, runId, branchId, scopeTag:''});
        const conflict=this.db.prepare(`SELECT 1 FROM chain_runs r JOIN chain_branches b USING(run_id) LEFT JOIN workflow_branch_plans p USING(branch_id),
            json_each(coalesce(p.plan,r.plan),'$.nodes') n JOIN visible_workflow_boards v ON v.branch_id=b.branch_id AND v.node_id=json_extract(n.value,'$.nodeId')
            JOIN blackboard_entries e USING(snapshot_id) LEFT JOIN branch_validity a ON a.branch_id=b.branch_id AND a.entry_id=e.entry_id
            WHERE b.branch_id=? AND json_extract(n.value,'$.scatterBy.reducerNodeId')=? AND v.scope_tag=''
            AND v.snapshot_id IN (SELECT value FROM json_each(?)) AND coalesce(a.status,json_extract(e.entry,'$.status'))='disputed' LIMIT 1`)
            .get(branchId,allocation.nodeId,JSON.stringify(allocation.pinnedSnapshotIds));
        this.db.prepare('UPDATE node_invocations SET status=?,error_code=?,revision_focus=? WHERE invocation_id=?')
            .run(conflict?'waiting_approval':allocation.status,conflict?'REDUCER_CONFLICT':null,JSON.stringify(allocation.revisionFocusIds ?? []),row.invocationId);
        return row;
    }

    addSupplement(op:string,row:InvocationIdentity,question:string,answer:string,sha:string,parents:string[],citations:string[],author:string,kind:'evidence'|'open_question',citationLines:import('@nestos/app-contracts/services').WorkflowCitationLines[]) {
        return this.mutate(op,['clarify',row.invocationId,row.phaseId,question,sha,parents,citations,author,kind,citationLines],()=>{
            if (!this.db.prepare("SELECT 1 FROM node_invocations WHERE invocation_id=? AND phase IS ? AND status='running'")
                .get(row.invocationId,row.phaseId ?? null)) return fail('STALE_INVOCATION');
            this.board.validatePins(row.branchId,parents,citations);this.board.checkCitations(row.branchId,citations);
            const entryId=randomUUID(),snapshotId=randomUUID();
            const entry:BlackboardEntry={entryId,kind,status:'active',title:question,body:answer,citations,citationLines,provenance:{
                runId:row.runId,branchId:row.branchId,invocationId:row.invocationId,nodeId:row.nodeId,attemptSeq:row.attemptSeq,
                authorType:'agent',authorId:author,createdAt:new Date().toISOString(),sourceBlobShas:[sha]}};
            this.db.prepare('INSERT INTO blackboard_snapshots VALUES(?,?,?,?)').run(snapshotId,row.invocationId,JSON.stringify(parents),Date.now());
            this.db.prepare('INSERT INTO workflow_supplements(snapshot_id,invocation_id) VALUES(?,?)').run(snapshotId,row.invocationId);
            this.db.prepare('INSERT INTO blackboard_entries VALUES(?,?,?)').run(snapshotId,entryId,JSON.stringify(entry));this.blobs.attach(snapshotId,sha);
            return {entryId,snapshotId};
        });
    }

    finishGate(row:InvocationIdentity,passed:boolean,revisionTarget?:string) {
        writeTransaction(this.db,()=>{
            const op=(row.phaseId ?? row.invocationId)+'-gate',status=passed?'PASS':revisionTarget?'REVISE':'GATE_REJECTED';
            const entry:BlackboardEntry={entryId:op,kind:'decision',status:'active',title:row.nodeId,body:status,citations:[],
                provenance:{...row,authorId:'gate',authorType:'system_reducer',createdAt:new Date().toISOString()}};
            const {snapshotId}=this.publish(op,row,[entry],[]);
            this.submitControlSignal(op+'-result',row,passed?{signal:'PASS',blackboardCommitId:snapshotId}:
                revisionTarget?{signal:'REVISE',targetNodeId:revisionTarget,blackboardCommitId:snapshotId}:{signal:'BLOCKED',blockerReasonCode:status,blackboardCommitId:snapshotId});
        });
    }

    reconcileScatter(run:string,branch:string) {
        writeTransaction(this.db,()=>{
            const view=workflowView(this.db,run,branch);
            for (const row of view.invocations.filter(r=>!r.scopeTag && !r.inherited && ['pending','queued'].includes(r.status))) {
                const node=view.plan.nodes.find(n=>n.nodeId===row.nodeId);
                if (!node?.scatterBy) continue;
                if (row.status==='queued') this.expandScatter(row,node);
                else this.collectScatter(row,node.scatterBy.failurePolicy,view.invocations);
            }
        });
    }

    private expandScatter(row:NodeInvocation,node:SubPlanSpec['nodes'][number]) {
        let items;
        try {items=scatterItems(node,this.board.read(row.invocationId).map(r=>r.entry));}
        catch (error) {
            this.db.prepare("UPDATE node_invocations SET status='blocked',error_code=? WHERE invocation_id=?")
                .run((error as {code?:string}).code ?? 'INVALID_SCATTER_INPUT',row.invocationId);
            return;
        }
        for (const item of items) {
            retireAttempts(this.db,row.branchId,row.nodeId,item.scopeTag);
            const child=this.allocate({...row,scopeTag:item.scopeTag,pinnedSnapshotIds:[...row.pinnedSnapshotIds],pinnedEntryIds:[...row.pinnedEntryIds]});
            this.db.prepare('INSERT INTO workflow_scopes VALUES(?,?,?,?)').run(child.invocationId,row.invocationId,item.scopeTag,item.task);
            this.db.prepare("UPDATE node_invocations SET status='queued' WHERE invocation_id=?").run(child.invocationId);
        }
        this.db.prepare("UPDATE node_invocations SET status='pending' WHERE invocation_id=?").run(row.invocationId);
    }

    private collectScatter(row:NodeInvocation,policy:NonNullable<SubPlanSpec['nodes'][number]['scatterBy']>['failurePolicy'],all:readonly NodeInvocation[]) {
        const ids=new Set(this.db.prepare('SELECT invocation_id FROM workflow_scopes WHERE owner_id=?').all(row.invocationId)
            .map(r=>(r as {invocation_id:string}).invocation_id));
        const children=all.filter(i=>ids.has(i.invocationId));
        if (!children.length || children.some(i=>!['completed','partial_completed','blocked','canceled'].includes(i.status))) return;
        const passed=children.filter(i=>i.status==='completed' || i.status==='partial_completed');
        const threshold=scatterOutcome(policy,children.length,passed.length);
        const outcome=threshold==='completed' && passed.some(i=>i.status==='partial_completed')?'partial_completed':threshold;
        if (outcome==='blocked') {
            this.db.prepare("UPDATE node_invocations SET status='blocked',error_code='SCATTER_THRESHOLD_MISSED' WHERE invocation_id=?").run(row.invocationId);
            return;
        }
        const sources=passed.map(i=>i.publishedSnapshotId!),entries=reduceWorkflowBoards(sources.flatMap(id=>
            reviewWorkflowSnapshot(this.db,row.branchId,id).entries),row);
        const snapshot=this.publishAggregate(row,entries,sources);
        this.db.prepare('UPDATE node_invocations SET status=?,error_code=? WHERE invocation_id=?')
            .run(outcome,outcome==='partial_completed'?'SCATTER_PARTIAL':null,row.invocationId);
        const view=workflowView(this.db,row.runId,row.branchId);
        for (const next of readyWorkflowNodes(view)) this.schedule(row.runId,row.branchId,next);
        this.audit.record(row,row.invocationId+'-reduce','control',{controlSignal:{signal:'PASS',blackboardCommitId:snapshot}});
    }

    private publishAggregate(row:NodeInvocation,entries:BlackboardEntry[],sources:string[]) {
        const id=randomUUID(),db=this.db;
        db.prepare('INSERT INTO blackboard_snapshots VALUES(?,?,?,?)').run(id,row.invocationId,JSON.stringify([...row.pinnedSnapshotIds,...sources]),Date.now());
        for (const entry of entries) {
            db.prepare('INSERT INTO blackboard_entries VALUES(?,?,?)').run(id,entry.entryId,JSON.stringify(entry));
            for (const sha of entry.provenance.sourceBlobShas ?? []) this.blobs.attach(id,sha);
        }
        db.prepare('UPDATE node_invocations SET published_snapshot=? WHERE invocation_id=?').run(id,row.invocationId);
        db.prepare('UPDATE node_slots SET head=?,published_seq=? WHERE branch_id=? AND node_id=? AND scope_tag=? AND allocated_seq=?')
            .run(id,row.attemptSeq,row.branchId,row.nodeId,'',row.attemptSeq);
        db.prepare('INSERT INTO workflow_controls VALUES(?,?,?,?,?)').run(row.invocationId,row.branchId,row.nodeId,'',JSON.stringify({signal:'PASS',blackboardCommitId:id}));
        return id;
    }

    claimInvocation(invocation: string): boolean {
        const result=this.db.prepare(`UPDATE node_invocations AS i SET status='running'
            WHERE invocation_id=? AND status='queued' AND EXISTS (SELECT 1 FROM node_slots s
            WHERE s.branch_id=i.branch_id AND s.node_id=i.node_id AND s.scope_tag=i.scope_tag AND s.allocated_seq=i.attempt_seq)`).run(invocation);
        return !!result.changes;
    }

    releaseRevision(run: string, branch: string, invocation: string): boolean {
        return writeTransaction(this.db, () => {
            const record=this.db.prepare(`SELECT c.signal,a.applied FROM revision_approvals a JOIN workflow_controls c USING(invocation_id)
                WHERE a.invocation_id=? AND c.branch_id=?`).get(invocation,branch) as {signal:string;applied:number}|undefined;
            if (!record || record.applied) return !!record;
            const view=workflowView(this.db,run,branch), row=view.invocations.find(item=>item.invocationId===invocation);
            if (row?.status!=='running') return fail('STALE_INVOCATION');
            const route=routeWorkflowSignal(view,row,JSON.parse(record.signal),0,true);
            if (!route.allocation) return fail('INVALID_REVISION_EDGE');
            this.revise(row,route.allocation);
            this.db.prepare("UPDATE node_invocations SET status='completed',error_code=NULL WHERE invocation_id=?").run(invocation);
            this.db.prepare('UPDATE revision_approvals SET applied=1 WHERE invocation_id=?').run(invocation);
            return true;
        });
    }

    private checkSnapshot(run:string,branch:string,snapshot:string) {
        if (!this.db.prepare(`SELECT 1 FROM workflow_visible_snapshots JOIN chain_branches USING(branch_id) WHERE snapshot_id=? AND branch_id=? AND run_id=?`).get(snapshot,branch,run))
            return fail('SNAPSHOT_NOT_FOUND');
    }

    branches(run:string) {
        const rows=this.db.prepare('SELECT branch_id,parent_branch_id,fork_snapshot_id FROM chain_branches WHERE run_id=? ORDER BY rowid')
            .all(run) as {branch_id:string;parent_branch_id:string|null;fork_snapshot_id:string|null}[];
        return rows.map(r=>({rootRunId:run,runId:run,branchId:r.branch_id,...(r.parent_branch_id?{forkPoint:{
            branchId:r.parent_branch_id,snapshotId:r.fork_snapshot_id!}}:{})}));
    }

    forkWorkflow(op:string,run:string,branch:string,snapshot:string,target:string,actor:string) {
        return this.command(target,op,['fork',run,branch,snapshot,target],()=>{
            this.checkSnapshot(run,branch,snapshot);
            if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(target)) return fail('INVALID_BRANCH_ID');
            if (this.db.prepare('SELECT 1 FROM chain_branches WHERE branch_id=?').get(target)) return fail('BRANCH_ALREADY_EXISTS');
            const origin=workflowView(this.db,run,branch);
            const frozen=this.db.prepare(`SELECT plan,confirm_digest FROM snapshot_confirmations JOIN snapshot_plan_versions USING(confirm_digest)
                WHERE snapshot_id=? AND run_id=?`).get(snapshot,run) as {plan:string;confirm_digest:string}|undefined;
            this.db.prepare('INSERT INTO chain_branches(branch_id,run_id,parent_branch_id,fork_snapshot_id) VALUES(?,?,?,?)').run(target,run,branch,snapshot);
            this.db.prepare('INSERT INTO workflow_branch_plans VALUES(?,?,?)').run(target,frozen?.plan ?? JSON.stringify(origin.plan),frozen?.confirm_digest ?? origin.confirmDigest);
            const point=inheritWorkflowCut(this.db,this.board,branch,target,snapshot);
            const view=workflowView(this.db,run,target),next=readyWorkflowNodes(view);
            const resumeNode=point.signal==='REVISE'?point.revisionTarget:point.nodeId;
            const stage=view.plan.nodes.find(n=>n.nodeId===resumeNode);
            if (stage && stage.lifecycleMode!=='interactive' && (point.signal!=='PASS' || !next.length)) {
                next.length=0;
                const source=view.invocations.find(i=>i.invocationId===point.invocationId)!;
                next.push(allocateWorkflowNode(view,stage,[{...source,publishedSnapshotId:snapshot}]));
            }
            for (const allocation of next.filter((a,index)=>next.findIndex(b=>a.nodeId===b.nodeId)===index))
                this.schedule(run,target,{...allocation,status:'waiting_approval'});
            this.audit.record({runId:run,branchId:target},op,'fork',{actorId:actor,forkPoint:{branchId:branch,snapshotId:snapshot}});
            return {branchId:target};
        });
    }

    readSnapshot(run:string,branch:string,snapshot:string) {
        this.checkSnapshot(run,branch,snapshot);
        this.db.exec('BEGIN');
        try {return reviewWorkflowSnapshot(this.db,branch,snapshot);}
        finally {this.db.exec('ROLLBACK');}
    }

    readSource(run:string,branch:string,snapshot:string,sha:string,start:number,end:number) {
        this.checkSnapshot(run,branch,snapshot);
        if (end-start>=200) return fail('BLOB_LINE_RANGE');
        const entries=this.db.prepare('SELECT entry FROM blackboard_entries WHERE snapshot_id=?').all(snapshot) as {entry:string}[];
        if (!entries.some(r=>publicWorkflowEntry(this.db,r.entry).provenance.sourceBlobShas?.includes(sha)))
            return fail('BLOB_NOT_REFERENCED');
        return this.blobs.fetchBlobLines(snapshot,sha,start,end,true);
    }

    listRuns(after?:WorkflowRunCursor,rootsOnly=false,status?:WorkflowRunFilter,archived?:boolean) {
        if (after && (!Number.isSafeInteger(after.createdAt) || typeof after.runId!=='string' || typeof after.branchId!=='string'))
            return fail('INVALID_WORKFLOW_CURSOR');
        const sql=`SELECT run_id AS runId,branch_id AS branchId,clock.created_at AS createdAt,
            CASE WHEN p.branch_id IS NULL THEN r.title ELSE p.title END AS title,d.room_id AS roomId,
            coalesce(b.archived_at,d.archived_at) AS archivedAt,
            (d.room_id IS NULL OR EXISTS(SELECT 1 FROM chain_branches child WHERE child.parent_branch_id=b.branch_id)) AS hasChildren
            FROM chain_runs clock JOIN chain_runs_navigation r USING(run_id) JOIN chain_branches b USING(run_id)
            LEFT JOIN workflow_branch_plans_navigation p USING(branch_id)
            LEFT JOIN workflow_room_documents_navigation d ON d.room_id=(SELECT i.room_id FROM node_invocations i
                WHERE i.branch_id=b.branch_id AND i.room_id IS NOT NULL ORDER BY i.attempt_seq DESC LIMIT 1)
                AND coalesce(p.stages,r.stages)=1
                AND d.mode='interactive'`;
        const archivedExpr="coalesce(b.archived_at,d.archived_at)";
        const terms=["d.purged IS NULL",
            ...(archived===true ? [`${archivedExpr} IS NOT NULL`] : archived===false ? [`${archivedExpr} IS NULL`] : []),
            ...(rootsOnly?['b.parent_branch_id IS NULL']:[])];
        if (status!==undefined) terms.push(runStatusFilter(status));
        if (after) terms.push(rootsOnly?'(clock.created_at<? OR (clock.created_at=? AND (clock.run_id,b.branch_id)>(?,?)))':
            '(clock.created_at,clock.run_id,b.branch_id)<(?,?,?)');
        const rows=this.db.prepare(sql+' WHERE '+terms.join(' AND ')+(rootsOnly?' ORDER BY clock.created_at DESC,clock.run_id,b.branch_id':
            ' ORDER BY clock.created_at DESC,clock.run_id DESC,b.branch_id DESC')+' LIMIT 51')
            .all(...(after?[after.createdAt,...(rootsOnly?[after.createdAt]:[]),after.runId,after.branchId]:[])) as WorkflowRunSummary[];
        const runs=this.runProgress(rows.slice(0,50)).map(row=>({...row,archivedAt:row.archivedAt ?? undefined})),last=runs.at(-1);
        return {runs,next:rows.length>50 && last ? {createdAt:last.createdAt,runId:last.runId,branchId:last.branchId}:undefined};
    }

    archiveWorkflow(_op:string,run:string,branch:string,archived:boolean):void {
        writeTransaction(this.db,()=>{
            const exists=this.db.prepare('SELECT 1 FROM chain_branches WHERE run_id=? AND branch_id=?').get(run,branch);
            if (!exists) fail('WORKFLOW_BRANCH_NOT_FOUND');
            const at=archived ? Date.now() : null;
            this.db.prepare(`WITH RECURSIVE tree(branch_id) AS (
                SELECT branch_id FROM chain_branches WHERE run_id=? AND branch_id=?
                UNION ALL SELECT c.branch_id FROM chain_branches c JOIN tree t ON c.parent_branch_id=t.branch_id
            ) UPDATE chain_branches SET archived_at=? WHERE branch_id IN (SELECT branch_id FROM tree)`).run(run,branch,at);
        });
    }

    private runProgress(rows:WorkflowRunSummary[]):WorkflowRunSummary[] {
        if (!rows.length) return rows;
        const stages=this.db.prepare(`SELECT b.branch_id AS id,coalesce(p.stages,r.stages) AS total,
            sum(CASE WHEN i.status IN ('completed','partial_completed') THEN 1 ELSE 0 END) AS done,
            max(CASE i.status WHEN 'waiting_approval' THEN 6 WHEN 'paused_human' THEN 5 WHEN 'paused_auth' THEN 4
                WHEN 'running' THEN 3 WHEN 'queued' THEN 3 WHEN 'blocked' THEN 2 WHEN 'canceled' THEN 1 ELSE 0 END) AS activity
            FROM chain_branches b JOIN chain_runs_navigation r USING(run_id) LEFT JOIN workflow_branch_plans_navigation p USING(branch_id)
            LEFT JOIN node_slots n ON n.branch_id=b.branch_id AND n.node_id<>'$input' AND n.scope_tag=''
            LEFT JOIN node_invocations i ON i.branch_id=b.branch_id AND i.node_id=n.node_id AND i.scope_tag='' AND i.attempt_seq=n.allocated_seq
            WHERE b.branch_id IN (SELECT value FROM json_each(?)) GROUP BY b.branch_id`).all(JSON.stringify(rows.map(row=>row.branchId))) as
            Array<{id:string;total:number;done:number;activity:number}>;
        const byBranch=new Map(stages.map(stage=>[stage.id,stage]));
        const statuses=['pending','canceled','blocked','running','paused_auth','paused_human','waiting_approval'] as const;
        return rows.map(row=>{
            const stage=byBranch.get(row.branchId)!;
            return {...row,roomId:row.roomId ?? undefined,hasChildren:!!row.hasChildren,stageCount:stage.total,completedStages:stage.done,
                status:stage.done===stage.total?'completed':statuses[stage.activity]};
        });
    }

    externalReceipt(op:string) {
        return this.db.prepare('SELECT task_id AS taskId,settled,sha,body FROM external_deliveries WHERE op=?').get(op) as {taskId?:string;settled:number;sha?:string;body?:string}|undefined;
    }
    externalIntent(row:NodeInvocation,op:string,cap:number,cancel:boolean) {
        return writeTransaction(this.db,()=>{
            const saved=this.externalReceipt(op);
            if (saved || cancel) return saved;
            if (this.turnState(row.roomId!).status!=='running') return fail('STALE_INVOCATION');
            this.reserveBudget(op,row.rootRunId,cap);
            this.db.prepare('INSERT INTO external_deliveries(op,invocation_id) VALUES(?,?)').run(op,row.invocationId);
            this.audit.record(row,op+'-request','tool',{toolExchange:{name:'external_agent',input:{cap},output:{admitted:true}}});
            return {fresh:true};
        });
    }
    stageExternal(op:string,sha:string,body:string) {
        writeTransaction(this.db,()=>{
            if (!this.db.prepare('UPDATE external_deliveries SET sha=?,body=? WHERE op=? AND settled=0 AND (sha IS NULL OR sha=?)')
                .run(sha,body,op,sha).changes) return fail('EXTERNAL_RECEIPT_INVALID');
            this.blobs.attach(op,sha);
        });
    }
    trackExternal(op:string,task:string) {
        const accepted=this.db.prepare('UPDATE external_deliveries SET task_id=? WHERE op=? AND settled=0 AND (task_id IS NULL OR task_id=?)').run(task,op,task);
        if (!accepted.changes) return fail('EXTERNAL_RECEIPT_INVALID');
    }
    finishExternal(row:NodeInvocation,op:string,cap:number,result:{body?:string;sha?:string;code?:string}) {
        writeTransaction(this.db,()=>{
            if (!this.db.prepare('UPDATE external_deliveries SET settled=1 WHERE op=? AND invocation_id=? AND settled=0')
                .run(op,row.invocationId).changes) return;
            this.settleBudget(op+'-usage',op,cap);
            this.audit.record(row,op+'-receipt','tool',{toolExchange:{name:'external_agent',input:{},output:result}});
            const current=this.turnState(row.roomId!);
            if (current.status==='canceling' && result.code==='EXTERNAL_RECEIPT_UNKNOWN') {
                this.db.prepare("UPDATE node_invocations SET status='blocked',error_code=? WHERE invocation_id=?").run(result.code,row.invocationId);
                return;
            }
            if (current.status!=='running' || current.phaseId!==row.phaseId) return;
            // Roll back rejected publications to a savepoint while retaining the real remote receipt and charge.
            try {writeTransaction(this.db,()=>this.publishExternal(row,op,result));}
            catch (error) {this.rejectExternalPublication(row,error);}
        });
    }

    private rejectExternalPublication(row:NodeInvocation,error:unknown) {
        const code=error instanceof Error && 'code' in error ? error.code : undefined;
        if (code!=='WORKFLOW_INPUT_MISSING' && code!=='WORKFLOW_OUTPUT_INVALIDATED' &&
            code!=='WORKFLOW_SLOT_UNSATISFIED' && code!=='WORKFLOW_SLOT_UNRESOLVED') throw error;
        this.failTurn(row.invocationId,row.phaseId,code,false);
    }

    private publishExternal(row:NodeInvocation,op:string,result:{body?:string;sha?:string;code?:string}) {
        const sourceBlobShas=result.sha?[result.sha]:[];
        const entry:BlackboardEntry={entryId:op,kind:result.code?'open_question':'evidence',status:'active',title:row.nodeId,
            body:result.body ?? result.code!,citations:[],provenance:{nodeId:row.nodeId,invocationId:row.invocationId,
                runId:row.runId,branchId:row.branchId,attemptSeq:row.attemptSeq,authorId:'external_agent',authorType:'agent',
                createdAt:new Date().toISOString(),sourceBlobShas}};
        const {snapshotId}=this.publish(op,row,[entry],sourceBlobShas);
        this.submitControlSignal(op+'-control',row,result.code?{signal:'BLOCKED',blackboardCommitId:snapshotId,blockerReasonCode:result.code}:
            {signal:'PASS',blackboardCommitId:snapshotId});
    }

    confirmedPlan(revision:string) {
        const found=this.db.prepare('SELECT plan FROM snapshot_plan_versions WHERE confirm_digest=? UNION SELECT plan FROM chain_runs WHERE confirm_digest=? LIMIT 1')
            .get(revision,revision) as {plan:string}|undefined;
        if (!found) return fail('PLAYBOOK_REVISION_NOT_FOUND');
        return JSON.parse(found.plan) as SubPlanSpec;
    }
    acceptedSubplan(command:Extract<import('@nestos/app-contracts/services').RoomWorkflowCommand,{kind:'approveSubplan'}>) {
        const row=this.db.prepare('SELECT request_digest FROM operation_intents WHERE operation_id=?').get(command.operationId) as {request_digest:string}|undefined;
        if (row && row.request_digest!==digest(['subplan',command])) return fail('IDEMPOTENCY_MISMATCH');
        return !!row;
    }
    approveSubplan(command:Extract<import('@nestos/app-contracts/services').RoomWorkflowCommand,{kind:'approveSubplan'}>,child:SubPlanSpec,actorId:string) {
        const {runId,branchId,invocationId,snapshotId,operationId}=command;
        return this.command(branchId,operationId,['subplan',command],()=>{
            const view=workflowView(this.db,runId,branchId),row=view.invocations.find(i=>i.invocationId===invocationId);
            if (!row?.proposedPlan || row.status!=='waiting_approval' || row.reviewSnapshotId!==snapshotId ||
                view.confirmDigest!==command.expectedConfirmDigest) return fail('CHECKPOINT_CHANGED');
            const parent=view.plan.nodes.find(n=>n.nodeId===row.nodeId)!;
            const acceptance=this.acceptPublication(view.plan,row);
            if (acceptance.outcome!=='accepted') return fail('WORKFLOW_SLOT_UNRESOLVED');
            const plan=insertWorkflowSubplan(view.plan,parent,child,invocationId),confirm=digest([view.confirmDigest,command.confirmDigest,invocationId]);
            this.db.prepare('INSERT INTO workflow_branch_plans VALUES(?,?,?) ON CONFLICT(branch_id) DO UPDATE SET plan=excluded.plan,confirm_digest=excluded.confirm_digest')
                .run(branchId,JSON.stringify(plan),confirm);
            this.db.prepare("UPDATE node_invocations SET status='completed',error_code=NULL WHERE invocation_id=?").run(invocationId);
            for (const next of readyWorkflowNodes(workflowView(this.db,runId,branchId))) this.schedule(runId,branchId,next);
            this.audit.record(row,operationId,'plan_revision',{actorId,confirmDigest:confirm,acceptance});
            return {invocationId,confirmDigest:confirm};
        });
    }

    acceptedRevision(command:RevisionApproval) {
        const row=this.db.prepare('SELECT request_digest FROM operation_intents WHERE operation_id=?').get(command.operationId) as
            {request_digest:string}|undefined;
        if (row && row.request_digest!==digest(['revise-plan',command])) return fail('IDEMPOTENCY_MISMATCH');
        return !!row;
    }

    approveRevision(command:RevisionApproval,plan:SubPlanSpec,actorId:string) {
        return this.command(command.branchId,command.operationId,['revise-plan',command],()=>{
            const {runId,branchId,invocationId,confirmDigest,snapshotId}=command,view=workflowView(this.db,runId,branchId);
            checkRevision(view,invocationId,command.planRevision!);
            const row=view.invocations.find(item=>item.invocationId===invocationId)!;
            if (row.reviewSnapshotId!==snapshotId) return fail('SNAPSHOT_CHANGED');
            if (Date.now()>=Math.min(view.createdAt+plan.policy.wallClockTimeoutMs,row.statusSince!+plan.policy.approvalTimeoutMs))
                return fail('CHECKPOINT_CHANGED');
            this.db.prepare(`INSERT INTO workflow_branch_plans VALUES(?,?,?) ON CONFLICT(branch_id)
                DO UPDATE SET plan=excluded.plan,confirm_digest=excluded.confirm_digest`).run(branchId,JSON.stringify(plan),confirmDigest);
            this.db.prepare(`UPDATE node_invocations SET status='queued',
                error_code=CASE WHEN error_code='CRITICAL_BLOCKER' THEN NULL ELSE error_code END WHERE invocation_id=?`).run(invocationId);
            this.audit.record(row,command.operationId,'plan_revision',{actorId,planRevision:command.planRevision,confirmDigest});
            return {invocationId,confirmDigest};
        });
    }

    readWorkflow(runId: string, branchId: string) {
        this.db.exec('BEGIN');
        try {return workflowView(this.db,runId,branchId);}
        finally {this.db.exec('ROLLBACK');}
    }

    private revise(sender:NodeInvocation,next:WorkflowAllocation) {
        if (!mergePendingRevision(this.db,sender,next)) this.schedule(sender.runId,sender.branchId,next);
    }

    private signalSender(view:ReturnType<typeof workflowView>,identity:InvocationIdentity,control:ControlPlaneSignal) {
        const {branchId,invocationId,nodeId}=identity;
        const sender=view.invocations.find(row=>row.invocationId===invocationId && row.nodeId===nodeId);
        if (sender?.status!=='running' || sender.attemptSeq!==identity.attemptSeq || sender.phaseId!==identity.phaseId)
            return fail('STALE_INVOCATION');
        const slot=this.db.prepare(`SELECT 1 FROM node_slots WHERE branch_id=? AND node_id=? AND scope_tag=?
            AND allocated_seq=? AND published_seq=? AND head=?`).get(branchId,nodeId,sender.scopeTag ?? '',
            sender.attemptSeq,sender.attemptSeq,control.blackboardCommitId);
        if (!slot || sender.publishedSnapshotId!==control.blackboardCommitId) return fail('CONTROL_SNAPSHOT_MISMATCH');
        if (sender.scopeTag && !['PASS','BLOCKED'].includes(control.signal)) return fail('INVALID_SCOPED_SIGNAL');
        return sender;
    }

    private acceptPublication(plan:SubPlanSpec,sender:NodeInvocation) {
        const node=plan.nodes.find(n=>n.nodeId===sender.nodeId) ?? fail('INVALID_WORKFLOW_NODE');
        const entries=reviewWorkflowSnapshot(this.db,sender.branchId,sender.publishedSnapshotId!).entries;
        const visible=this.board.read(sender.invocationId).map(row=>row.entry);
        const inputs=new Map(visible.map(entry=>[entry.entryId,entry]));
        for (const entry of entries) inputs.set(entry.entryId,entry);
        for (const entry of entries) {
            if (entry.status!=='active') return fail('WORKFLOW_OUTPUT_INVALIDATED');
            for (const id of entry.citations) {
                const input=inputs.get(id) ?? fail('ENTRY_NOT_IN_VIEW');
                if (input.status!=='active') return fail('WORKFLOW_OUTPUT_INVALIDATED');
            }
        }
        return validateWorkflowAcceptance(node,sender,entries,visible);
    }

    private expandApproved(op:string,view:ReturnType<typeof workflowView>,sender:NodeInvocation,subplan:SubPlanSpec) {
        const parent=view.plan.nodes.find(n=>n.nodeId===sender.nodeId)!;
        const plan=insertWorkflowSubplan(view.plan,parent,subplan,sender.invocationId);
        const confirm=digest([view.confirmDigest,op,plan]);
        branchPlan(this.db,sender.branchId,plan,confirm);
        this.audit.record(sender,op+'-expand','plan_revision',{confirmDigest:confirm});
    }

    submitControlSignal(operationId: string, identity: InvocationIdentity, control: ControlPlaneSignal) {
        return this.mutate(operationId,['signal',identity,control], () => {
            const {runId,branchId,invocationId,nodeId} = identity;
            const view = workflowView(this.db,runId,branchId);
            const sender=this.signalSender(view,identity,control);
            const accepting=control.signal==='PASS' || control.signal==='PROPOSE_SUBPLAN';
            const acceptance=accepting?this.acceptPublication(view.plan,sender):undefined;
            const target = control.signal==='REVISE' ? control.targetNodeId : '';
            const prior = this.db.prepare('SELECT count(*) AS total FROM workflow_controls WHERE branch_id=? AND node_id=? AND target_node=?')
                .get(branchId,nodeId,target) as {total:number};
            const merging=!!target && !view.plan.nodes.find(n=>n.nodeId===target)?.checkpointBeforeStart
                && !!pendingRevision(this.db,sender,target);
            const route = routeWorkflowSignal(view,sender,control,prior.total,merging);
            if (acceptance?.outcome==='partial') {
                if (control.signal!=='PASS') return fail('WORKFLOW_SLOT_UNRESOLVED');
                route.status='partial_completed';
            }
            this.db.prepare('INSERT INTO workflow_controls VALUES (?,?,?,?,?)').run(invocationId,branchId,nodeId,target,JSON.stringify(control));
            this.db.prepare('UPDATE node_invocations SET status=?,error_code=? WHERE invocation_id=?').run(route.status,route.code==='SUBPLAN_PREAPPROVED'?null:route.code ?? null,invocationId);
            if (route.code==='SUBPLAN_PREAPPROVED' && control.signal==='PROPOSE_SUBPLAN')
                this.expandApproved(operationId,view,sender,control.subPlanDraft);
            if (route.allocation) this.revise(sender,route.allocation);
            if ((route.status==='completed' || route.status==='partial_completed') && !sender.scopeTag) {
                const next = readyWorkflowNodes(workflowView(this.db,runId,branchId));
                for (const node of next) this.schedule(runId,branchId,node);
                if (!next.length) this.finishCard(branchId,control.blackboardCommitId);
            }
            const workflowEvent=this.events.blocker(operationId,view,sender,control);
            this.audit.record(sender,operationId,'control',{controlSignal:control,acceptance,workflowEvent});
            return {operationId,snapshotId:control.blackboardCommitId};
        });
    }

    transition(operationId: string, invocationId: string, from: NodeStatus, to: NodeStatus, code?: string) {
        return this.mutate(operationId,['transition',invocationId,from,to,code], () => {
            if (!canTransitionRoomNode(from,to)) return fail('ILLEGAL_NODE_TRANSITION');
            const resume=to==='paused_auth' ? (from==='running' ? 'queued' : from) : null;
            const next = this.db.prepare('UPDATE node_invocations SET status=?,resume_after_auth=?,error_code=? WHERE invocation_id=? AND status=?')
                .run(to,resume,code ?? null,invocationId,from);
            if (!next.changes) return fail('INVOCATION_STATE_CHANGED');
            return {invocationId,status:to};
        });
    }

    commitBlackboardSnapshot(operationId: string, invocation: Pick<NodeInvocation,'invocationId'|'attemptSeq'|'phaseId'>,
        entries: readonly BlackboardEntry[], blobDigests: readonly string[]) {
        return this.mutate(operationId,['commit',invocation,entries,blobDigests], () => {
            return this.publish(operationId,invocation,entries,blobDigests);
        });
    }

    private publish(operationId: string, invocation: Pick<NodeInvocation,'invocationId'|'attemptSeq'|'phaseId'>,
        entries: readonly BlackboardEntry[], blobDigests: readonly string[],trustedDiscussion=false) {
        const {invocationId,attemptSeq} = invocation;
        const row = this.db.prepare(`SELECT i.*,b.run_id FROM node_invocations i JOIN chain_branches b USING(branch_id)
            WHERE invocation_id=? AND attempt_seq=? AND status='running' AND phase IS ? AND published_snapshot IS NULL`).get(invocationId,attemptSeq,invocation.phaseId ?? null) as
            {branch_id:string;node_id:string;scope_tag:string;run_id:string;pinned_snapshots:string} | undefined;
        if (!row) return fail('STALE_INVOCATION');
        const snapshotId = randomUUID();
        const overrides=this.db.prepare('SELECT snapshot_id FROM visible_workflow_overrides WHERE branch_id=? ORDER BY sequence').all(row.branch_id) as {snapshot_id:string}[];
        const supplements=this.db.prepare(`SELECT x.snapshot_id FROM workflow_supplements x JOIN node_invocations i USING(invocation_id)
            LEFT JOIN workflow_room_documents d USING(room_id) WHERE x.invocation_id=? AND
            (x.room_branch_id IS NULL OR x.room_branch_id=coalesce(json_extract(d.document,'$.room.activeBranchId'),'main'))`).all(invocationId) as {snapshot_id:string}[];
        const parents=new Set<string>([...JSON.parse(row.pinned_snapshots),...[...overrides,...supplements].map(o=>o.snapshot_id)]);
        this.db.prepare('INSERT INTO blackboard_snapshots VALUES (?,?,?,?)').run(snapshotId,invocationId,JSON.stringify([...parents]),Date.now());
        const publish = this.db.prepare(`UPDATE node_slots SET head=?,published_seq=? WHERE branch_id=? AND node_id=? AND scope_tag=?
            AND allocated_seq=? AND published_seq<=?`).run(snapshotId,attemptSeq,row.branch_id,row.node_id,row.scope_tag,attemptSeq,attemptSeq);
        if (!publish.changes) return fail('STALE_INVOCATION');
        this.db.prepare('UPDATE node_invocations SET published_snapshot=? WHERE invocation_id=?').run(snapshotId,invocationId);
        for (const entry of entries) {
            if (!trustedDiscussion && (entry.kind === 'human_override' || entry.provenance.authorType === 'human')) return fail('HUMAN_AUTHORITY_REQUIRED');
            this.board.checkCitations(row.branch_id,entry.citations);
            const p = entry.provenance;
            if (p.invocationId !== invocationId || p.attemptSeq !== attemptSeq || p.branchId !== row.branch_id ||
                p.nodeId !== row.node_id || p.runId !== row.run_id) return fail('ENTRY_PROVENANCE_MISMATCH');
            this.db.prepare('INSERT INTO blackboard_entries VALUES (?,?,?)').run(snapshotId,entry.entryId,JSON.stringify(entry));
        }
        for (const blob of blobDigests) this.blobs.attach(snapshotId,blob);
        return {operationId,snapshotId};
    }

    publishDrafts(op: string, sender: InvocationIdentity, author: string, drafts: readonly AgentBoardDraft[], blobs: readonly string[]) {
        return this.mutate(op,['publishDrafts',sender,author,drafts,blobs], () => {
            const view = new Map(this.board.read(sender.invocationId).map(row => [row.entry.entryId,row.entry]));
            const local=localDraftReferences(drafts,view);
            for (const row of drafts) {
                const previous=view.get(row.entryId);
                if (previous && (previous.provenance.nodeId!==sender.nodeId
                    || previous.kind!==row.kind || previous.status==='invalidated')) return fail('DUPLICATE_ENTRY_ID');
                const foreign=this.db.prepare(`SELECT 1 FROM blackboard_entries e JOIN visible_workflow_boards s USING(snapshot_id)
                    WHERE s.branch_id=? AND e.entry_id=? AND s.node_id!=? LIMIT 1`)
                    .get(sender.branchId,row.entryId,sender.nodeId);
                if (foreign) return fail('DUPLICATE_ENTRY_ID');
                for (const range of row.citationLines ?? []) {
                    if (!row.citations.includes(range.entryId) || !view.get(range.entryId)?.provenance.sourceBlobShas?.includes(range.blobSha)
                        || range.endLine-range.startLine>=200) return fail('CITATION_SOURCE_MISMATCH');
                    this.readLines(sender.invocationId,range.blobSha,range.startLine,range.endLine);
                }
                for (const id of row.citations) {
                    if (local.has(id) && !view.has(id)) continue;
                    if (!view.has(id)) return fail('ENTRY_NOT_IN_VIEW');
                    if (view.get(id)?.kind==='evidence' && !this.db.prepare('SELECT 1 FROM verified_entries WHERE invocation_id=? AND entry_id=?')
                        .get(sender.invocationId,id)) return fail('EVIDENCE_NOT_VERIFIED');
                }
            }
            const provenance = {...sender,authorId:author,authorType:'agent' as const,createdAt:new Date().toISOString()};
            const scope=(this.db.prepare('SELECT scope_tag FROM node_invocations WHERE invocation_id=?').get(sender.invocationId) as {scope_tag:string}).scope_tag;
            const entries = drafts.map(row => ({...row,...(scope?{scopeTag:scope,entryId:digest([sender.nodeId,scope,row.entryId]),citations:row.citations.map(id=>!view.has(id) && local.has(id)?digest([sender.nodeId,scope,id]):id)}:{}),status:'active' as const,provenance}));
            const interactive=this.db.prepare(`SELECT 1 FROM workflow_room_documents d JOIN node_invocations i USING(room_id)
                WHERE i.invocation_id=? AND json_extract(d.document,'$.room.lifecycleMode')='interactive'`).get(sender.invocationId);
            return interactive?this.publishLiveBoard(op,sender,entries):this.publish(op,sender,entries,[]);
        });
    }

    private publishLiveBoard(operationId:string,sender:InvocationIdentity,entries:BlackboardEntry[]) {
        const current=this.db.prepare(`SELECT pinned_snapshots,published_snapshot FROM node_invocations
            WHERE invocation_id=? AND status='running' AND phase IS ? AND attempt_seq=?`)
            .get(sender.invocationId,sender.phaseId ?? null,sender.attemptSeq) as {pinned_snapshots:string;published_snapshot:string|null}|undefined;
        if (!current || current.published_snapshot) return fail('STALE_INVOCATION');
        this.board.checkCitations(sender.branchId,entries.flatMap(e=>e.citations));
        const snapshotId=randomUUID();
        this.db.prepare('INSERT INTO blackboard_snapshots VALUES (?,?,?,?)').run(snapshotId,sender.invocationId,current.pinned_snapshots,Date.now());
        for (const entry of entries)
            this.db.prepare('INSERT INTO blackboard_entries VALUES (?,?,?)').run(snapshotId,entry.entryId,JSON.stringify(entry));
        this.db.prepare(`INSERT INTO workflow_supplements(snapshot_id,invocation_id,room_branch_id)
            SELECT ?,i.invocation_id,coalesce(json_extract(d.document,'$.room.activeBranchId'),'main')
            FROM node_invocations i JOIN workflow_room_documents d USING(room_id) WHERE i.invocation_id=?`).run(snapshotId,sender.invocationId);
        const summary=entries.filter(entry=>entry.kind==='decision' || entry.kind==='claim').map(entry=>entry.title+' · '+entry.body).join('\n');
        this.updateDiscussionCard(sender.branchId,summary);
        return {operationId,snapshotId};
    }

    verifyEntries(invocation: string, ids: readonly string[]) {
        return writeTransaction(this.db, () => {
            const view = new Map(this.board.read(invocation).map(row => [row.entry.entryId,row]));
            return ids.map(id => {
                const row = view.get(id) ?? fail('ENTRY_NOT_IN_VIEW');
                if (!row.invalidation) this.db.prepare('INSERT OR IGNORE INTO verified_entries VALUES (?,?)').run(invocation,id);
                return row;
            });
        });
    }

    readLines(invocation: string, sha: string, start: number, end: number, shortPage=false) {
        const visible=this.board.read(invocation).map(row=>row.entry);
        const owner=sourceOwner(this.db,invocation,sha,visible) ?? fail('BLOB_NOT_REFERENCED');
        return this.blobs.fetchBlobLines(owner,sha,start,end,shortPage);
    }

    async prepareExchange(round: string, input: WorkflowModelInput, invocation:string, allowRequote=false): Promise<WorkflowModelInput> {
        const owner=round+'-input', request=['prepare',input.sessionId,input.roundId];
        const existing=this.db.prepare('SELECT receipt,request_digest FROM operation_intents WHERE operation_id=?').get(owner) as
            {receipt:string;request_digest:string}|undefined;
        if (existing) {
            if (existing.request_digest!==digest(request)) return fail('IDEMPOTENCY_MISMATCH');
            const previous=JSON.parse(existing.receipt) as string;
            const frozen=this.replay.read<WorkflowModelInput>(owner,previous);
            if (allowRequote && input.maxTokens!==undefined && frozen.maxTokens!==undefined && input.maxTokens<frozen.maxTokens &&
                !this.db.prepare('SELECT 1 FROM budget_reservations WHERE op=?').get(round))
                return this.requoteExchange(round,owner,previous,invocation,{...frozen,maxTokens:input.maxTokens});
            return frozen;
        }
        const sha=await this.blobs.write(this.audit.encrypt(owner,input));
        const selected=this.mutate(owner,request,()=>{
            this.replay.attach(owner,sha,invocation);
            return sha;
        });
        return this.replay.read<WorkflowModelInput>(owner,selected);
    }

    private async requoteExchange(round:string,owner:string,previous:string,invocation:string,input:WorkflowModelInput) {
        const sha=await this.blobs.write(this.audit.encrypt(owner,input));
        const selected=writeTransaction(this.db,()=>{
            const update=this.db.prepare(`UPDATE operation_intents SET receipt=json_quote(?)
                WHERE operation_id=? AND receipt=json_quote(?) AND NOT EXISTS (SELECT 1 FROM budget_reservations WHERE op=?)`)
                .run(sha,owner,previous,round);
            if (update.changes) {
                this.replay.attach(owner,sha,invocation);
                this.db.prepare('DELETE FROM blob_refs WHERE owner_id=? AND digest=?').run(owner,previous);
                return sha;
            }
            const current=this.db.prepare('SELECT receipt FROM operation_intents WHERE operation_id=?').get(owner) as {receipt:string};
            return JSON.parse(current.receipt) as string;
        });
        return this.replay.read<WorkflowModelInput>(owner,selected);
    }

    exchanges(invocation: string, phase=invocation): WorkflowExchange[] {
        const rows=this.db.prepare('SELECT sequence,exchange,pending FROM workflow_exchanges WHERE invocation_id=? AND phase=? ORDER BY sequence')
            .all(invocation,phase) as {sequence:number;exchange:string;pending:Uint8Array|null}[];
        return rows.map(row=>{
            const owner=phase+'-exchange-'+row.sequence;
            return row.pending ? this.audit.decrypt(owner,row.pending) as WorkflowExchange : this.replay.read<WorkflowExchange>(owner,row.exchange);
        });
    }

    async appendExchange(invocation:string,phase:string,index:number,apply:()=>WorkflowExchange) {
        const owner=phase+'-exchange-'+index;
        const pending=writeTransaction(this.db,()=>{
            const existing=this.db.prepare('SELECT pending FROM workflow_exchanges WHERE invocation_id=? AND phase=? AND sequence=?')
                .get(invocation,phase,index) as {pending:Uint8Array|null}|undefined;
            if (existing) return existing.pending;
            const result=apply();
            if (Buffer.byteLength(JSON.stringify(result))>2*1024*1024) return fail('BLOB_TOO_LARGE');
            const bytes=this.audit.encrypt(owner,result);
            this.db.prepare('INSERT INTO workflow_exchanges VALUES (?,?,?, ?,?)').run(invocation,phase,index,'',bytes);
            return bytes;
        });
        if (pending) await this.publishExchange(invocation,phase,index,pending);
    }

    private async publishExchange(invocation:string,phase:string,index:number,pending:Uint8Array) {
        const owner=phase+'-exchange-'+index;
        const sha=await this.blobs.write(pending);
        writeTransaction(this.db,()=>{
            this.replay.attach(owner,sha,invocation);
            this.db.prepare('UPDATE workflow_exchanges SET pending=NULL,exchange=? WHERE invocation_id=? AND phase=? AND sequence=?')
                .run(sha,invocation,phase,index);
        });
    }

    private async recoverExchanges() {
        const select=this.db.prepare('SELECT invocation_id,phase,sequence,pending FROM workflow_exchanges WHERE pending IS NOT NULL LIMIT 1');
        for (;;) {
            const row=select.get() as {invocation_id:string;phase:string;sequence:number;pending:Uint8Array}|undefined;
            if (!row) return;
            await this.publishExchange(row.invocation_id,row.phase,row.sequence,row.pending);
        }
    }

    turnState(roomId:string) {
        const state=this.db.prepare(`SELECT i.invocation_id AS invocationId,i.branch_id AS branchId,i.node_id AS nodeId,
            i.attempt_seq AS attemptSeq,i.phase AS phaseId,i.status,r.run_id AS runId,r.root_run_id AS rootRunId,
            CASE WHEN json_extract(d.document,'$.room.lifecycleMode')='interactive' THEN 9007199254740991
            ELSE coalesce(r.execution_started_at,r.created_at)+json_extract(r.plan,'$.policy.wallClockTimeoutMs') END AS deadline FROM node_invocations i
            JOIN chain_branches b USING(branch_id) JOIN chain_runs r USING(run_id)
            LEFT JOIN workflow_room_documents d USING(room_id) WHERE i.room_id=?`).get(roomId) as
            (InvocationIdentity & {phaseId:string|null;rootRunId:string;status:NodeStatus;deadline:number})|undefined;
        if (!state) return fail('WORKFLOW_INVOCATION_NOT_FOUND');
        return {...state,phaseId:state.phaseId ?? undefined};
    }

    hasLegacyRoomBudget(invocation:string) {
        return !!this.db.prepare('SELECT 1 FROM budget_reservations WHERE op=? AND settled=0').get(invocation+'-room');
    }

    pendingHandoffs(branch:string) {
        return this.db.prepare(`SELECT b.op,b.amount,b.phase,b.invocation_id AS invocationId FROM budget_reservations b
            JOIN node_invocations i USING(invocation_id) WHERE i.branch_id=? AND b.settled=0 AND b.op NOT LIKE 'model-%' AND
            (b.phase!=COALESCE(i.phase,i.invocation_id) OR i.status NOT IN ('queued','running'))`).all(branch) as
            {op:string;amount:number;phase:string;invocationId:string}[];
    }

    availableBudget(op:string,run:string,peers:readonly string[] = [],purpose:'ordinary'|'handoff'='ordinary') {
        const row=this.db.prepare(`SELECT token_limit-spent-
            CASE WHEN ?='handoff' THEN 0 ELSE coalesce(json_extract(plan,'$.policy.handoffReserveTokens'),0) END AS remaining,reserved,
            (SELECT amount FROM budget_reservations WHERE root_run_id=? AND op=?) AS own
            FROM budget_ledger l JOIN chain_runs r ON r.run_id=l.root_run_id WHERE l.root_run_id=?`)
            .get(purpose,run,op,run) as {remaining:number;reserved:number;own:number|null};
        const peersWaiting=row.own===null && peers.length ? this.db.prepare(`SELECT count(*) AS count FROM json_each(?) peer
            WHERE NOT EXISTS (SELECT 1 FROM budget_reservations WHERE root_run_id=? AND settled=0
                AND op IN (peer.value,peer.value || '-reply'))`).get(JSON.stringify(peers),run) as {count:number} : undefined;
        return {available:row.own ?? Math.max(0,row.remaining-row.reserved),waiting:row.own===null && row.reserved>0 && row.remaining>0,
            waitingPeers:peersWaiting?.count,reservation:row.own ?? undefined};
    }

    reserveBudget(op:string,run:string,tokens:number,sender?:InvocationIdentity,waitForReservations=false,purpose:'ordinary'|'handoff'='ordinary') {
        if (!Number.isSafeInteger(tokens) || tokens<=0) return fail('INVALID_BUDGET');
        return this.mutate(op,['reserve',run,tokens], () => {
            // The root plan protects the same closing allowance across all forks and concurrent workers.
            const result=this.db.prepare(`UPDATE budget_ledger SET reserved=reserved+?
                WHERE root_run_id=? AND token_limit-spent-reserved-
                    CASE WHEN ?='handoff' THEN 0 ELSE coalesce(
                        (SELECT json_extract(plan,'$.policy.handoffReserveTokens') FROM chain_runs WHERE run_id=?),0)
                    END>=?`).run(tokens,run,purpose,run,tokens);
            if (!result.changes) {
                const {available,waiting}=this.availableBudget(op,run,[],purpose);
                return fail(waitForReservations && (available>0 || waiting)?'WORKFLOW_RATE_QUEUED':'BUDGET_EXCEEDED');
            }
            this.db.prepare('INSERT INTO budget_reservations(op,root_run_id,amount,invocation_id,phase) VALUES (?,?,?,?,?)')
                .run(op,run,tokens,sender?.invocationId ?? null,sender?.phaseId ?? sender?.invocationId ?? null);
            return {reserved:tokens};
        });
    }

    settleBudget(op: string, reservation: string, used: number) {
        if (!Number.isSafeInteger(used) || used<0) return fail('INVALID_BUDGET');
        return this.mutate(op,['settle',reservation,used], () => {
            const row=this.db.prepare('UPDATE budget_reservations SET settled=1 WHERE op=? AND settled=0 RETURNING amount,root_run_id')
                .get(reservation) as {amount:number;root_run_id:string} | undefined;
            if (!row) return fail('RESERVATION_NOT_OPEN');
            const balance=this.db.prepare(`UPDATE budget_ledger SET reserved=reserved-?,spent=spent+?,
                over_reservation=over_reservation+? WHERE root_run_id=? RETURNING spent>=token_limit AS exhausted`)
                .get(row.amount,used,Math.max(0,used-row.amount),row.root_run_id) as {exhausted:number};
            if (balance.exhausted) this.withdrawWaiters(row.root_run_id);
            return {used};
        });
    }

    private withdrawWaiters(root:string) {
        const rows=this.db.prepare(`SELECT i.invocation_id FROM node_invocations i JOIN chain_branches USING(branch_id)
            JOIN chain_runs USING(run_id) WHERE root_run_id=? AND i.status IN ('queued','running','blocked')`).all(root) as {invocation_id:string}[];
        for (const row of rows) this.limits.withdraw(this.projectId,row.invocation_id);
    }

    protect(op:string, run:string, branch:string, invocation:string, action:'pauseRunningNode'|'resumeAuth') {
        return this.command(branch,op,[action,run,branch,invocation],()=>{
            const view=workflowView(this.db,run,branch), row=view.invocations.find(item=>item.invocationId===invocation);
            if (!row) return fail('WORKFLOW_INVOCATION_NOT_FOUND');
            if (action==='pauseRunningNode' && row.status==='running' && view.plan.nodes.find(n=>n.nodeId===row.nodeId)?.executor.nodeKind==='swarm_room')
                this.db.prepare("UPDATE node_invocations SET status='paused_human' WHERE invocation_id=?").run(invocation);
            else if (action==='resumeAuth' && row.status==='paused_auth' && row.resumeAfterAuth)
                this.db.prepare(`UPDATE node_invocations SET status=resume_after_auth,resume_after_auth=NULL,
                    recovery_id=?,error_code=NULL WHERE invocation_id=?`).run(op,invocation);
            else return fail('INVOCATION_STATE_CHANGED');
            return {invocationId:invocation};
        });
    }

    failTurn(invocation:string,phase:string|undefined,code:string,suspend:boolean) {
        return !!this.db.prepare(`UPDATE node_invocations SET status=?,resume_after_auth=?,error_code=?
            WHERE invocation_id=? AND phase IS ? AND status IN ('queued','running')`)
            .run(suspend?'paused_auth':'blocked',suspend?'queued':null,code,invocation,phase ?? null).changes;
    }

    recoverFailedTurn(invocation:string,phase:string|undefined):boolean {
        return !!this.db.prepare(`UPDATE node_invocations SET phase=recovery_id,recovery_id=NULL
            WHERE invocation_id=? AND status='running' AND phase IS ? AND recovery_id IS NOT NULL`)
            .run(invocation,phase ?? null).changes;
    }

    steer(op:string, run:string, branch:string, invocation:string, author:string, edits:readonly HumanBoardEdit[]) {
        return this.command(branch,op,['steer',run,branch,invocation,author,edits],()=>{
            const view=workflowView(this.db,run,branch), row=view.invocations.find(item=>item.invocationId===invocation);
            if (row?.status!=='paused_human') return fail('WORKFLOW_NOT_PAUSED');
            const receipt=this.board.override(invocation,undefined,author,edits);
            const affected=[...edits.flatMap(edit=>edit.supersedes),...receipt.disputedEntryIds];
            const workflowEvent=this.events.override(op,row,receipt.snapshotId,affected);
            this.audit.record(row,op,'human_edit',{actorId:author,humanEdits:edits,workflowEvent});
            this.db.prepare('UPDATE node_invocations SET phase=?,recovery_id=NULL,published_snapshot=NULL WHERE invocation_id=?').run(op,invocation);
            return receipt;
        });
    }

    expire(run:string,branch:string,now=Date.now()) {
        const timing=this.db.prepare(`SELECT coalesce(execution_started_at,created_at)+json_extract(plan,'$.policy.wallClockTimeoutMs') AS end,
            json_extract(plan,'$.policy.approvalTimeoutMs') AS approval FROM chain_runs JOIN chain_branches USING(run_id)
            WHERE run_id=? AND branch_id=?`).get(run,branch) as {end:number;approval:number}|undefined;
        if (!timing) return fail('WORKFLOW_BRANCH_SCOPE');
        const {end,approval}=timing;
        this.db.prepare(`UPDATE node_invocations SET status=CASE WHEN EXISTS(SELECT 1 FROM external_deliveries e WHERE e.invocation_id=node_invocations.invocation_id AND e.settled=0)
                THEN 'canceling' ELSE 'blocked' END,error_code=CASE WHEN ? >= ? THEN 'WORKFLOW_TIMEOUT'
                ELSE 'APPROVAL_EXPIRED' END WHERE branch_id=? AND status NOT IN ('completed','partial_completed','blocked','canceling','canceled')
                AND NOT EXISTS (SELECT 1 FROM workflow_room_documents d WHERE d.room_id=node_invocations.room_id
                    AND json_extract(d.document,'$.room.lifecycleMode')='interactive')
                AND (? >= ? OR ((status='waiting_approval' OR resume_after_auth='waiting_approval') AND state_at+?<=?))`)
            .run(now,end,branch,now,end,approval,now);
    }

    private subject(invocation:string) {
        return this.db.prepare(`SELECT b.run_id AS runId,i.branch_id AS branchId,i.node_id AS nodeId FROM node_invocations i
            JOIN chain_branches b USING(branch_id) WHERE invocation_id=?`).get(invocation) as {runId:string;branchId:string;nodeId:string};
    }

    applyHumanOverride(operationId: string, invocationId: string, expectedSnapshot: string, authorId: string, edits: readonly HumanBoardEdit[]) {
        return this.mutate(operationId,['override',invocationId,expectedSnapshot,authorId,edits], () => {
            const before=this.db.prepare('SELECT error_code FROM node_invocations WHERE invocation_id=?').get(invocationId) as {error_code:string}|undefined;
            const result=this.board.override(invocationId,expectedSnapshot,authorId,edits);
            if (before?.error_code==='REDUCER_CONFLICT') {
                if (this.board.read(invocationId).some(r=>r.entry.status==='disputed')) return fail('UNRESOLVED_REDUCER_CONFLICT');
                this.db.prepare('UPDATE node_invocations SET error_code=NULL WHERE invocation_id=?').run(invocationId);
            }
            this.approveRevisionIfHeld(invocationId);
            const {runId,branchId,nodeId}=this.subject(invocationId);
            this.wakes.enqueue(operationId,branchId);
            const subject={runId,branchId,nodeId,invocationId};
            const affected=[...edits.flatMap(edit=>edit.supersedes),...result.disputedEntryIds];
            const workflowEvent=this.events.override(operationId,subject,result.snapshotId,affected);
            this.audit.record(subject,operationId,'human_edit',{actorId:authorId,humanEdits:edits,workflowEvent});
            return result;
        });
    }

    deductBudget(operationId: string, rootRunId: string, tokens: number) {
        if (!Number.isSafeInteger(tokens) || tokens < 0) return fail('INVALID_BUDGET');
        return this.mutate(operationId,['budget',rootRunId,tokens], () => {
            const row = this.db.prepare(`UPDATE budget_ledger SET spent=spent+? WHERE root_run_id=?
                AND token_limit-spent-reserved>=? RETURNING spent`).get(tokens,rootRunId,tokens) as {spent:number} | undefined;
            if (!row) return fail('BUDGET_EXCEEDED');
            return {rootRunId,spent:row.spent};
        });
    }
}
