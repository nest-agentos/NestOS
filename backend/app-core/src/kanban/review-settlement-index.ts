import type {ISeqFileTransaction} from '@nestos/vfs-core';
import type {ReviewJob} from '@nestos/kanban-development';
import {jobKey,type KanbanAutomationJournal} from '@nestos/kanban/integration';

const prefix=jobKey('');
const key=(id:string)=>'review-settled/1/'+id;
type Reader=Pick<KanbanAutomationJournal,'getMany'>;

export async function publishSettlement(tx:ISeqFileTransaction,path:string,source:string,value:unknown){
    if(!source.startsWith(prefix))return;
    const settled=(value as ReviewJob|undefined)?.phase==='settled';
    await tx.setEntry(path,key(source.slice(prefix.length)),JSON.stringify(settled));
}

export async function rebuildSettlements(tx:ISeqFileTransaction,path:string){
    const rows:Array<[string,boolean]>=[];
    await tx.walkEntries(path,row=>{
        rows.push([key(row.key.slice(prefix.length)),JSON.parse(row.value)?.phase==='settled']);
        return true;
    },{keyPrefix:prefix});
    for(const [id,settled] of rows)await tx.setEntry(path,id,JSON.stringify(settled));
}

export async function jobsSettled(reader:Reader,ids:string[],indexed:boolean){
    if(!ids.length)return true;
    if(indexed){
        const flags=await reader.getMany<boolean>(ids.map(key));
        if(flags.length===ids.length&&flags.every(flag=>typeof flag==='boolean'))return flags.every(Boolean);
    }
    const jobs=await reader.getMany<ReviewJob>(ids.map(jobKey));
    return jobs.every(job=>job?.phase==='settled');
}
