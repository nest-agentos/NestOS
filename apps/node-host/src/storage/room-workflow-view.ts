import {diffBlackboard} from '@nestos/app-core';
import type {BlackboardEntry,WorkflowSnapshotReview,BlackboardSnapshot, NodeInvocation, NodeStatus, SubPlanSpec} from '@nestos/app-contracts/services';
import type {RoutingView} from '@nestos/app-core';
import type {WorkflowDatabase} from './room-workflow-schema';

import {publicWorkflowEntry} from './room-workflow-sources';
import {reviewSnapshotSql} from './room-workflow-board';

interface AttemptRow {
    invocation_id: string; node_id: string; scope_tag: string; attempt_seq: number;
    status: NodeStatus; room_id: string|null; proposed:string|null; inherited:number; scope_task:string|null; pinned_snapshots: string; pinned_entries: string; error_code: string | null;
    revision_focus:string|null; phase:string|null; published_snapshot:string|null; review_snapshot:string|null; state_at:number;
    resume_after_auth: NodeInvocation['resumeAfterAuth'] | null;
}

export function workflowView(db: WorkflowDatabase, runId: string, branchId: string): RoutingView & {confirmDigest:string; createdAt:number;budget:{limit:number;spent:number;reserved:number;overReservation?:number}} {
    const run = db.prepare(`SELECT coalesce(p.plan,r.plan) AS plan,r.root_run_id,coalesce(p.confirm_digest,r.confirm_digest) AS confirm_digest,
        coalesce(execution_started_at,created_at) AS created_at,token_limit,spent,reserved,over_reservation FROM chain_runs r JOIN chain_branches b USING(run_id) JOIN budget_ledger USING(root_run_id)
        LEFT JOIN workflow_branch_plans p USING(branch_id) WHERE r.run_id=? AND b.branch_id=?`)
        .get(runId,branchId) as {plan:string;root_run_id:string;confirm_digest:string;created_at:number;token_limit:number;spent:number;reserved:number;over_reservation:number} | undefined;
    if (!run) throw Object.assign(new Error('Unknown workflow branch'), {code:'WORKFLOW_BRANCH_SCOPE'});
    const rows = db.prepare(`SELECT i.*,CASE WHEN i.error_code='SUBPLAN_CONFIRMATION_REQUIRED' THEN (SELECT json_extract(signal,'$.subPlanDraft') FROM workflow_controls WHERE invocation_id=i.invocation_id) END AS proposed,(SELECT task FROM workflow_scopes WHERE invocation_id=i.invocation_id) AS scope_task,EXISTS(SELECT 1 FROM inherited_snapshots h WHERE h.branch_id=i.branch_id AND h.invocation_id=i.invocation_id) AS inherited,CASE WHEN status IN ('waiting_approval','paused_human') THEN coalesce(${reviewSnapshotSql},'') END AS review_snapshot FROM node_invocations i WHERE branch_id=? ORDER BY i.rowid`).all(branchId) as AttemptRow[];
    const invocations = rows.map((r): NodeInvocation => ({runId, branchId, rootRunId:run.root_run_id, nodeId:r.node_id,
        invocationId:r.invocation_id, attemptSeq:r.attempt_seq, phaseId:r.phase ?? undefined, publishedSnapshotId:r.published_snapshot ?? undefined, statusSince:r.state_at, status:r.status, roomId:r.room_id ?? undefined,...(r.inherited?{inherited:true}:{}), scopeTag:r.scope_tag,...(r.proposed?{proposedPlan:JSON.parse(r.proposed)}:{}),...(r.scope_task?{scopeTask:r.scope_task}:{}),
        ...(r.revision_focus?{revisionFocusIds:JSON.parse(r.revision_focus)}:{}),reviewSnapshotId:r.review_snapshot ?? undefined, pinnedSnapshotIds:JSON.parse(r.pinned_snapshots), pinnedEntryIds:JSON.parse(r.pinned_entries),
        ...(r.resume_after_auth ? {resumeAfterAuth:r.resume_after_auth} : {}), ...(r.error_code ? {errorCode:r.error_code} : {})}));
    return {budget:{limit:run.token_limit,spent:run.spent,reserved:run.reserved,...(run.over_reservation?{overReservation:run.over_reservation}:{})},confirmDigest:run.confirm_digest, createdAt:run.created_at, plan:JSON.parse(run.plan) as SubPlanSpec, invocations, snapshots:workflowSnapshots(db, branchId, invocations)};
}

