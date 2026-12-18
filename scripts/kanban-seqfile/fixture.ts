import {mkdtemp,rm,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {LocalFSBackend} from '../../libraries/vfsdriver-local/src/localfs-backend';
import {SEQ_FIELD_PREFIX} from '../../libraries/vfs-core/src/interfaces/capabilities/seq-file';
import {createBoardState} from '../../libraries/kanban/src/board';
import {boardKey,boardViewKey,encodeBoardHead} from '../../libraries/kanban/src/storage-codec';
import {decisionIndexRows,decisionIndexMetaKey} from '../../libraries/kanban/src/decision-index';
import type {KanbanRecordSummary} from '../../libraries/kanban/src/contracts';

const Database=createRequire(join(process.cwd(),'libraries/vfsdriver-local/package.json'))('better-sqlite3');
export const path='/boards.seq',board='b',prefix=SEQ_FIELD_PREFIX;
export const actor={kind:'human',id:'owner'} as const;
export type Host=LocalFSBackend;

function fixture(n:number) {
    const state=createBoardState({id:board,title:'Fixture',scope:{kind:'system'},members:[
        {...actor,responsibility:'Review',roles:['coordinator','reviewer']}
    ]},actor,1);
    const generation='sample';
    const recordIndex=Array.from({length:n},(_,i):KanbanRecordSummary=>({
        kind:'decision',id:'r'+i,number:1+(i*9013)%n,status:i%5?'confirmed':'draft',title:'Task '+i,
        createdAt:i>>1,updatedAt:i,revision:1,itemIds:[],sessionIds:[],author:actor,origin:'manual'
    }));
    const {board:_,sequence:__,...rest}=state;
    const manifest={generation,boardId:board,state:{...rest,records:[]},itemIndex:[],recordIndex};
    const {counts,rows}=decisionIndexRows(board,recordIndex);
    rows[boardKey(board)]=encodeBoardHead(state,generation);
    rows[boardViewKey(board)]=JSON.stringify(manifest);
    rows[decisionIndexMetaKey(board)]=JSON.stringify({generation,counts});
    return Object.fromEntries(Object.entries(rows).map(([key,value])=>[prefix+key,value]));
}

export async function withFixture(n:number,run:(open:()=>Promise<Host>,stats:()=>Promise<unknown>)=>Promise<void>){
    const root=await mkdtemp(join(tmpdir(),'kanban-reads-'));
    const config={rootDir:join(root,'data'),sidecarDir:join(root,'meta')};
    let host=new LocalFSBackend(config);
    async function open(){
        await host.close();
        host=new LocalFSBackend(config);
        await host.init();
        return host;
    }
    try{
        await host.init();
        await host.records.setRecordFields!(path,fixture(n));
        await run(open,()=>walStats(join(config.sidecarDir,'index.db')));
    }finally{
        try{await host.close();}finally{await rm(root,{recursive:true,force:true});}
    }
}

async function walStats(file:string){
    const wal=(await stat(file+'-wal').catch(()=>({size:0}))).size;
    const db=new Database(file,{fileMustExist:true});
    try{return {wal,checkpoint:db.pragma('wal_checkpoint(PASSIVE)')};}finally{db.close();}
}
