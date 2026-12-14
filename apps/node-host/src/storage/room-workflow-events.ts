import {randomUUID} from 'node:crypto';
import {criticalBlockerActions,type RoutingView} from '@nestos/app-core';
import type {ControlPlaneSignal,NodeInvocation,WorkflowEvent,WorkflowInterruption} from '@nestos/app-contracts/services';
import type {WorkflowBlackboard} from './room-workflow-board';
import type {WorkflowDatabase} from './room-workflow-schema';
import {reviewWorkflowSnapshot} from './room-workflow-view';

type Sender=Pick<NodeInvocation,'runId'|'branchId'|'nodeId'|'invocationId'>;
function fail(code:string):never {throw Object.assign(new Error(code),{code});}

/** This journal and the state changes it describes share the owning command transaction. */
export class WorkflowEvents {
    constructor(private readonly db:WorkflowDatabase,private readonly board:WorkflowBlackboard) {
        db.exec(`CREATE TABLE IF NOT EXISTS workflow_events (
            branch_id TEXT NOT NULL REFERENCES chain_branches,
            sequence INTEGER NOT NULL,
            operation_id TEXT NOT NULL UNIQUE REFERENCES operation_intents,
            event TEXT NOT NULL,
            PRIMARY KEY(branch_id,sequence)
        ) STRICT`);
    }

    list(run:string,branch:string,after=0,limit=100) {
        if (!Number.isSafeInteger(after) || after<0 || !Number.isSafeInteger(limit) || limit<1 || limit>100)
            return fail('INVALID_WORKFLOW_EVENT_PAGE');
        const rows=this.db.prepare(`SELECT e.event FROM workflow_events e JOIN chain_branches b USING(branch_id)
            WHERE b.run_id=? AND e.branch_id=? AND e.sequence>? ORDER BY e.sequence LIMIT ?`)
            .all(run,branch,after,limit) as {event:string}[];
        return rows.map(row=>JSON.parse(row.event) as WorkflowEvent);
    }

    private append(op:string,sender:Sender,snapshotId:string,type:WorkflowEvent['type'],affectedEntryIds:readonly string[],
        interruptions:readonly WorkflowInterruption[]) {
        if (!this.db.isTransaction) return fail('WORKFLOW_EVENT_TRANSACTION_REQUIRED');
        const {runId,branchId,nodeId,invocationId}=sender;
        const {sequence}=this.db.prepare('SELECT coalesce(max(sequence),0)+1 AS sequence FROM workflow_events WHERE branch_id=?')
            .get(branchId) as {sequence:number};
        const event:WorkflowEvent={eventId:randomUUID(),operationId:op,sequence,runId,branchId,
            sourceNodeId:nodeId,sourceInvocationId:invocationId,snapshotId,type,affectedEntryIds,
            interruptions,createdAt:new Date().toISOString()};
        this.db.prepare('INSERT INTO workflow_events(branch_id,sequence,operation_id,event) VALUES(?,?,?,?)')
            .run(branchId,sequence,op,JSON.stringify(event));
        return event;
    }

    private verifiedInputs(invocation:string) {
        const rows=this.db.prepare('SELECT entry_id FROM verified_entries WHERE invocation_id=?')
            .all(invocation) as {entry_id:string}[];
        const ids=new Set(rows.map(r=>r.entry_id));
        return this.board.read(invocation).map(row=>row.entry).filter(e=>ids.has(e.entryId));
    }

    blocker(op:string,view:RoutingView,sender:NodeInvocation,control:ControlPlaneSignal) {
        if (control.signal!=='BLOCKED' || control.blockerReasonCode!=='CRITICAL_BLOCKER') return;
        if (!view.plan.policy.criticalBlockers?.some(rule=>rule.sourceNodeId===sender.nodeId)) return;
        const entries=reviewWorkflowSnapshot(this.db,sender.branchId,control.blackboardCommitId).entries;
        const actions=criticalBlockerActions(view.plan,sender,control,view.invocations,entries,this.verifiedInputs(sender.invocationId));
        if (!actions) return;
        const event=this.append(op,sender,control.blackboardCommitId,'critical_blocker',actions.affectedEntryIds,actions.interruptions);
        for (const target of event.interruptions) this.hold(event.branchId,target);
        return event;
    }

    private hold(branch:string,target:WorkflowInterruption) {
        const from=target.status==='paused_human'?'running':'queued';
        const result=this.db.prepare(`UPDATE node_invocations AS i SET status=?,error_code='CRITICAL_BLOCKER'
            WHERE branch_id=? AND invocation_id=? AND status=? AND published_snapshot IS NULL
            AND EXISTS (SELECT 1 FROM node_slots s WHERE s.branch_id=i.branch_id AND s.node_id=i.node_id
                AND s.scope_tag=i.scope_tag AND s.allocated_seq=i.attempt_seq)`)
            .run(target.status,branch,target.invocationId,from);
        if (!result.changes) fail('WORKFLOW_EVENT_TARGET_CHANGED');
    }

    override(op:string,sender:Sender,snapshotId:string,affected:readonly string[]) {
        return this.append(op,sender,snapshotId,'human_override',[...new Set(affected)],[]);
    }
}
