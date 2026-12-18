import assert from 'node:assert/strict';
import {createVFS} from '../../libraries/vfs-core/src';
import {createKanbanModule,SeqKanbanStore} from '../../libraries/kanban/src';
import type {KanbanProjectRecord} from '../../libraries/kanban/src/contracts';
import {actor,board,withFixture} from './fixture';

const project=(i:number)=>({system:'projects',id:'p'+(i%6)});
function record(_:unknown,i:number):KanbanProjectRecord{
    return {id:'r'+i,kind:i<120?'decision':'log',title:'Title '+i,content:'body',itemIds:['t'+i],sources:[],
        createdAt:i+1,updatedAt:i+1,revision:1,author:actor,origin:'manual',status:'confirmed',externalRefs:[project(i)]};
}

async function seed(store:SeqKanbanStore){
    const service=createKanbanModule({actor,store,authorize:async()=>{},log(){}});
    await service.create({id:board,title:'Board',scope:{kind:'system'},members:[
        {...actor,responsibility:'Manage',roles:['coordinator','reviewer']}
    ]});
    await store.update(board,'seed','seed',state=>{
        state!.records=Array.from({length:200},record);
        state!.board.items=Array.from({length:500},(_,i)=>({id:'t'+i,participants:[],status:'completed' as const,
            readyAt:1,workUnits:1,revision:1,createdAt:1,updatedAt:2,title:'Item '+i,responsibility:'Check',acceptance:'OK'}));
        return state!;
    });
    return {all:()=>service.decisionRecords!(board,{}),project:()=>service.decisionRecords!(board,{resource:project(1)}),
        logs:()=>service.records(board,{kind:'log',limit:50}),catalog:()=>service.catalog()};
}

async function measure(read:()=>Promise<unknown>,size:()=>number){
    const before=size(),times:number[]=[];
    let result;
    for(let i=0;i<11;i++){
        const start=performance.now();
        result=await read();
        times.push(performance.now()-start);
    }
    const first=times.shift()!,median=times.sort((a,b)=>a-b)[5];
    return {result:JSON.parse(JSON.stringify(result)),bytes:(size()-before)/11,first,median};
}

void withFixture(0,async open=>{
    const {manager}=await createVFS({rootBackend:await open()});
    try{
        const fs=await manager.openFileSystem('/'),store=await SeqKanbanStore.open(fs);
        const queries=await seed(store),seq=fs.meta.seq!,get=seq.getEntries.bind(seq);
        let bytes=0;
        seq.getEntries=async(path,keys)=>{
            const data=await get(path,keys);
            for(const value of Object.values(data))bytes+=Buffer.byteLength(value);
            return data;
        };
        const indexed=store.indexedList.bind(store);
        for(const [name,read] of Object.entries(queries)){
            store.indexedList=async()=>undefined;
            const {result:baseline,...full}=await measure(read,()=>bytes);
            store.indexedList=indexed;
            const {result,...split}=await measure(read,()=>bytes);
            assert.deepEqual(result,baseline);
            console.log({name,full,split});
        }
    }finally{await manager.dispose();}
});
