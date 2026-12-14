import {createModuleLogger} from '@nestos/common';
import {writeTransaction,type WorkflowDatabase} from './room-workflow-schema';

type Limit={rpm:number;tpm:number;slots:number};
export interface WorkflowLimits {global:Limit;project:Limit}
const defaults:WorkflowLimits={global:{rpm:600,tpm:2000000,slots:8},project:{rpm:300,tpm:1000000,slots:4}};
type Request={project:string;op:string;invocation:string;key:string;amount:number;now:number};
type Permit={model:string;invocation:string|null;expires:number;ended:number;amount:number|null};
type Usage=number|'undispatched';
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
            CREATE TABLE IF NOT EXISTS permit_owners(project TEXT,op TEXT,invocation TEXT NOT NULL,PRIMARY KEY(project,op),
                FOREIGN KEY(project,op) REFERENCES permits(project,op) ON DELETE CASCADE);
            CREATE TABLE IF NOT EXISTS waiters(project TEXT,op TEXT,invocation TEXT,since INTEGER,PRIMARY KEY(project,op));
            CREATE INDEX IF NOT EXISTS waiting_invocations ON waiters(project,invocation);
            CREATE TABLE IF NOT EXISTS model_waiters(project TEXT,op TEXT,model TEXT,seen INTEGER,PRIMARY KEY(project,op),
                FOREIGN KEY(project,op) REFERENCES waiters(project,op) ON DELETE CASCADE);
            CREATE INDEX IF NOT EXISTS model_waiters_scope ON model_waiters(project,model,seen)`);
    }

    private permit(project:string,op:string,invocation:string,key:string) {
        const permit=this.db.prepare(`SELECT p.model,p.expires,p.ended,o.invocation,t.amount FROM permits p
            LEFT JOIN permit_owners o USING(project,op) LEFT JOIN permit_tokens t USING(project,op)
            WHERE p.project=? AND p.op=?`).get(project,op) as Permit|undefined;
        if (permit && (permit.model!==key || permit.invocation!==null && permit.invocation!==invocation))
            failure('WORKFLOW_RATE_IDENTITY_CHANGED');
        return permit;
    }

    /** A settlement may outlive its lease. Never reserve capacity to read a recorded result. */
    verifyReceipt(project:string,op:string,invocation:string,provider:string,model:string) {
        this.permit(project,op,invocation,JSON.stringify([provider,model]));
    }

    admit(project:string,op:string,invocation:string,provider:string,model:string,amount:number,now=Date.now()) {
        const key=JSON.stringify([provider,model]),limits=this.limits;
        if (!Number.isSafeInteger(amount) || amount<1 || amount>Math.min(limits.global.tpm,limits.project.tpm)) failure('WORKFLOW_RATE_REQUEST_TOO_LARGE');
        return writeTransaction(this.db,()=>{
            const permit=this.permit(project,op,invocation,key);
            if (permit?.ended===2) failure('WORKFLOW_MODEL_ALREADY_SETTLED');
            if (permit?.ended===0 && permit.expires>now) {
                if (permit.amount!==null && amount>permit.amount) failure('WORKFLOW_RATE_IDENTITY_CHANGED');
                return true;
            }
            const request={project,op,invocation,key,amount,now};
            const tickets=[this.bucket(key,'',limits.global,amount,now),this.bucket(key,project,limits.project,amount,now)];
            if (!this.atHead(request) || tickets.some(b=>!b.available)) return this.enqueue(request);
            for (const t of tickets) this.db.prepare('INSERT OR REPLACE INTO buckets VALUES(?,?,?,?)').run(t.id,now,t.requests-1,t.tokens-amount);
            this.grant(request);
            return true;
        });
    }

    private atHead({project,op,invocation,key,now}:Request) {
        const waiting=this.db.prepare(`SELECT w.invocation,m.model FROM waiters w JOIN model_waiters m USING(project,op)
            WHERE w.project=? AND w.op=?`).get(project,op) as {invocation:string;model:string}|undefined;
        if (waiting && (waiting.invocation!==invocation || waiting.model!==key)) failure('WORKFLOW_RATE_IDENTITY_CHANGED');
        const head=this.db.prepare(`SELECT w.op FROM waiters w JOIN model_waiters m USING(project,op)
            WHERE m.project=? AND m.model=? AND m.seen>=? ORDER BY w.since,w.rowid LIMIT 1`)
            .get(project,key,now-15000) as {op:string}|undefined;
        return !head || head.op===op;
    }

    private enqueue({project,op,invocation,key,now,amount}:Request) {
        const queued=this.db.prepare('INSERT OR IGNORE INTO waiters VALUES(?,?,?,?)').run(project,op,invocation,now);
        this.db.prepare('INSERT OR REPLACE INTO model_waiters(project,op,model,seen) VALUES(?,?,?,?)').run(project,op,key,now);
        if (queued.changes) log.info('workflow.rate',{operationId:op,invocationId:invocation,stage:'admission',
            result:'queued',code:'WORKFLOW_RATE_QUEUED',requestedTokens:amount,durationMs:0});
        return false;
    }

    private grant({project,op,invocation,key,now,amount}:Request) {
        this.db.prepare(`INSERT INTO permits(project,op,model,expires,ended) VALUES(?,?,?,?,0)
            ON CONFLICT(project,op) DO UPDATE SET expires=excluded.expires,ended=0`).run(project,op,key,now+permitLeaseMs);
        this.db.prepare('INSERT OR IGNORE INTO permit_owners VALUES(?,?,?)').run(project,op,invocation);
        this.db.prepare('INSERT OR REPLACE INTO permit_tokens VALUES(?,?,?)').run(project,op,amount);
        const wait=this.db.prepare('DELETE FROM waiters WHERE project=? AND op=? RETURNING since').get(project,op) as {since:number}|undefined;
        if (wait) log.info('workflow.rate',{operationId:op,invocationId:invocation,stage:'admit',result:'success',durationMs:now-wait.since});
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
    release(project:string,op:string,used?:Usage,now=Date.now()) {
        writeTransaction(this.db,()=>{
            // Keep retryable releases (1) distinct from observed receipts (2).
            const permit=this.db.prepare('UPDATE permits SET ended=? WHERE project=? AND op=? AND ended=0 RETURNING model,expires')
                .get(typeof used==='number'?2:1,project,op) as {model:string;expires:number}|undefined;
            if (!permit) return;
            this.db.prepare('DELETE FROM waiters WHERE project=? AND op=?').run(project,op);
            const charge=this.db.prepare('DELETE FROM permit_tokens WHERE project=? AND op=? RETURNING amount')
                .get(project,op) as {amount:number}|undefined;
            if (charge && used!==undefined) this.reconcile(project,permit,charge.amount,used,now);
        });
    }
    private reconcile(project:string,permit:Pick<Permit,'model'|'expires'>,amount:number,used:Usage,now:number) {
        if (typeof used==='number' && (!Number.isSafeInteger(used) || used<0)) return;
        const difference=used==='undispatched'?amount:amount-used;
        if (difference===0 || (difference>0 && now-permit.expires+permitLeaseMs>=60_000)) return;
        const refund=used==='undispatched'?1:0;
        for (const [scope,limit] of [['',this.limits.global],[project,this.limits.project]] as const) {
            const {id,requests,tokens}=this.balance(permit.model,scope,limit,now);
            this.db.prepare('INSERT OR REPLACE INTO buckets VALUES(?,?,?,?)')
                .run(id,now,Math.min(limit.rpm,requests+refund),Math.min(limit.tpm,tokens+difference));
        }
    }
    withdraw(project:string,invocation:string) {this.db.prepare('DELETE FROM waiters WHERE project=? AND invocation=?').run(project,invocation);}
    waiting(project:string) {return new Set(this.db.prepare('SELECT DISTINCT invocation FROM waiters WHERE project=?').all(project).map(r=>(r as {invocation:string}).invocation));}
    collect(now:number) {
        this.db.prepare('DELETE FROM permits WHERE expires<?').run(now-86400000);
        this.db.prepare('DELETE FROM waiters WHERE since<?').run(now-86400000);
    }
    close(){this.db.close();}
}
