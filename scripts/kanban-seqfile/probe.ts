import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {setTimeout as sleep} from 'node:timers/promises';
import {board,path,prefix,type Host} from './fixture';
import {safeCode} from '../../libraries/kanban/src/runtime/diagnostics';

const now=()=>performance.now();
const current=new AsyncLocalStorage<Record<string,number>>();
function add(key:string,value:number){
    const metrics=current.getStore();
    if(metrics)metrics[key]=(metrics[key]??0)+value;
}

// Instrument only the disposable driver instance. Never capture SQL, arguments or result bodies.
interface ProbeDb {
    prepare(sql:string):{all(...args:unknown[]):unknown};
    readTransaction(operation:unknown):Promise<unknown>;
}
interface ProbeStore {serialize(run:(db:ProbeDb)=>unknown):unknown}

function observeDb(db:ProbeDb){
    const prepare=db.prepare.bind(db),read=db.readTransaction.bind(db);
    db.prepare=(sql:string)=>{
        const stmt=prepare(sql);
        return new Proxy(stmt,{get(target,field){
            if(field!=='all')return Reflect.get(target,field);
            return (...args:unknown[])=>{
                const start=now();
                try{return target.all(...args);}finally{add('sqlMs',now()-start);}
            };
        }});
    };
    db.readTransaction=async(operation:unknown)=>{
        const start=now();
        try{return await read(operation);}finally{add('holdMs',now()-start);}
    };
}

export function observe(host:Host){
    const store=host.records as unknown as ProbeStore,serialize=store.serialize.bind(store);
    const seen=new WeakSet();
    store.serialize=(run:(db:ProbeDb)=>unknown)=>{
        const start=now();
        return serialize(db=>{
            add('queueMs',now()-start);
            if(!seen.has(db)){observeDb(db);seen.add(db);}
            return run(db);
        });
    };
}

export async function batch(host:Host,keys:string[]){
    const start=now();
    const values=await host.records.readTransaction!(tx=>tx.getRecordFields!(path,keys.map(k=>prefix+k)));
    add('readMs',now()-start);
    const rows:Record<string,string>={};
    for(const [field,value] of Object.entries(values)){
        if(typeof value!=='string')throw Object.assign(new Error(),{code:'INVALID_STORAGE'});
        rows[field.slice(prefix.length)]=value;
        add('bytes',Buffer.byteLength(value));
        add('rows',1);
    }
    return rows;
}

export function stages(){
    let start=now();
    return (stage:string)=>{const end=now();add(stage+'Ms',end-start);start=end;};
}

export async function measure<T>(context:object,run:()=>Promise<T>){
    const lag=monitorEventLoopDelay({resolution:5});
    const metrics={},identity={operationId:randomUUID(),boardId:board,...context};
    lag.enable();
    await sleep(12);
    const start=now();
    try{
        const value=await current.run(metrics,run);
        const elapsedMs=now()-start;
        await sleep(12);
        const stats={...identity,result:'success',elapsedMs,...metrics,lagMs:lag.max/1e6,rss:process.memoryUsage().rss};
        console.log(JSON.stringify(stats,(_,v)=>typeof v==='number'?Math.round(v*100)/100:v));
        return value;
    }catch(error){
        console.error({...identity,result:'failure',code:safeCode(error,'READ_FAILED'),elapsedMs:now()-start});
        throw error;
    }finally{lag.disable();}
}

export async function capture<T>(run:()=>Promise<T>){
    const metrics:Record<string,number>={};
    const start=now();
    const value=await current.run(metrics,run);
    return {value,metrics,ms:performance.now()-start};
}
