import {AsyncLocalStorage} from 'node:async_hooks';
import {performance} from 'node:perf_hooks';
import type {RowDatabase} from '@nestos/vfsdriver-local';

type Profile={reads:number;metadata:number;control:number;writes:number;duration:number;failures:number};
const scopes=new AsyncLocalStorage<Profile>();
export function profileSql<T>(run:()=>T){
    return scopes.run({reads:0,metadata:0,control:0,writes:0,duration:0,failures:0},run);
}
export function sqlTiming(){
    const p=scopes.getStore();
    if(!p||!(p.reads+p.control+p.writes))return;
    return `sqlite;dur=${p.duration.toFixed(1)};desc="reads=${p.reads} metadata=${p.metadata} control=${p.control} writes=${p.writes} failures=${p.failures}"`;
}
function measure<T>(kind:'reads'|'control'|'writes',metadata:boolean,run:()=>T){
    const p=scopes.getStore();
    if(!p)return run();
    const started=performance.now();
    p[kind]++;
    if(metadata)p.metadata++;
    try{return run();}
    catch(error){p.failures++;throw error;}
    finally{p.duration+=performance.now()-started;}
}

// Count calls on the executing connection, including reused prepared statements.
export function instrumentSql(db:RowDatabase & {close():void}):RowDatabase & {close():void}{
    return {
        get isTransaction(){return db.isTransaction;},
        get inTransaction(){return db.inTransaction;},
        close:()=>db.close(),
        exec(sql){
            const control=/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql);
            return measure(control?'control':'writes',false,()=>db.exec(sql));
        },
        prepare(sql){
            const stmt=db.prepare(sql),metadata=/\bmeta_ext\b/i.test(sql);
            return {
                get:(...args)=>measure('reads',metadata,()=>stmt.get(...args)),
                all:(...args)=>measure('reads',metadata,()=>stmt.all(...args)),
                run:(...args)=>measure('writes',false,()=>stmt.run(...args))
            };
        }
    };
}
