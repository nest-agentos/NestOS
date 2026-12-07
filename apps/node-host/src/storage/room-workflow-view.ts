import type {BlackboardSnapshot, NodeInvocation, NodeStatus, SubPlanSpec} from '@nestos/app-contracts/services';
import type {RoutingView} from '@nestos/app-core';
import type {WorkflowDatabase} from './room-workflow-schema';

import {reviewSnapshotSql} from './room-workflow-board';

interface AttemptRow {
    invocation_id: string; node_id: string; scope_tag: string; attempt_seq: number;
    status: NodeStatus; room_id: string; pinned_snapshots: string; pinned_entries: string; error_code: string | null;
    phase:string|null; published_snapshot:string|null; review_snapshot:string|null; state_at:number;
    resume_after_auth: NodeInvocation['resumeAfterAuth'] | null;
}

export function workflowView(db: WorkflowDatabase, runId: string, branchId: string): RoutingView & {confirmDigest:string; createdAt:number} {
    const run = db.prepare('SELECT plan, root_run_id,confirm_digest,created_at FROM chain_runs JOIN chain_branches USING(run_id) WHERE run_id=? AND branch_id=?')
        .get(runId,branchId) as {plan:string;root_run_id:string;confirm_digest:string;created_at:number} | undefined;
    if (!run) throw Object.assign(new Error('Unknown workflow branch'), {code:'WORKFLOW_BRANCH_SCOPE'});
    const rows = db.prepare(`SELECT i.*,CASE WHEN status IN ('waiting_approval','paused_human') THEN coalesce(${reviewSnapshotSql},'') END AS review_snapshot FROM node_invocations i WHERE branch_id=? ORDER BY i.rowid`).all(branchId) as AttemptRow[];
    const invocations = rows.map((r): NodeInvocation => ({runId, branchId, rootRunId:run.root_run_id, nodeId:r.node_id,
        invocationId:r.invocation_id, attemptSeq:r.attempt_seq, phaseId:r.phase ?? undefined, publishedSnapshotId:r.published_snapshot ?? undefined, statusSince:r.state_at, status:r.status, roomId:r.room_id, scopeTag:r.scope_tag,
        reviewSnapshotId:r.review_snapshot ?? undefined, pinnedSnapshotIds:JSON.parse(r.pinned_snapshots), pinnedEntryIds:JSON.parse(r.pinned_entries),
        ...(r.resume_after_auth ? {resumeAfterAuth:r.resume_after_auth} : {}), ...(r.error_code ? {errorCode:r.error_code} : {})}));
    return {confirmDigest:run.confirm_digest, createdAt:run.created_at, plan:JSON.parse(run.plan) as SubPlanSpec, invocations, snapshots:workflowSnapshots(db, branchId, invocations)};
}

function workflowSnapshots(db: WorkflowDatabase, branchId: string, invocations: NodeInvocation[]): BlackboardSnapshot[] {
    const producers = new Map(invocations.map(row => [row.invocationId, row]));
    const rows = db.prepare(`SELECT s.snapshot_id,s.invocation_id,s.parent_ids,
        (SELECT json_group_array(entry_id ORDER BY entry_id) FROM blackboard_entries e WHERE e.snapshot_id=s.snapshot_id) AS entries
        FROM blackboard_snapshots s JOIN node_invocations i USING(invocation_id) WHERE i.branch_id=? ORDER BY s.rowid`)
        .all(branchId) as {snapshot_id:string;invocation_id:string;parent_ids:string;entries:string}[];
    return rows.map(row => {
        const {runId, branchId, nodeId, invocationId, attemptSeq} = producers.get(row.invocation_id)!;
        return {snapshotId:row.snapshot_id, producer:{runId, branchId, nodeId, invocationId, attemptSeq},
            parentSnapshotIds:JSON.parse(row.parent_ids), entryIds:JSON.parse(row.entries)};
    });
}
