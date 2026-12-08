import type {RoomDocument} from '@nestos/app-core';
import type {RoomSummary,RoomWorkflowLink,SubPlanSpec} from '@nestos/app-contracts/services';
import type {WorkflowDatabase} from './room-workflow-schema';

function fail(code:string):never {throw Object.assign(new Error(code),{code});}

export function readRoomDocument(db:WorkflowDatabase,roomId:string):RoomDocument|undefined {
    const row=db.prepare('SELECT document FROM workflow_room_documents WHERE room_id=?').get(roomId) as {document:string}|undefined;
    return row && JSON.parse(row.document) as RoomDocument;
}

export function roomLink(db:WorkflowDatabase,roomId:string):RoomWorkflowLink|undefined {
    return roomLinkState(db,roomId)?.link;
}

export function roomLinkState(db:WorkflowDatabase,roomId:string) {
    const row=db.prepare(`SELECT i.invocation_id AS invocationId,i.branch_id AS branchId,b.run_id AS runId,
        coalesce(json_extract(n.value,'$.lifecycleMode'),'bounded_stage') AS lifecycleMode,
        i.published_snapshot AS snapshotId,i.status,json_array_length(coalesce(p.plan,r.plan),'$.nodes') AS stageCount,
        i.node_id AS nodeId,json_extract(n.value,'$.nodeId') AS planNodeId,
        l.token_limit AS budgetLimit,l.spent,l.reserved FROM node_invocations i JOIN chain_branches b USING(branch_id)
        JOIN chain_runs r USING(run_id) JOIN budget_ledger l USING(root_run_id) LEFT JOIN workflow_branch_plans p USING(branch_id),
        json_each(coalesce(p.plan,r.plan),'$.nodes') n WHERE i.room_id=? AND (json_extract(n.value,'$.nodeId')=i.node_id
          OR (json_array_length(coalesce(p.plan,r.plan),'$.nodes')=1 AND json_extract(n.value,'$.lifecycleMode')='interactive'
              AND EXISTS(SELECT 1 FROM workflow_room_documents d WHERE d.room_id=i.room_id
                AND json_extract(d.document,'$.room.lifecycleMode')='interactive' AND json_extract(d.document,'$.room.workflowBranchId')=i.branch_id)))`)
        .get(roomId) as (Omit<RoomWorkflowLink,'budget'> & {budgetLimit:number;spent:number;reserved:number;nodeId:string;planNodeId:string})|undefined;
    if (!row) return;
    const {budgetLimit,spent,reserved,snapshotId,nodeId,planNodeId,...link}=row;
    return {nodeId,planNodeId,link:{...link,snapshotId:snapshotId ?? undefined,budget:{limit:budgetLimit,spent,reserved}}};
}

export function roomSummaryRows(db:WorkflowDatabase):RoomSummary[] {
    const rows=db.prepare(`SELECT d.room_id AS id,json_extract(d.document,'$.room.settings.title') AS title,
        json_extract(d.document,'$.room.createdAt') AS createdAt,json_extract(d.document,'$.room.updatedAt') AS updatedAt,
        json_extract(d.document,'$.room.archive.at') AS archivedAt,json_extract(d.document,'$.room.archive.expiresAt') AS archiveExpiresAt,
        json_extract(d.document,'$.room.branches') AS branches
        FROM workflow_room_documents d JOIN node_invocations i USING(room_id) JOIN chain_branches b USING(branch_id)
        JOIN chain_runs r USING(run_id) LEFT JOIN workflow_branch_plans p USING(branch_id)
        WHERE json_extract(d.document,'$.room.lifecycleMode')='interactive' AND b.parent_branch_id IS NULL
        AND json_extract(d.document,'$.purged') IS NULL
        AND json_array_length(coalesce(p.plan,r.plan),'$.nodes')=1`).all() as (Omit<RoomSummary,'branches'> & {branches:string|null})[];
    return rows.map(({branches,archivedAt,archiveExpiresAt,...row})=>({...row,managed:true,archivedAt:archivedAt ?? undefined,archiveExpiresAt:archiveExpiresAt ?? undefined,
        branches:(JSON.parse(branches ?? '[]') as NonNullable<RoomSummary['branches']>).filter(b=>b.id!=='main')}));
}

export function updateInteractivePlan(db:WorkflowDatabase,roomId:string,plan:SubPlanSpec,link:RoomWorkflowLink,confirmation:string) {
    const changed=db.prepare('UPDATE budget_ledger SET token_limit=? WHERE root_run_id=? AND spent+reserved<=?')
        .run(plan.policy.rootTokenBudget,link.runId,plan.policy.rootTokenBudget);
    if (!changed.changes) return fail('ROOM_BUDGET_BELOW_USAGE');
    db.prepare('INSERT INTO workflow_branch_plans VALUES(?,?,?) ON CONFLICT(branch_id) DO UPDATE SET plan=excluded.plan,confirm_digest=excluded.confirm_digest')
        .run(link.branchId,JSON.stringify(plan),confirmation);
    if (roomId===link.runId) db.prepare('UPDATE chain_runs SET plan=?,confirm_digest=? WHERE run_id=?')
        .run(JSON.stringify(plan),confirmation,link.runId);
}

export function interactiveStatus(document:RoomDocument) {
    const room=document.room;
    if (room.reason==='stopping' || room.reason==='paused') return 'paused_human';
    if (room.active) return 'running';
    if (['EACCES','EPERM','HTTP_401','HTTP_403','ROOM_TARGET_UNAVAILABLE','ROOM_MODEL_UNAVAILABLE',
        'AUTH_REQUIRED','FORBIDDEN','UNAUTHORIZED','INVALID_API_KEY'].includes(room.errorCode ?? '')) return 'paused_auth';
    return 'pending';
}

export function writeRoomDocument(db:WorkflowDatabase,roomId:string,expected:number,document:RoomDocument) {
    if (!db.prepare('UPDATE workflow_room_documents SET revision=?,document=? WHERE room_id=? AND revision=?')
        .run(document.room.revision,JSON.stringify(document),roomId,expected).changes) fail('ROOM_CONFLICT');
}

export function branchPlan(db:WorkflowDatabase,branchId:string,plan:SubPlanSpec,confirmation:string) {
    db.prepare('INSERT INTO workflow_branch_plans VALUES(?,?,?) ON CONFLICT(branch_id) DO UPDATE SET plan=excluded.plan,confirm_digest=excluded.confirm_digest')
        .run(branchId,JSON.stringify(plan),confirmation);
}
