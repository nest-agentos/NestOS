import {createModuleLogger} from '@nestos/common';
import {writeTransaction,type WorkflowDatabase} from './room-workflow-schema';

type Limit={rpm:number;tpm:number;slots:number};
export interface WorkflowLimits {global:Limit;project:Limit}
const defaults:WorkflowLimits={global:{rpm:600,tpm:2000000,slots:8},project:{rpm:300,tpm:1000000,slots:4}};
const permitLeaseMs=180000;
const log=createModuleLogger('room-workflow');
function failure(code:string):never {throw Object.assign(new Error(code),{code});}

export class WorkflowModelLimits {
    private readonly limits:WorkflowLimits;
    constructor(private readonly db:WorkflowDatabase,limits:WorkflowLimits=defaults) {
        for (const scope of [limits.global,limits.project]) for (const key of ['rpm','tpm','slots'] as const)
            if (!Number.isSafeInteger(scope?.[key]) || scope[key]<1) failure('INVALID_WORKFLOW_LIMIT');
        this.limits=limits;
        db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS buckets(k TEXT PRIMARY KEY,ts INTEGER,r REAL,t REAL);
            CREATE TABLE IF NOT EXISTS permits(project TEXT,op TEXT,model TEXT,expires INTEGER,ended INTEGER,PRIMARY KEY(project,op));
            CREATE INDEX IF NOT EXISTS active_permits ON permits(model,ended,expires,project);
            CREATE TABLE IF NOT EXISTS permit_tokens(project TEXT,op TEXT,amount INTEGER NOT NULL,PRIMARY KEY(project,op),
                FOREIGN KEY(project,op) REFERENCES permits(project,op) ON DELETE CASCADE);
            CREATE TABLE IF NOT EXISTS waiters(project TEXT,op TEXT,invocation TEXT,since INTEGER,PRIMARY KEY(project,op));
            CREATE INDEX IF NOT EXISTS waiting_invocations ON waiters(project,invocation);
            CREATE TABLE IF NOT EXISTS model_waiters(project TEXT,op TEXT,model TEXT,seen INTEGER,PRIMARY KEY(project,op),
                FOREIGN KEY(project,op) REFERENCES waiters(project,op) ON DELETE CASCADE);
            CREATE INDEX IF NOT EXISTS model_waiters_scope ON model_waiters(project,model,seen)`);
    }

    admit(project:string,op:string,invocation:string,provider:string,model:string,amount:number,now=Date.now()) {
        const key=JSON.stringify([provider,model]),limits=this.limits;
        if (!Number.isSafeInteger(amount) || amount<1 || amount>Math.min(limits.global.tpm,limits.project.tpm)) failure('WORKFLOW_RATE_REQUEST_TOO_LARGE');
        return writeTransaction(this.db,()=>{
            const existing=this.db.prepare('SELECT model FROM permits WHERE project=? AND op=?').get(project,op) as {model:string}|undefined;
            if (existing) return existing.model===key || failure('WORKFLOW_RATE_IDENTITY_CHANGED');
            const tickets=[this.bucket(key,'',limits.global,amount,now),this.bucket(key,project,limits.project,amount,now)];
            const head=this.db.prepare(`SELECT w.op FROM waiters w JOIN model_waiters m USING(project,op)
                WHERE m.project=? AND m.model=? AND m.seen>=? ORDER BY w.since,w.rowid LIMIT 1`)
                .get(project,key,now-15000) as {op:string}|undefined;
            if (head && head.op!==op || tickets.some(b=>!b.available)) {
                const queued=this.db.prepare('INSERT OR IGNORE INTO waiters VALUES(?,?,?,?)').run(project,op,invocation,now);
                this.db.prepare('INSERT OR REPLACE INTO model_waiters(project,op,model,seen) VALUES(?,?,?,?)').run(project,op,key,now);
                if (queued.changes) log.info('workflow.rate',{operationId:op,invocationId:invocation,stage:'admission',
                    result:'queued',code:'WORKFLOW_RATE_QUEUED',requestedTokens:amount,durationMs:0});
                return false;
            }
            for (const t of tickets) this.db.prepare('INSERT OR REPLACE INTO buckets VALUES(?,?,?,?)').run(t.id,now,t.requests-1,t.tokens-amount);
            this.db.prepare('INSERT INTO permits VALUES(?,?,?,?,0)').run(project,op,key,now+permitLeaseMs);
            this.db.prepare('INSERT INTO permit_tokens VALUES(?,?,?)').run(project,op,amount);
            const wait=this.db.prepare('DELETE FROM waiters WHERE project=? AND op=? RETURNING since').get(project,op) as {since:number}|undefined;
            if (wait) log.info('workflow.rate',{operationId:op,stage:'admit',result:'success',durationMs:now-wait.since});
            return true;
        });
    }
    private bucket(model:string,project:string,limit:Limit,amount:number,now:number) {
        const balance=this.balance(model,project,limit,now);
        const query='SELECT count(*) AS n FROM permits WHERE model=? AND ended=0 AND expires>?';
        const active=this.db.prepare(query+(project?' AND project=?':'')).get(model,now,...(project?[project]:[])) as {n:number};
        return {...balance,available:active.n<limit.slots && balance.requests>=1 && balance.tokens>=amount};
    }
    private balance(model:string,project:string,limit:Limit,now:number) {
        const id=JSON.stringify([model,project]);
        const row=this.db.prepare('SELECT * FROM buckets WHERE k=?').get(id) as {ts:number;r:number;t:number}|undefined;
        const elapsed=Math.max(0,now-(row?.ts ?? now))/60000;
        const requests=Math.min(limit.rpm,(row?.r ?? limit.rpm)+elapsed*limit.rpm),tokens=Math.min(limit.tpm,(row?.t ?? limit.tpm)+elapsed*limit.tpm);
        return {id,requests,tokens};
    }
    release(project:string,op:string,used?:number,now=Date.now()) {
        writeTransaction(this.db,()=>{
            const permit=this.db.prepare('UPDATE permits SET ended=1 WHERE project=? AND op=? AND ended=0 RETURNING model,expires')
                .get(project,op) as {model:string;expires:number}|undefined;
            const charge=this.db.prepare('DELETE FROM permit_tokens WHERE project=? AND op=? RETURNING amount')
                .get(project,op) as {amount:number}|undefined;
            if (!permit || !charge || used===undefined || !Number.isSafeInteger(used) || used<0) return;
            const difference=charge.amount-used;
            if (difference===0 || (difference>0 && now-permit.expires+permitLeaseMs>=60_000)) return;
            for (const [scope,limit] of [['',this.limits.global],[project,this.limits.project]] as const) {
                const {id,requests,tokens}=this.balance(permit.model,scope,limit,now);
                this.db.prepare('INSERT OR REPLACE INTO buckets VALUES(?,?,?,?)')
                    .run(id,now,requests,Math.min(limit.tpm,tokens+difference));
            }
        });
    }
    withdraw(project:string,invocation:string) {this.db.prepare('DELETE FROM waiters WHERE project=? AND invocation=?').run(project,invocation);}
    waiting(project:string) {return new Set(this.db.prepare('SELECT DISTINCT invocation FROM waiters WHERE project=?').all(project).map(r=>(r as {invocation:string}).invocation));}
    collect(now:number) {
        this.db.prepare('DELETE FROM permits WHERE expires<?').run(now-86400000);
        this.db.prepare('DELETE FROM waiters WHERE since<?').run(now-86400000);
    }
    close(){this.db.close();}
}
