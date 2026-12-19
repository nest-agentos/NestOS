import {workflowNavigationSchema} from './room-workflow-navigation';
export interface WorkflowStatement {
    run(...args: (string | number | Uint8Array | null)[]): {changes: number | bigint};
    get(...args: (string | number | Uint8Array | null)[]): unknown;
    all(...args: (string | number | Uint8Array | null)[]): unknown[];
}
export interface WorkflowDatabase {
    readonly isTransaction:boolean;
    exec(sql: string): void;
    prepare(sql: string): WorkflowStatement;
    close(): void;
}

export function writeTransaction<T>(db: WorkflowDatabase, apply: () => T): T {
    const nested=db.isTransaction;
    db.exec(nested ? 'SAVEPOINT workflow_write' : 'BEGIN IMMEDIATE');
    try {
        const result = apply();
        db.exec(nested ? 'RELEASE workflow_write' : 'COMMIT');
        return result;
    } catch (error) {
        db.exec(nested ? 'ROLLBACK TO workflow_write; RELEASE workflow_write' : 'ROLLBACK');
        throw error;
    }
}

export function initializeWorkflowSchema(db: WorkflowDatabase): void {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
    writeTransaction(db, () => {
        const {user_version} = db.prepare('PRAGMA user_version').get() as {user_version: number};
        if (user_version === 11) return;
        if (!Number.isInteger(user_version) || user_version < 0 || user_version > 10)
            throw Object.assign(new Error('Unsupported workflow schema'), {code: 'WORKFLOW_SCHEMA_VERSION'});
        if (user_version === 0) db.exec(workflowSchemaV1);
        if (user_version < 2) db.exec(protectionSchema);
        if (user_version < 3) db.exec(`CREATE TABLE workflow_branch_plans(branch_id TEXT PRIMARY KEY REFERENCES chain_branches,
            plan TEXT NOT NULL,confirm_digest TEXT NOT NULL) STRICT;
            CREATE INDEX workflow_runs_created ON chain_runs(created_at DESC,run_id DESC);
            CREATE INDEX workflow_branches_by_run ON chain_branches(run_id,branch_id);
            PRAGMA user_version=3`);
        if (user_version < 4) db.exec(`CREATE TABLE snapshot_plan_versions(run_id TEXT NOT NULL,confirm_digest TEXT NOT NULL,plan TEXT NOT NULL,PRIMARY KEY(run_id,confirm_digest)) STRICT;
            CREATE TABLE snapshot_confirmations(snapshot_id TEXT PRIMARY KEY REFERENCES blackboard_snapshots,confirm_digest TEXT NOT NULL) STRICT;
            CREATE TRIGGER capture_snapshot_plan AFTER INSERT ON blackboard_snapshots BEGIN
                INSERT OR IGNORE INTO snapshot_plan_versions SELECT r.run_id,coalesce(p.confirm_digest,r.confirm_digest),coalesce(p.plan,r.plan)
                    FROM node_invocations i JOIN chain_branches b USING(branch_id) JOIN chain_runs r USING(run_id)
                    LEFT JOIN workflow_branch_plans p USING(branch_id) WHERE i.invocation_id=new.invocation_id;
                INSERT INTO snapshot_confirmations SELECT new.snapshot_id,coalesce(p.confirm_digest,r.confirm_digest)
                    FROM node_invocations i JOIN chain_branches b USING(branch_id) JOIN chain_runs r USING(run_id)
                    LEFT JOIN workflow_branch_plans p USING(branch_id) WHERE i.invocation_id=new.invocation_id;
            END;
            CREATE TABLE workflow_session_cards(branch_id TEXT PRIMARY KEY REFERENCES chain_branches,session_id TEXT NOT NULL,
            session_branch TEXT NOT NULL,epoch TEXT NOT NULL,summary TEXT NOT NULL DEFAULT '') STRICT;
            CREATE INDEX session_cards_source ON workflow_session_cards(session_id,session_branch,epoch);
            CREATE TABLE inherited_snapshots(branch_id TEXT NOT NULL REFERENCES chain_branches,snapshot_id TEXT NOT NULL REFERENCES blackboard_snapshots,
                invocation_id TEXT NOT NULL REFERENCES node_invocations,PRIMARY KEY(branch_id,snapshot_id)) STRICT;
            CREATE INDEX inherited_invocation ON inherited_snapshots(branch_id,invocation_id);
            CREATE VIEW workflow_visible_snapshots AS
                SELECT i.branch_id,s.snapshot_id,i.invocation_id FROM blackboard_snapshots s JOIN node_invocations i USING(invocation_id)
                UNION ALL SELECT branch_id,snapshot_id,invocation_id FROM inherited_snapshots;
            CREATE VIEW visible_workflow_boards AS SELECT v.branch_id,v.invocation_id,s.snapshot_id,s.parent_ids,s.rowid AS seq,
                i.node_id,i.scope_tag FROM workflow_visible_snapshots v JOIN blackboard_snapshots s USING(snapshot_id)
                JOIN node_invocations i ON i.invocation_id=v.invocation_id;
            CREATE VIEW visible_workflow_overrides AS SELECT v.branch_id,v.snapshot_id,v.seq AS sequence
                FROM visible_workflow_boards v JOIN branch_overrides o USING(snapshot_id);
            CREATE INDEX workflow_snapshot_invocation ON blackboard_snapshots(invocation_id);
            PRAGMA user_version=4`);
        if (user_version < 5) db.exec(`CREATE TABLE workflow_scopes(invocation_id TEXT PRIMARY KEY REFERENCES node_invocations,
            owner_id TEXT NOT NULL REFERENCES node_invocations,scope_tag TEXT NOT NULL,task TEXT NOT NULL,UNIQUE(owner_id,scope_tag)) STRICT;
            PRAGMA user_version=5`);
        if (user_version < 6) db.exec(`CREATE TABLE workflow_supplements(snapshot_id TEXT PRIMARY KEY REFERENCES blackboard_snapshots,
            invocation_id TEXT NOT NULL REFERENCES node_invocations) STRICT;
            CREATE INDEX by_supplement_invocation ON workflow_supplements(invocation_id);
            PRAGMA user_version=6`);
        if (user_version < 7) db.exec(`CREATE TABLE external_deliveries(op TEXT PRIMARY KEY,invocation_id TEXT NOT NULL REFERENCES node_invocations,
            task_id TEXT,settled INTEGER NOT NULL DEFAULT 0,sha TEXT,body TEXT) STRICT;
            PRAGMA user_version=7`);
        if (user_version < 8) db.exec(`ALTER TABLE node_invocations ADD COLUMN revision_focus TEXT;
            CREATE TABLE workflow_replay(owner TEXT PRIMARY KEY, invocation_id TEXT REFERENCES node_invocations,
                expires_at INTEGER NOT NULL) STRICT;
            CREATE INDEX workflow_replay_expiration ON workflow_replay(expires_at);
            ALTER TABLE budget_ledger ADD COLUMN over_reservation INTEGER NOT NULL DEFAULT 0;
            PRAGMA user_version=8`);
        if (user_version < 9) db.exec(`ALTER TABLE chain_runs ADD COLUMN execution_started_at INTEGER;
            ALTER TABLE workflow_supplements ADD COLUMN room_branch_id TEXT;
            CREATE TABLE workflow_room_documents(room_id TEXT PRIMARY KEY REFERENCES node_invocations(room_id),
                revision INTEGER NOT NULL,document TEXT NOT NULL) STRICT;
            PRAGMA user_version=9`);
        if(user_version<10)db.exec(`ALTER TABLE chain_branches ADD COLUMN archived_at INTEGER;
            PRAGMA user_version=10`);
        db.exec(workflowNavigationSchema);
    });
}

