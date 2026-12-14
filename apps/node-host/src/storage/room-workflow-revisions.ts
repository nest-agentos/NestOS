import type {WorkflowAllocation} from '@nestos/app-core';
import type {NodeInvocation} from '@nestos/app-contracts/services';
import type {WorkflowDatabase} from './room-workflow-schema';

/** A superseded attempt can drain receipts but cannot occupy a ready slot or start another turn. */
export function retireAttempts(db:WorkflowDatabase,branch:string,node:string,scope:string) {
    db.prepare(`UPDATE node_invocations SET status='canceling',error_code='STALE_INVOCATION'
        WHERE branch_id=? AND node_id=? AND scope_tag=? AND
        status IN ('pending','queued','running','waiting_approval','paused_auth','paused_human')`)
        .run(branch,node,scope);
}

interface PendingRevision {
    invocation_id:string;
    pinned_snapshots:string;
    pinned_entries:string;
    revision_focus:string|null;
}

export function pendingRevision(db:WorkflowDatabase,sender:NodeInvocation,target:string) {
    return db.prepare(`SELECT i.invocation_id,i.pinned_snapshots,i.pinned_entries,i.revision_focus
        FROM node_slots s JOIN node_invocations i USING(branch_id,node_id,scope_tag)
        WHERE s.branch_id=? AND s.node_id=? AND s.scope_tag='' AND i.attempt_seq=s.allocated_seq
        AND s.head IN (SELECT value FROM json_each(?)) AND s.head IN (SELECT value FROM json_each(i.pinned_snapshots))
        AND i.status='queued' AND i.phase IS NULL AND i.published_snapshot IS NULL
        AND NOT EXISTS (SELECT 1 FROM workflow_room_documents d WHERE d.room_id=i.room_id)
        AND NOT EXISTS (SELECT 1 FROM external_deliveries d WHERE d.invocation_id=i.invocation_id)`)
        .get(sender.branchId,target,JSON.stringify(sender.pinnedSnapshotIds)) as PendingRevision|undefined;
}

function union(prior:string|null,next:readonly string[]) {
    return JSON.stringify([...new Set([...(JSON.parse(prior ?? '[]') as string[]),...next])]);
}

/** Coalesce independent requests about one accepted version only before a worker claims it. */
export function mergePendingRevision(db:WorkflowDatabase,sender:NodeInvocation,next:WorkflowAllocation) {
    if (next.status!=='queued') return false;
    const prior=pendingRevision(db,sender,next.nodeId);
    if (!prior) return false;
    db.prepare(`UPDATE node_invocations SET pinned_snapshots=?,pinned_entries=?,revision_focus=?
        WHERE invocation_id=?`).run(union(prior.pinned_snapshots,next.pinnedSnapshotIds),
        union(prior.pinned_entries,next.pinnedEntryIds),union(prior.revision_focus,next.revisionFocusIds ?? []),prior.invocation_id);
    return true;
}
