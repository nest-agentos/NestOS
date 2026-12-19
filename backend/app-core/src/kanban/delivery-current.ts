import {publishSettlement,rebuildSettlements} from './review-settlement-index';
import {publishConversations,rebuildConversations} from './conversation-index';
import type {ISeqFileTransaction} from '@nestos/vfs-core';
import {deliveryKey,deliveryStatus,reviewCleanupKey,type AutomaticDeliveryState} from '@nestos/kanban/integration';
import {publishVerification,rebuildVerification,aggregateFinalization,cleanupReviewStatus,developmentDeliveryPolicy} from '@nestos/kanban-development';
import type {ManagementContribution,ManagementScope} from '../presets/kanban-management-scope-catalog';

const list='management-operation-scopes:',scope='management-operation-scope:',integrated='management-integrated:';
const keys=[list,integrated,'automatic-delivery:','review-cleanup:'];
type Target=[string,string];
type Tx=ISeqFileTransaction;
type Current={covered:string[];status:ReturnType<typeof aggregateFinalization>};
export const currentDeliveryKey=(board:string,item:string)=>'management-current/1/'+JSON.stringify([board,item]);

function targetOf(key:string,value:unknown):Target|undefined{
    if(key.startsWith(scope)){
        const row=value as ManagementScope;
        if(row?.boardId&&row.ownerId)return [row.boardId,row.ownerId];
        return;
    }
    const prefix=keys.find(prefix=>key.startsWith(prefix));
    if(!prefix||key[prefix.length]!=='[')return;
    const ids=JSON.parse(key.slice(prefix.length));
    if(Array.isArray(ids)&&typeof ids[0]==='string'&&typeof ids[1]==='string')return [ids[0],ids[1]];
}

async function currentStatus(tx:Tx,path:string,[board,item]:Target,scopes:ManagementScope[]){
    const pending=scopes.filter(row=>!row.completed&&row.stage!=='cleaned');
    if(!pending.length)return aggregateFinalization([]);
    const lookups=pending.map(row=>[reviewCleanupKey(board,item,row.id),deliveryKey(board,item,row.id)]);
    const data=await tx.getEntries(path,lookups.flat());
    const statuses:Current['status'][]=[];
    for(const [cleanup,automatic] of lookups){
        const blocked=cleanupReviewStatus(data[cleanup]?JSON.parse(data[cleanup]):undefined);
        if(blocked){statuses.push(blocked);continue;}
        if(!data[automatic])return;
        const state:AutomaticDeliveryState=JSON.parse(data[automatic]);
        statuses.push(deliveryStatus({...state,steps:state.steps??developmentDeliveryPolicy.steps}));
    }
    return aggregateFinalization(statuses);
}

async function project(tx:Tx,path:string,target:Target,raw:string):Promise<Current|undefined>{
    const [board,item]=target,ids:string[]=JSON.parse(raw);
    if(!ids.length)return;
    const data=await tx.getEntries(path,ids.map(id=>scope+id));
    const scopes:ManagementScope[]=ids.map(id=>JSON.parse(data[scope+id]??'null'));
    if(scopes.some((row,i)=>!row||!Array.isArray(row.contributors)||row.id!==ids[i]||row.boardId!==board||row.ownerId!==item||row.stage==='prepared'))return;
    const status=await currentStatus(tx,path,target,scopes);
    if(!status)return;
    const attempts=[...new Set(scopes.flatMap(row=>row.contributors.map(c=>c.dispatchId??c.itemId)))];
    const refs=attempts.map(id=>integrated+JSON.stringify([board,item,id]));
    const receipts=await tx.getEntries(path,refs);
    return {status,covered:attempts.filter((_,i)=>receipts[refs[i]]&&JSON.parse(receipts[refs[i]]))};
}

async function refresh(tx:Tx,path:string,target:Target,raw:string){
    const key=currentDeliveryKey(...target),row=await project(tx,path,target,raw);
    if(row)await tx.setEntry(path,key,JSON.stringify(row));
    else await tx.deleteEntry(path,key);
}

// Only domain writes and the one-time migration maintain this read model.
export const deliveryProjection={
    version:'management-current/1+verification/1+conversation/1+settled/1+entry/1',
    async publish(tx:Tx,path:string,changes:ReadonlyMap<string,unknown>){
        await publishVerification(tx,path,changes);
        await publishConversations(tx,path,changes);
    },
    async rebuild(tx:Tx,path:string){
        await rebuildVerification(tx,path);
        await rebuildSettlements(tx,path);
        await rebuildConversations(tx,path);
        const rows:Array<[Target,string]>=[];
        await tx.walkEntries(path,entry=>{
            const target=targetOf(entry.key,undefined);
            if(target)rows.push([target,entry.value]);
            return true;
        },{keyPrefix:list});
        for(const [target,raw] of rows)await refresh(tx,path,target,raw);
    },
    async update(tx:Tx,path:string,key:string,value:unknown){
        await publishSettlement(tx,path,key,value);
        const target=targetOf(key,value);
        if(!target)return;
        const raw=await tx.getEntry(path,list+JSON.stringify(target));
        if(raw)await refresh(tx,path,target,raw);
    }
};

export async function currentDelivery(read:{get<T>(key:string):Promise<T|undefined>},board:string,item:string,
    groups:Map<string,ManagementContribution[]>|undefined){
    const row=await read.get<Current>(currentDeliveryKey(board,item));
    if(!row)return;
    const covered=new Set(row.covered);
    for(const contributors of groups?.values()??[]){
        if(contributors.some(c=>!covered.has(c.dispatchId??c.itemId)))return;
    }
    return row.status;
}