// One database per authorized project inside the account-private host storage.
export const workflowSchemaV1 = `
CREATE TABLE budget_ledger (
    root_run_id TEXT PRIMARY KEY, token_limit INTEGER NOT NULL CHECK(token_limit>=0),
    spent INTEGER NOT NULL DEFAULT 0 CHECK(spent>=0), reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved>=0)
) STRICT;
CREATE TABLE chain_runs (
    run_id TEXT PRIMARY KEY, root_run_id TEXT NOT NULL REFERENCES budget_ledger,
    confirm_digest TEXT NOT NULL, plan TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE chain_branches (
    branch_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES chain_runs,
    parent_branch_id TEXT REFERENCES chain_branches, fork_snapshot_id TEXT REFERENCES blackboard_snapshots,
    CHECK ((parent_branch_id IS NULL)=(fork_snapshot_id IS NULL))
) STRICT;
CREATE TABLE node_slots (
    branch_id TEXT NOT NULL REFERENCES chain_branches, node_id TEXT NOT NULL, scope_tag TEXT NOT NULL,
    allocated_seq INTEGER NOT NULL, published_seq INTEGER NOT NULL DEFAULT 0,
    head TEXT REFERENCES blackboard_snapshots, PRIMARY KEY(branch_id,node_id,scope_tag),
    CHECK(published_seq>=0 AND published_seq<=allocated_seq)
) STRICT;
CREATE TABLE node_invocations (
    invocation_id TEXT PRIMARY KEY, branch_id TEXT NOT NULL, node_id TEXT NOT NULL, scope_tag TEXT NOT NULL,
    attempt_seq INTEGER NOT NULL CHECK(attempt_seq>0), status TEXT NOT NULL, pinned_snapshots TEXT NOT NULL,
    pinned_entries TEXT NOT NULL, room_id TEXT UNIQUE, resume_after_auth TEXT, error_code TEXT,
    FOREIGN KEY(branch_id,node_id,scope_tag) REFERENCES node_slots,
    UNIQUE(branch_id,node_id,scope_tag,attempt_seq)
) STRICT;
CREATE TABLE revision_approvals (
    invocation_id TEXT PRIMARY KEY REFERENCES node_invocations, snapshot_id TEXT NOT NULL REFERENCES blackboard_snapshots,
    applied INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE canceled_nodes (
    branch_id TEXT NOT NULL REFERENCES chain_branches, node_id TEXT NOT NULL,
    PRIMARY KEY(branch_id,node_id)
) STRICT;
CREATE TABLE workflow_controls (
    invocation_id TEXT PRIMARY KEY REFERENCES node_invocations, branch_id TEXT NOT NULL REFERENCES chain_branches,
    node_id TEXT NOT NULL, target_node TEXT NOT NULL, signal TEXT NOT NULL
) STRICT;
CREATE INDEX workflow_loop_count ON workflow_controls(branch_id,node_id,target_node);
CREATE TABLE blackboard_snapshots (
    snapshot_id TEXT PRIMARY KEY, invocation_id TEXT NOT NULL REFERENCES node_invocations,
    parent_ids TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE blackboard_entries (
    snapshot_id TEXT NOT NULL REFERENCES blackboard_snapshots, entry_id TEXT NOT NULL,
    entry TEXT NOT NULL, PRIMARY KEY(snapshot_id,entry_id)
) STRICT;
CREATE TABLE branch_validity (
    branch_id TEXT NOT NULL REFERENCES chain_branches, entry_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('invalidated','disputed')), override_id TEXT NOT NULL,
    PRIMARY KEY(branch_id,entry_id)
) STRICT;
CREATE TABLE branch_overrides (
    branch_id TEXT NOT NULL REFERENCES chain_branches, sequence INTEGER PRIMARY KEY,
    snapshot_id TEXT NOT NULL UNIQUE REFERENCES blackboard_snapshots
) STRICT;
CREATE INDEX branch_overrides_order ON branch_overrides(branch_id,sequence);
CREATE INDEX entry_versions ON blackboard_entries(entry_id,snapshot_id);
CREATE TABLE audit_spans (
    span_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES chain_runs,
    parent_span_id TEXT REFERENCES audit_spans, encrypted_payload BLOB NOT NULL, expires_at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER immutable_audit_span BEFORE UPDATE ON audit_spans
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_AUDIT_SPAN'); END;
CREATE TABLE operation_intents (
    operation_id TEXT PRIMARY KEY, request_digest TEXT NOT NULL, receipt TEXT
) STRICT;
CREATE TABLE budget_reservations (
    op TEXT PRIMARY KEY, root_run_id TEXT NOT NULL REFERENCES budget_ledger,
    amount INTEGER NOT NULL CHECK (amount>0), settled INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE workflow_exchanges (
    invocation_id TEXT NOT NULL REFERENCES node_invocations, sequence INTEGER NOT NULL,
    exchange TEXT NOT NULL, PRIMARY KEY(invocation_id,sequence)
) STRICT;
CREATE TABLE verified_entries (
    invocation_id TEXT NOT NULL REFERENCES node_invocations, entry_id TEXT NOT NULL, PRIMARY KEY(invocation_id,entry_id)
) STRICT;
CREATE TABLE workflow_blobs (
    digest TEXT PRIMARY KEY, size INTEGER NOT NULL CHECK(size BETWEEN 0 AND 2097152), ready INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE blob_writes (
    write_id TEXT PRIMARY KEY, digest TEXT NOT NULL REFERENCES workflow_blobs, expires_at INTEGER NOT NULL
) STRICT;
CREATE TABLE blob_refs (
    owner_id TEXT NOT NULL, digest TEXT NOT NULL REFERENCES workflow_blobs, PRIMARY KEY(owner_id,digest)
) STRICT;
CREATE INDEX blob_ref_digest ON blob_refs(digest);
`;

