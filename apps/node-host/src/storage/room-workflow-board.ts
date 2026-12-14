import {randomUUID} from 'node:crypto';
import {projectWorkflowInputs} from '@nestos/app-core';
import {publicWorkflowEntry} from './room-workflow-sources';
import type {BlackboardEntry, HumanBoardEdit, GuardedBoardEntry, RunnableNode} from '@nestos/app-contracts/services';
import type {WorkflowDatabase} from './room-workflow-schema';

function reject(code: string): never {throw Object.assign(new Error(code), {code});}
export const reviewSnapshotSql=`(SELECT snapshot_id FROM blackboard_snapshots WHERE snapshot_id IN
    (coalesce(i.published_snapshot,json_extract(i.pinned_snapshots,'$[#-1]')),
    (SELECT snapshot_id FROM visible_workflow_overrides WHERE branch_id=i.branch_id ORDER BY sequence DESC LIMIT 1)) ORDER BY rowid DESC LIMIT 1)`;

interface Reader {
    invocation_id:string; branch_id:string; node_id:string; attempt_seq:number; run_id:string;
    status:string; review_snapshot:string|null;
}

/** Invoked within the owner's transaction for mutations. All reads are scoped to a single branch. */
export class WorkflowBlackboard {
    constructor(private readonly db: WorkflowDatabase) {}

    validatePins(branchId: string, snapshots: readonly string[], entries: readonly string[]): void {
        const visible = new Set<string>();
        for (const snapshot of snapshots) {
            if (!this.db.prepare(`SELECT 1 FROM workflow_visible_snapshots WHERE snapshot_id=? AND branch_id=?`).get(snapshot,branchId)) return reject('SNAPSHOT_SCOPE');
            for (const row of this.db.prepare('SELECT entry_id FROM blackboard_entries WHERE snapshot_id=?').all(snapshot))
                visible.add((row as {entry_id:string}).entry_id);
        }
        if (entries.some(id => !visible.has(id))) return reject('ENTRY_NOT_IN_VIEW');
    }

    private reader(id: string): Reader {
        const reader = this.db.prepare(`SELECT i.*,b.run_id,${reviewSnapshotSql} AS review_snapshot FROM node_invocations i JOIN chain_branches b USING(branch_id) WHERE invocation_id=?`)
            .get(id) as Reader | undefined;
        return reader ?? reject('WORKFLOW_INVOCATION_NOT_FOUND');
    }
    private validity(branchId: string, id: string) {
        return this.db.prepare('SELECT status,override_id FROM branch_validity WHERE branch_id=? AND entry_id=?')
            .get(branchId,id) as {status:'invalidated'|'disputed';override_id:string} | undefined;
    }
    checkCitations(branchId: string, ids: readonly string[]): void {
        if (ids.some(id => this.validity(branchId,id)?.status === 'invalidated')) reject('CITATION_INVALIDATED');
    }
    private inputNode(invocationId:string) {
        const row=this.db.prepare(`SELECT n.value AS node FROM node_invocations i JOIN chain_branches b USING(branch_id)
            JOIN chain_runs r USING(run_id) LEFT JOIN workflow_branch_plans p USING(branch_id),
            json_each(coalesce(p.plan,r.plan),'$.nodes') n WHERE i.invocation_id=?
            AND json_extract(n.value,'$.nodeId')=i.node_id AND json_type(n.value,'$.inputContract')='object'`)
            .get(invocationId) as {node:string}|undefined;
        return row && JSON.parse(row.node) as RunnableNode;
    }

    read(invocationId: string): GuardedBoardEntry[] {
        const rows=this.db.prepare(boardSql).all(invocationId) as BoardRow[];
        const guarded=rows.map(row=>this.guard(row));
        const node=this.inputNode(invocationId);
        return node?projectWorkflowInputs(node,guarded):guarded;
    }

    private guard(row:BoardRow):GuardedBoardEntry {
        const entry=publicWorkflowEntry(this.db,row.entry);
        if (!row.status) return {entry};
        const effective={...entry,status:row.status}, overrideEntryId=row.override_id!;
        return row.status!=='invalidated' ? {entry:effective} : {entry:effective,invalidation:{overrideEntryId,
            warning:'[INVALIDATED BY HUMAN OVERRIDE '+overrideEntryId+': 请以 '+overrideEntryId+' 结论为准，勿采信此旧论断]'}};
    }

