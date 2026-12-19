import type {KanbanAutomationJournal} from '@nestos/kanban/integration';
import type {KanbanBatchVerificationEntry,KanbanVerificationBatch} from '@nestos/kanban/contracts';
import type {BatchVerificationWork} from './batch-verification';

export type EntrySummary=KanbanBatchVerificationEntry&{mergedAt:number};
type Batch=KanbanVerificationBatch&{work?:BatchVerificationWork[];project?:unknown};
type Changes=Parameters<KanbanAutomationJournal['updateMany']>[0];
export const summaryKey=(key:string)=>'verification-list/1/'+key;

export function publicEntry(row:EntrySummary):KanbanBatchVerificationEntry {
    const {id,boardId,recordId,recordRevision,taskBoardId,itemId,projectId,title,mergeOperationId,sourceCommit,
        state,updatedAt,batchId,version,code,evidence,repairAttempts,sessionResource,waiver}=row;
    return {id,boardId,recordId,recordRevision,taskBoardId,itemId,projectId,title,mergeOperationId,sourceCommit,
        state,updatedAt,batchId,version,code,evidence,repairAttempts,sessionResource,waiver};
}

export function publicBatch({work,project:_project,...row}:Batch,sessions?:ReadonlyMap<string,string>):KanbanVerificationBatch {
    const byId=new Map(work?.map(entry=>[entry.id,entry]));
    return {...row,items:row.items.map(item=>{
        const source=byId.get(item.id),sessionResource=sessions?.get(item.id)??source?.sessionResource;
        if(!source&&!sessionResource)return item;
        return {...item,...(source?{boardId:source.boardId,recordId:source.recordId,taskBoardId:source.taskBoardId,itemId:source.itemId}:{}),
            ...(sessionResource?{sessionResource}:{})};
    })};
}

// The journal evaluates changes in order and commits the whole batch atomically.
export function writeVerification(journal:KanbanAutomationJournal,changes:Changes){
    const writes:Changes=[];
    for(const row of changes){
        const entry=row.key.startsWith('verification-entry:');
        if(!entry&&!row.key.startsWith('verification-batch:')){writes.push(row);continue;}
        let saved:unknown;
        writes.push({key:row.key,change:previous=>saved=row.change(previous)});
        writes.push({key:summaryKey(row.key),change:()=>{
            const value=saved as BatchVerificationWork;
            return entry?{...publicEntry(value),mergedAt:value.mergedAt}:publicBatch(saved as Batch);
        }});
    }
    return journal.updateMany(writes);
}

// Only legacy entries need the full row. Execution and approval always use the original record.
async function summaries<T>(journal:KanbanAutomationJournal,keys:string[],convert:(value:T)=>T){
    const results=await journal.getMany<T>(keys.map(summaryKey));
    const missing=keys.flatMap((_,i)=>results[i]===undefined?[i]:[]);
    if(missing.length){
        const legacy=await journal.getMany<T>(missing.map(i=>keys[i]));
        missing.forEach((i,j)=>{const value=legacy[j];if(value!==undefined)results[i]=convert(value);});
    }
    return results.filter((row):row is T=>row!==undefined);
}

export function entrySummaries(journal:KanbanAutomationJournal,ids:string[]){
    return summaries<EntrySummary>(journal,ids.map(id=>'verification-entry:'+id),row=>({...publicEntry(row),mergedAt:row.mergedAt}));
}

export function batchSummaries(journal:KanbanAutomationJournal,ids:string[]){
    return summaries<KanbanVerificationBatch>(journal,ids.map(id=>'verification-batch:'+id),row=>publicBatch(row));
}

export const terminal=new Set(['passed','waived','superseded']);
export function latestWork<T extends EntrySummary>(rows:T[]):T[]{
    const byProject=new Map<string,T>();
    for(const row of rows){
        const id=JSON.stringify([row.recordId,row.taskBoardId,row.itemId,row.projectId]);
        const previous=byProject.get(id);
        if(!previous||previous.recordRevision<row.recordRevision
            ||previous.recordRevision===row.recordRevision&&previous.mergedAt<row.mergedAt)byProject.set(id,row);
    }
    return [...byProject.values()];
}
