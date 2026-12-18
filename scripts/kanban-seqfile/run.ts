import {load} from './load';
import assert from 'node:assert/strict';
import {actor,board,withFixture,type Host} from './fixture';
import {batch,measure,observe,stages} from './probe';
import {readSelection,readIsolatedPage,type Source} from '../../libraries/kanban/experiments/decision-selection';
import {boardKey,boardViewKey,boardSnapshot,indexedView} from '../../libraries/kanban/src/storage-codec';
import {composePage} from '../../libraries/kanban/src/runtime/decision-page';

function sourceFor(host:Host):Source{
    let mark=stages();
    async function read(keys:string[]){
        const rows=await batch(host,keys);
        mark=stages();
        return rows;
    }
    async function full(){
        const header=boardKey(board),summary=boardViewKey(board);
        const rows=await read([header,summary]);
        const result=indexedView(boardSnapshot(rows[header],rows[summary]));
        assert(result);
        return result;
    }
    return {
        read,full,sample:stage=>mark(stage),authorize:async value=>{
            assert.equal(value.id,board);
            assert(value.members?.some(member=>member.id===actor.id));
        }
    };
}

async function query(host:Host,recordIds?:string[],thin=false){
    const source=sourceFor(host),mark=source.sample!;
    const page=thin&&!recordIds?await readIsolatedPage(board,source,{limit:20}):await originalPage(source,recordIds,thin);

    JSON.stringify(page);
    mark('serialize');
    return page;
}

async function originalPage(source:Source,recordIds:string[]|undefined,thin:boolean){
    const records=await readSelection(board,{kind:'decision',recurring:false,limit:200,recordIds},source,thin);
    const page=composePage(records,[],board,{limit:20},undefined,undefined,source.sample);
    source.sample?.('signature');
    return page;
}

async function compare(n:number){
    await withFixture(n,async(open,stats)=>{
        async function cold(){
            const host=await open();
            observe(host);
            return host;
        }
        const full=await cold();
        const page=await measure({n,stage:'P0.list'},()=>query(full));
        const late=await cold();
        assert.deepEqual(await measure({n,stage:'P1.list'},()=>query(late,undefined,true)),page);
        const ids=page.items.map(row=>row.id);
        assert.equal(ids.length,20);
        assert.equal(page.total,n);
        const control=await cold();
        const target=await measure({n,stage:'P0.targets'},()=>query(control,ids));
        assert.deepEqual(target.items,page.items);
        const slim=await cold();
        const selected=await measure({n,stage:'P1.targets'},()=>query(slim,ids,true));
        assert.deepEqual(selected,target);
        console.log(JSON.stringify({n,stage:'compare',equal:true,storage:await stats()}));
        if(process.argv.includes('--targets-load')){
            await load(n,'P0.targets.warm',target,()=>query(slim,ids));
            await load(n,'P1.targets.warm',target,()=>query(slim,ids,true));
        }
    });
}

async function main(){
    for(const n of [1000,10000,100000])await compare(n);
}
main().catch(error=>{console.error(error.name,error.code,error.stack?.split('\n').filter((s:string)=>s.startsWith('    at')).slice(0,5));process.exitCode=1;});
