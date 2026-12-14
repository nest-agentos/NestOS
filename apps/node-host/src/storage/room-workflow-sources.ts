import type {BlackboardEntry} from '@nestos/app-contracts/services';
import type {WorkflowDatabase} from './room-workflow-schema';

/** A legacy stage can have an attached private transcript. Only export explicitly sourced material. */
export function publicWorkflowEntry(db:WorkflowDatabase,raw:string):BlackboardEntry {
    const entry=JSON.parse(raw) as BlackboardEntry;
    const p=entry.provenance;
    if (!p.sourceBlobShas?.length || p.nodeId==='$input') return entry;
    const sources=p.sourceBlobShas.filter(sha=>hasSourceReceipt(db,p.invocationId,entry.entryId,sha));
    return {...entry,provenance:{...p,sourceBlobShas:sources}};
}

function hasSourceReceipt(db:WorkflowDatabase,invocation:string,id:string,sha:string) {
    return !!db.prepare(`SELECT 1 FROM external_deliveries WHERE invocation_id=? AND sha=? AND settled=1
        UNION ALL SELECT 1 FROM workflow_supplements x JOIN blackboard_entries e USING(snapshot_id)
        JOIN blob_refs r ON r.owner_id=x.snapshot_id
        WHERE x.invocation_id=? AND e.entry_id=? AND r.digest=? AND x.room_branch_id IS NULL LIMIT 1`)
        .get(invocation,sha,invocation,id,sha);
}

export function sourceOwner(db:WorkflowDatabase,invocation:string,sha:string,entries:readonly BlackboardEntry[]) {
    const ids=entries.filter(e=>e.status==='active' && e.provenance.sourceBlobShas?.includes(sha)).map(e=>e.entryId);
    // Empty snapshots with explicit blob attachments are supported by the low-level store API.
    const result=db.prepare(`WITH reader AS (
            SELECT i.invocation_id,i.branch_id,i.pinned_snapshots FROM node_invocations i WHERE i.invocation_id=?
        ) SELECT r.owner_id FROM reader i JOIN workflow_visible_snapshots s USING(branch_id)
        JOIN blob_refs r ON r.owner_id=s.snapshot_id
        WHERE r.digest=? AND (EXISTS(SELECT 1 FROM blackboard_entries e WHERE e.snapshot_id=s.snapshot_id
            AND e.entry_id IN (SELECT value FROM json_each(?)))
        OR (s.snapshot_id IN (SELECT value FROM json_each(i.pinned_snapshots)) AND
            NOT EXISTS(SELECT 1 FROM blackboard_entries e WHERE e.snapshot_id=s.snapshot_id))) LIMIT 1`)
        .get(invocation,sha,JSON.stringify(ids)) as {owner_id:string}|undefined;
    return result?.owner_id;
}
