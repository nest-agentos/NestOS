import type {KanbanAutomationJournal} from '@nestos/kanban/integration';
type Reader=Pick<KanbanAutomationJournal,'get'|'getMany'>;
type Pending={keys:string[];resolve:(values:unknown[])=>void;reject:(error:unknown)=>void};

// Coalesce independent reads in one microtask. No values survive the current batch.
export function finalizationReads(source:Reader):Reader {
    let waiting:Pending[]=[];
    function drain(){
        const batch=waiting;
        waiting=[];
        void resolveBatch(source,batch).catch(error=>batch.forEach(row=>row.reject(error)));
    }
    function getMany<T>(keys:string[]):Promise<Array<T|undefined>>{
        if(!keys.length)return Promise.resolve([]);
        return new Promise((resolve,reject)=>{
            if(!waiting.length)queueMicrotask(drain);
            waiting.push({keys,resolve:values=>resolve(values as Array<T|undefined>),reject});
        });
    }
    return {getMany,get:async<T>(key:string)=>(await getMany<T>([key]))[0]};
}

async function resolveBatch(source:Reader,batch:Pending[]):Promise<void>{
    const keys=[...new Set(batch.flatMap(row=>row.keys))];
    if(keys.length>256&&batch.length>1)return split(source,batch);
    try{
        const values=await source.getMany(keys);
        const byKey=new Map(keys.map((key,i)=>[key,values[i]]));
        for(const row of batch)row.resolve(row.keys.map(key=>byKey.get(key)));
    }catch(error){
        // A corrupt receipt must not hide approvals belonging to other targets.
        if(batch.length===1){batch[0].reject(error);return;}
        await split(source,batch);
    }
}
async function split(source:Reader,batch:Pending[]){
    const mid=batch.length>>1;
    await Promise.all([resolveBatch(source,batch.slice(0,mid)),resolveBatch(source,batch.slice(mid))]);
}
