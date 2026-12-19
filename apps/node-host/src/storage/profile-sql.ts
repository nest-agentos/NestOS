import {AsyncLocalStorage} from 'node:async_hooks';
import {performance} from 'node:perf_hooks';
import type {RowDatabase} from '@nestos/vfsdriver-local';

type Profile={groups:Record<string,number>;reads:number;metadata:number;control:number;writes:number;duration:number;failures:number};
const scopes=new AsyncLocalStorage<Profile>();
export function profileSql<T>(run:()=>T){
    return scopes.run({groups:{},reads:0,metadata:0,control:0,writes:0,duration:0,failures:0},run);
}
export function sqlTiming(){
    const p=scopes.getStore();
    if(!p||!(p.reads+p.control+p.writes))return;
    return `sqlite;dur=${p.duration.toFixed(1)};desc="reads=${p.reads} metadata=${p.metadata} control=${p.control} writes=${p.writes} failures=${p.failures}"` +
        (p.reads ? `, sql-groups;desc="${Object.entries(p.groups).map(([name,n])=>name+'/'+n).join(' ')}"` : '');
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

// Never expose SQL, paths, record keys or values in diagnostics.
function readKind(sql:string,args:unknown[]){
    if (/\bmeta_ext\b/i.test(sql)) return 'metadata';
    if (/\bvfs_rows_\d+/i.test(sql)) return 'query';
    if (!/\brecords\b/i.test(sql)) return 'other';
    if (args[0]==='/__vfs_namespace_journal__' && args.length<=3) return 'namespace';
    if (/\bIN\s*\(/i.test(sql)) return 'points';
    if (/\bORDER BY\b/i.test(sql)) return 'range';
    return 'record';
}

function read<T>(sql:string,args:unknown[],run:()=>T) {
    const p=scopes.getStore();
    if (!p) return run();
    const kind=readKind(sql,args);
    p.groups[kind]=(p.groups[kind]??0)+1;
    return measure('reads',kind==='metadata',run);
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
            const stmt=db.prepare(sql);
            return {
                get:(...args)=>read(sql,args,()=>stmt.get(...args)),
                all:(...args)=>read(sql,args,()=>stmt.all(...args)),
                run:(...args)=>measure('writes',false,()=>stmt.run(...args))
            };
        }
    };
}
