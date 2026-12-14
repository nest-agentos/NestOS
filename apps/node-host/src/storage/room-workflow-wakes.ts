import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createModuleLogger} from '@nestos/common';
import type {WorkflowDatabase} from './room-workflow-schema';

const log=createModuleLogger('room-workflow');
export class WorkflowWakes {
    constructor(private readonly db:WorkflowDatabase) {
        db.exec(`CREATE TABLE IF NOT EXISTS workflow_wakes (
            operation_id TEXT PRIMARY KEY REFERENCES operation_intents(operation_id),
            branch_id TEXT NOT NULL REFERENCES chain_branches(branch_id),
            discussion_id TEXT
        ) STRICT`);
    }
    enqueue(op:string,branch:string,discussion?:string) {
        this.db.prepare('INSERT INTO workflow_wakes(operation_id,branch_id,discussion_id) VALUES(?,?,?)')
            .run(op,branch,discussion ?? null);
    }
    pending() {
        return this.db.prepare(`SELECT operation_id AS operationId,run_id AS runId,branch_id AS branchId,discussion_id AS discussionId
            FROM workflow_wakes w JOIN chain_branches USING(branch_id) ORDER BY w.rowid`).all() as
            {operationId:string;runId:string;branchId:string;discussionId:string|null}[];
    }
    acknowledge(op:string) {
        this.db.prepare('DELETE FROM workflow_wakes WHERE operation_id=?').run(op);
    }
}

/** Probe only the local outbox, without opening application services or migrating unrelated projects. */
export async function pendingWorkflowProjects(root:string) {
    const projects=await readdir(root,{withFileTypes:true}).catch((error:NodeJS.ErrnoException)=>{
        if (error.code==='ENOENT') return [];
        throw error;
    });
    const sqlite='node:sqlite';
    const {DatabaseSync}=await import(sqlite) as {DatabaseSync:new (path:string,options:{readOnly:boolean})=>WorkflowDatabase};
    const pending:string[]=[];
    for (const project of projects) {
        if (!project.isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(project.name)) continue;
        let db:WorkflowDatabase|undefined;
        try {
            db=new DatabaseSync(join(root,project.name,'workflows.sqlite'),{readOnly:true});
            if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_wakes'").get()) continue;
            if (db.prepare('SELECT 1 FROM workflow_wakes LIMIT 1').get()) pending.push(project.name);
        } catch {log.warn('workflow.recovery',{stage:'probe',result:'failure',code:'WORKFLOW_OUTBOX_UNAVAILABLE'});}
        finally {db?.close();}
    }
    return pending;
}