function workflowSnapshots(db: WorkflowDatabase, branchId: string, invocations: NodeInvocation[]): BlackboardSnapshot[] {
    const producers = new Map(invocations.map(row => [row.invocationId, row]));
    const rows = db.prepare(`SELECT s.snapshot_id,s.invocation_id,s.parent_ids,
        (SELECT json_group_array(entry_id ORDER BY entry_id) FROM blackboard_entries e WHERE e.snapshot_id=s.snapshot_id) AS entries
        FROM visible_workflow_boards s WHERE s.branch_id=? ORDER BY s.seq`)
        .all(branchId) as {snapshot_id:string;invocation_id:string;parent_ids:string;entries:string}[];
    return rows.map(row => {
        const {runId, branchId, nodeId, invocationId, attemptSeq} = producers.get(row.invocation_id)!;
        return {snapshotId:row.snapshot_id, producer:{runId, branchId, nodeId, invocationId, attemptSeq},
            parentSnapshotIds:JSON.parse(row.parent_ids), entryIds:JSON.parse(row.entries)};
    });
}

function snapshotEntries(db:WorkflowDatabase,branch:string,snapshots:string[],effective=false) {
    const rows=db.prepare(`SELECT e.entry,v.status FROM json_each(?) p JOIN blackboard_entries e ON e.snapshot_id=p.value
        LEFT JOIN branch_validity v ON v.branch_id=? AND v.entry_id=e.entry_id ORDER BY p.key,e.entry_id`)
        .all(JSON.stringify(snapshots),branch) as {entry:string;status:BlackboardEntry['status']|null}[];
    const entries=new Map<string,BlackboardEntry>();
    for (const row of rows) {
        const entry=publicWorkflowEntry(db,row.entry);
        entries.set(entry.entryId,effective && row.status?{...entry,status:row.status}:entry);
    }
    return [...entries.values()];
}

function citationSources(db:WorkflowDatabase,branch:string,snapshot:string,ids:string[]) {
    if (!ids.length) return [];
    return db.prepare(`WITH RECURSIVE ancestors(id) AS (
        SELECT ? UNION SELECT p.value FROM ancestors a JOIN blackboard_snapshots s ON s.snapshot_id=a.id,json_each(s.parent_ids) p
    ), candidates AS (
        SELECT e.entry_id AS entryId,s.snapshot_id AS snapshotId,json_extract(e.entry,'$.title') AS title,
            row_number() OVER (PARTITION BY e.entry_id ORDER BY s.seq DESC) AS rank FROM ancestors a
        JOIN visible_workflow_boards s ON s.snapshot_id=a.id
        JOIN blackboard_entries e USING(snapshot_id) WHERE s.branch_id=? AND e.entry_id IN (SELECT value FROM json_each(?))
    ) SELECT entryId,snapshotId,title FROM candidates WHERE rank=1 ORDER BY entryId`)
        .all(snapshot,branch,JSON.stringify(ids)) as WorkflowSnapshotReview['citations'];
}

export function reviewWorkflowSnapshot(db:WorkflowDatabase,branch:string,snapshot:string):WorkflowSnapshotReview {
    const current=db.prepare(`SELECT node_id,scope_tag,seq,parent_ids FROM visible_workflow_boards WHERE snapshot_id=? AND branch_id=?`).get(snapshot,branch) as
        {node_id:string;scope_tag:string;seq:number;parent_ids:string};
    const previous=db.prepare(`SELECT snapshot_id FROM visible_workflow_boards WHERE branch_id=? AND node_id=? AND scope_tag=? AND seq<? ORDER BY seq DESC LIMIT 1`)
        .get(branch,current.node_id,current.scope_tag,current.seq) as {snapshot_id:string}|undefined;
    const comparisonSnapshotIds:string[]=previous?[previous.snapshot_id]:JSON.parse(current.parent_ids);
    const prior=snapshotEntries(db,branch,comparisonSnapshotIds),entries=snapshotEntries(db,branch,[snapshot],true);
    const citations=citationSources(db,branch,snapshot,[...new Set(entries.flatMap(entry=>entry.citations))]);
    return {entries,comparisonSnapshotIds,diff:diffBlackboard(prior,entries),citations};
}
