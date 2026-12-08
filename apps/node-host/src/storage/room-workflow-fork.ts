import {randomUUID} from 'node:crypto';
import type {WorkflowDatabase} from './room-workflow-schema';
import type {WorkflowBlackboard} from './room-workflow-board';

interface SourceRow {
    snapshot_id:string;invocation_id:string;node_id:string;scope_tag:string;attempt_seq:number;
    pinned_snapshots:string;pinned_entries:string;signal:string|null;target_node:string|null;
}

function inheritInvocation(db:WorkflowDatabase,target:string,row:SourceRow) {
    const id=randomUUID();
    const passed=row.node_id==='$input' || (row.signal && JSON.parse(row.signal).signal==='PASS');
    db.prepare(`INSERT INTO node_slots(branch_id,node_id,scope_tag,allocated_seq,published_seq,head) VALUES(?,?,?,?,?,?)
        ON CONFLICT(branch_id,node_id,scope_tag) DO UPDATE SET allocated_seq=max(allocated_seq,excluded.allocated_seq),
        published_seq=max(published_seq,excluded.published_seq),head=CASE WHEN excluded.allocated_seq>=allocated_seq THEN excluded.head ELSE head END`)
        .run(target,row.node_id,row.scope_tag,row.attempt_seq,row.attempt_seq,row.snapshot_id);
    db.prepare(`INSERT INTO node_invocations(invocation_id,branch_id,node_id,scope_tag,attempt_seq,status,pinned_snapshots,pinned_entries,published_snapshot)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(id,target,row.node_id,row.scope_tag,row.attempt_seq,passed?'completed':'blocked',
        row.pinned_snapshots,row.pinned_entries,row.snapshot_id);
    return id;
}

export function inheritWorkflowCut(db:WorkflowDatabase,board:WorkflowBlackboard,branch:string,target:string,snapshot:string,ancestorsOnly=false) {
    const rows=db.prepare(`WITH RECURSIVE ancestors(id) AS (
        SELECT ? UNION SELECT p.value FROM ancestors a JOIN blackboard_snapshots s ON s.snapshot_id=a.id,json_each(s.parent_ids) p
    ) SELECT v.snapshot_id,v.invocation_id,v.node_id,v.scope_tag,i.attempt_seq,i.pinned_snapshots,i.pinned_entries,
        c.signal,c.target_node FROM visible_workflow_boards v JOIN node_invocations i ON i.invocation_id=v.invocation_id
        LEFT JOIN workflow_controls c ON c.invocation_id=i.invocation_id AND json_extract(c.signal,'$.blackboardCommitId')=v.snapshot_id
        WHERE v.branch_id=? AND v.seq<=(SELECT rowid FROM blackboard_snapshots WHERE snapshot_id=?)
        AND (?=0 OR v.snapshot_id IN (SELECT id FROM ancestors)) ORDER BY v.seq`)
        .all(snapshot,branch,snapshot,Number(ancestorsOnly)) as SourceRow[];
    const copies=new Map<string,string>();
    for (const row of rows) {
        const id=copies.get(row.invocation_id) ?? inheritInvocation(db,target,row);
        copies.set(row.invocation_id,id);
        db.prepare('INSERT INTO inherited_snapshots VALUES(?,?,?)').run(target,row.snapshot_id,id);
        if (row.signal) inheritControl(db,target,row,id);
    }
    const overrides=db.prepare(`SELECT e.entry_id,j.value AS old FROM visible_workflow_overrides o JOIN blackboard_entries e USING(snapshot_id),
        json_each(e.entry,'$.supersedes') j WHERE o.branch_id=? ORDER BY o.sequence`).all(target) as {entry_id:string;old:string}[];
    for (const row of overrides) board.invalidate(target,row.old,row.entry_id);
    const last=rows.at(-1)!;
    return {nodeId:last.node_id,invocationId:copies.get(last.invocation_id)!,signal:last.signal && JSON.parse(last.signal).signal,revisionTarget:last.target_node};
}

function inheritControl(db:WorkflowDatabase,target:string,row:SourceRow,id:string) {
    const signal=JSON.parse(row.signal!).signal;
    db.prepare('INSERT INTO workflow_controls VALUES(?,?,?,?,?)').run(id,target,row.node_id,row.target_node,row.signal);
    db.prepare('UPDATE node_invocations SET published_snapshot=?,status=? WHERE invocation_id=?')
        .run(row.snapshot_id,signal==='PASS' || signal==='REVISE'?'completed':'blocked',id);
    db.prepare('UPDATE node_slots SET head=? WHERE branch_id=? AND node_id=? AND scope_tag=? AND allocated_seq=?')
        .run(row.snapshot_id,target,row.node_id,row.scope_tag,row.attempt_seq);
}
