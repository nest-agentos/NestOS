import type {WorkflowAudit} from './room-workflow-audit';
import type {RoomWorkflowBlobs} from './room-workflow-blobs';
import {writeTransaction,type WorkflowDatabase} from './room-workflow-schema';

type ReplayRow={owner:string;sha:string;invocation:string|null;input:number};

/** Keep protected resumes readable through crashes and suspended human checkpoints. */
export class WorkflowReplay {
    constructor(private db:WorkflowDatabase,private blobs:RoomWorkflowBlobs,private audit:WorkflowAudit,private retention:number) {}

    read<T>(owner:string,sha:string):T {
        return this.audit.decrypt(owner,this.blobs.readBytes(owner,sha)) as T;
    }

    attach(owner:string,sha:string,invocation:string|null) {
        this.blobs.attach(owner,sha);
        this.db.prepare('INSERT OR IGNORE INTO workflow_replay VALUES(?,?,?)').run(owner,invocation,Date.now()+this.retention);
    }

    async migrate() {
        for (;;) {
            const rows=this.legacyRows();
            if (!rows.length) return;
            for (const row of rows) await this.migrateRow(row);
        }
    }

    private legacyRows():ReplayRow[] {
        return this.db.prepare(`SELECT owner_id AS owner,digest AS sha,invocation_id AS invocation,input FROM (
            SELECT b.*,x.invocation_id,0 AS input FROM workflow_exchanges x JOIN blob_refs b
            ON b.owner_id=x.phase||'-exchange-'||x.sequence AND b.digest=x.exchange
            UNION ALL SELECT b.*,r.invocation_id,1 AS input FROM operation_intents i JOIN blob_refs b
            ON b.owner_id=i.operation_id AND i.receipt=json_quote(b.digest)
            LEFT JOIN budget_reservations r ON r.op=substr(b.owner_id,1,length(b.owner_id)-6)
            WHERE b.owner_id LIKE '%-handoff-%-input'
        ) WHERE NOT EXISTS (SELECT 1 FROM workflow_replay WHERE owner=owner_id) LIMIT 32`).all() as ReplayRow[];
    }

    private async migrateRow(row:ReplayRow) {
        const bytes=writeTransaction(this.db,()=>{
            if (this.db.prepare('SELECT 1 FROM workflow_replay WHERE owner=?').get(row.owner)) return;
            return this.audit.encrypt(row.owner,this.blobs.readJson<unknown>(row.owner,row.sha));
        });
        if (!bytes) return;
        const sha=await this.blobs.write(bytes);
        writeTransaction(this.db,()=>{
            if (this.db.prepare('SELECT 1 FROM workflow_replay WHERE owner=?').get(row.owner)) return;
            this.attach(row.owner,sha,row.invocation);
            if (row.input) this.db.prepare('UPDATE operation_intents SET receipt=json_quote(?) WHERE operation_id=?').run(sha,row.owner);
            else this.db.prepare("UPDATE workflow_exchanges SET exchange=? WHERE phase||'-exchange-'||sequence=? AND exchange=?").run(sha,row.owner,row.sha);
            this.db.prepare('DELETE FROM blob_refs WHERE owner_id=? AND digest=?').run(row.owner,row.sha);
        });
    }

    collect(now=Date.now()) {
        writeTransaction(this.db,()=>{
            const expired=this.db.prepare(`SELECT owner FROM workflow_replay r LEFT JOIN node_invocations i USING(invocation_id)
                WHERE expires_at<=? AND (i.status IN ('completed','partial_completed','blocked','canceled') AND i.state_at<=?
                OR (r.invocation_id IS NULL AND NOT EXISTS (SELECT 1 FROM node_invocations WHERE status NOT IN ('completed','partial_completed','blocked','canceled')))) LIMIT 256`)
                .all(now,now-this.retention) as {owner:string}[];
            for (const {owner} of expired) {
                this.db.prepare('DELETE FROM blob_refs WHERE owner_id=?').run(owner);
                this.db.prepare('DELETE FROM workflow_replay WHERE owner=?').run(owner);
            }
        });
    }
}
