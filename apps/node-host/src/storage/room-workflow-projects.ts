import {pendingWorkflowProjects} from './room-workflow-wakes';
import {stat} from 'node:fs/promises';
import {join} from 'node:path';
import {createModuleLogger} from '@nestos/common';
import {SqliteRoomWorkflowStore} from './room-workflow-store';

const log=createModuleLogger('room-workflow');
export class WorkflowProjects {
    private readonly stores=new Map<string,Promise<SqliteRoomWorkflowStore>>();
    private timer?: ReturnType<typeof setInterval>;
    private closed=false;
    constructor(private readonly directory:string) {}

    open=Object.assign((project:string) => {
        if (this.closed) throw new Error('WORKFLOW_STORE_CLOSED');
        const existing=this.stores.get(project);
        if (existing) return existing;
        const pending=SqliteRoomWorkflowStore.open(join(this.directory,'room-workflows'),project,Number(process.env.NESTOS_WORKFLOW_AUDIT_TTL_MS ?? 30*86400_000));
        this.stores.set(project,pending);
        void pending.catch(()=>this.stores.delete(project));
        this.timer ??= setInterval(()=>this.collect(),300_000).unref();
        return pending;
    },{pendingProjects:()=>pendingWorkflowProjects(join(this.directory,'room-workflows')),exists:async(project:string)=>{
        if(this.stores.has(project)) return true;
        try {return (await stat(join(this.directory,'room-workflows',project,'workflows.sqlite'))).isFile();}
        catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT') return false;throw error;}
    }});

    private collect(): void {
        for (const store of this.stores.values()) void store.then(db=>{
            if (!this.closed) {db.replay.collect();db.blobs.collect(Date.now()-3_600_000);db.audit.collect();db.limits.collect(Date.now());}
        }).catch(()=>log.warn('workflow.storage',{stage:'collect',result:'failure',code:'WORKFLOW_GC_FAILED'}));
    }

    async close() {
        this.closed=true;
        clearInterval(this.timer);
        for (const result of await Promise.allSettled(this.stores.values())) if (result.status==='fulfilled') result.value.close();
        this.stores.clear();
    }
}