const protectionSchema = `
ALTER TABLE node_invocations ADD COLUMN phase TEXT;
ALTER TABLE node_invocations ADD COLUMN recovery_id TEXT;
ALTER TABLE budget_reservations ADD COLUMN invocation_id TEXT REFERENCES node_invocations;
ALTER TABLE budget_reservations ADD COLUMN phase TEXT;
UPDATE budget_reservations SET invocation_id=(SELECT invocation_id FROM node_invocations
    WHERE substr(op,1,length(invocation_id)+9)=invocation_id||'-handoff-') WHERE settled=0 AND instr(op,'-handoff-')>0;
UPDATE budget_reservations SET phase=invocation_id WHERE invocation_id IS NOT NULL;
CREATE INDEX outstanding_handoffs ON budget_reservations(invocation_id) WHERE settled=0;
ALTER TABLE node_invocations ADD COLUMN published_snapshot TEXT REFERENCES blackboard_snapshots;
ALTER TABLE node_invocations ADD COLUMN state_at INTEGER NOT NULL DEFAULT 0;
UPDATE node_invocations SET state_at=CAST(unixepoch('subsec')*1000 AS INTEGER),
    published_snapshot=(SELECT head FROM node_slots s WHERE s.branch_id=node_invocations.branch_id AND
    s.node_id=node_invocations.node_id AND s.scope_tag=node_invocations.scope_tag AND s.published_seq=node_invocations.attempt_seq);
CREATE TRIGGER workflow_state_time AFTER UPDATE OF status ON node_invocations WHEN old.status!=new.status
BEGIN UPDATE node_invocations SET state_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE invocation_id=new.invocation_id; END;
ALTER TABLE workflow_exchanges RENAME TO workflow_exchanges_v1;
CREATE TABLE workflow_exchanges (
    invocation_id TEXT NOT NULL REFERENCES node_invocations, phase TEXT NOT NULL, sequence INTEGER NOT NULL,
    exchange TEXT NOT NULL, pending BLOB, PRIMARY KEY(invocation_id,phase,sequence)
) STRICT;
INSERT INTO workflow_exchanges(invocation_id,phase,sequence,exchange) SELECT invocation_id,invocation_id,sequence,exchange FROM workflow_exchanges_v1;
DROP TABLE workflow_exchanges_v1;
ALTER TABLE audit_spans ADD COLUMN metadata TEXT;
CREATE INDEX audit_by_run ON audit_spans(run_id,span_id);
CREATE INDEX audit_parents ON audit_spans(parent_span_id);
CREATE INDEX audit_expiration ON audit_spans(expires_at);
CREATE TRIGGER audit_retention BEFORE DELETE ON audit_spans WHEN OLD.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)
BEGIN SELECT RAISE(ABORT,'AUDIT_RETENTION_ACTIVE'); END;
`;