    override(invocationId: string, expected: string | undefined, authorId: string, edits: readonly HumanBoardEdit[]) {
        const reader=this.reader(invocationId);
        if (!['waiting_approval','paused_human'].includes(reader.status)) return reject('WORKFLOW_NOT_PAUSED');
        const base=reader.review_snapshot ?? '';
        if (expected!==undefined && base!==expected) return reject('SNAPSHOT_CHANGED');
        const visible = new Set(this.read(invocationId).filter(row=>row.entry.status!=='invalidated').map(row=>row.entry.entryId));
        const snapshotId=randomUUID(), now=Date.now();
        if (!edits.length) return reject('EMPTY_OVERRIDE');
        this.db.prepare('INSERT INTO blackboard_snapshots VALUES (?,?,?,?)').run(snapshotId,invocationId,JSON.stringify(base ? [base] : []),now);
        for (const edit of edits) {
            if (!edit.body?.trim() || !edit.title?.trim() || edit.citations.some(id=>!visible.has(id))) return reject('INVALID_HUMAN_EDIT');
            if (edit.supersedes.some(id=>!visible.delete(id))) return reject('ENTRY_NOT_IN_VIEW');
            const entryId=randomUUID();
            const entry:BlackboardEntry={...edit,entryId,kind:'human_override',status:'active',provenance:{runId:reader.run_id,
                branchId:reader.branch_id,nodeId:reader.node_id,invocationId,attemptSeq:reader.attempt_seq,
                authorType:'human',authorId,createdAt:new Date(now).toISOString()}};
            this.db.prepare('INSERT INTO blackboard_entries VALUES (?,?,?)').run(snapshotId,entryId,JSON.stringify(entry));
            for (const id of edit.supersedes) this.invalidate(reader.branch_id,id,entryId);
        }
        this.db.prepare('INSERT INTO branch_overrides(branch_id,snapshot_id) VALUES (?,?)').run(reader.branch_id,snapshotId);
        this.db.prepare(`UPDATE node_invocations SET status='queued',
            error_code=CASE WHEN error_code='CRITICAL_BLOCKER' THEN NULL ELSE error_code END WHERE invocation_id=?`).run(invocationId);
        const disputed=this.db.prepare(`SELECT entry_id FROM branch_validity WHERE branch_id=? AND status='disputed'
            AND override_id IN (SELECT entry_id FROM blackboard_entries WHERE snapshot_id=?) ORDER BY entry_id`)
            .all(reader.branch_id,snapshotId) as {entry_id:string}[];
        return {invocationId,snapshotId,disputedEntryIds:disputed.map(row=>row.entry_id)};
    }

    invalidate(branch: string, target: string, override: string): void {
        this.db.prepare(`INSERT INTO branch_validity VALUES (?,?,'invalidated',?) ON CONFLICT(branch_id,entry_id)
            DO UPDATE SET status='invalidated',override_id=excluded.override_id`).run(branch,target,override);
        this.db.prepare(`WITH RECURSIVE edges(child,parent) AS (
            SELECT e.entry_id,c.value FROM blackboard_entries e JOIN workflow_visible_snapshots i USING(snapshot_id), json_each(e.entry,'$.citations') c
            WHERE i.branch_id=? AND json_extract(e.entry,'$.kind') IN ('claim','decision','evidence')
        ), descendants(id) AS (
            SELECT child FROM edges WHERE parent=? UNION SELECT child FROM edges JOIN descendants ON parent=id
        ) INSERT OR IGNORE INTO branch_validity SELECT ?,id,'disputed',? FROM descendants`)
            .run(branch,target,branch,override);
    }
}

interface BoardRow {entry:string;status:BlackboardEntry['status']|null;override_id:string|null}

// Inherit only evidence actually cited by the pinned entries, never a sibling's scratchpad.
const boardSql=`WITH RECURSIVE reader AS (
    SELECT invocation_id,branch_id,pinned_entries,pinned_snapshots,
        coalesce(json_extract(d.document,'$.room.activeBranchId'),'main') AS room_branch,
        CASE WHEN status IN ('waiting_approval','paused_human') THEN published_snapshot END AS reviewing
    FROM node_invocations i LEFT JOIN workflow_room_documents d USING(room_id) WHERE invocation_id=?
), pinned AS (
    SELECT e.entry_id,e.entry,0 AS priority,s.key AS seq FROM reader r,json_each(r.pinned_snapshots) s
    JOIN blackboard_entries e ON e.snapshot_id=s.value WHERE e.entry_id IN (SELECT value FROM json_each(r.pinned_entries))
), ancestors(id) AS (
    SELECT p.value FROM reader r,json_each(r.pinned_snapshots) p
    UNION SELECT p.value FROM ancestors a JOIN blackboard_snapshots s ON s.snapshot_id=a.id,json_each(s.parent_ids) p
), supplements AS (
    SELECT e.entry_id,e.entry,s.rowid AS seq FROM ancestors a JOIN workflow_supplements x ON x.snapshot_id=a.id
    JOIN blackboard_snapshots s USING(snapshot_id) JOIN blackboard_entries e USING(snapshot_id)
    WHERE x.room_branch_id IS NULL
), cited(id) AS (
    SELECT c.value FROM pinned e,json_each(e.entry,'$.citations') c
    UNION SELECT c.value FROM cited i JOIN supplements e ON e.entry_id=i.id,json_each(e.entry,'$.citations') c
), versions AS (
    SELECT * FROM pinned
    UNION ALL SELECT entry_id,entry,0,seq FROM supplements WHERE entry_id IN (SELECT id FROM cited)
    UNION ALL
    SELECT e.entry_id,e.entry,1,s.rowid FROM reader r JOIN workflow_supplements x USING(invocation_id)
    JOIN blackboard_snapshots s USING(snapshot_id) JOIN blackboard_entries e USING(snapshot_id)
    WHERE x.room_branch_id IS NULL OR x.room_branch_id=r.room_branch
    UNION ALL
    SELECT e.entry_id,e.entry,1,0 FROM reader r JOIN blackboard_entries e ON e.snapshot_id=r.reviewing
    UNION ALL
    SELECT e.entry_id,e.entry,2,o.sequence FROM reader r JOIN visible_workflow_overrides o USING(branch_id)
    JOIN blackboard_entries e USING(snapshot_id)
), ranked AS (
    SELECT *,row_number() OVER(PARTITION BY entry_id ORDER BY priority DESC,seq DESC) AS rank FROM versions
) SELECT e.entry,v.status,v.override_id FROM ranked e CROSS JOIN reader r
LEFT JOIN branch_validity v ON v.entry_id=e.entry_id AND v.branch_id=r.branch_id
WHERE e.rank=1 ORDER BY e.entry_id`;
