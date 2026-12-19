import type {KanbanJournalOptions,KanbanAutomationJournal} from '@nestos/kanban/integration';
import type {KanbanProjectVerificationTask} from '@nestos/kanban/contracts';
import type {BoardIndex,BatchVerificationWork} from './batch-verification';
import {projectVerificationTasks} from './batch-verification-project-tasks';
import {summaryKey,latestWork,terminal,batchSummaries,publicEntry,publicBatch,type EntrySummary} from './verification-reads';
import {requireValue} from './validation';

type Tx=Parameters<NonNullable<KanbanJournalOptions['projection']>['rebuild']>[0];
const prefix='verification-board:';
export const viewKey=(board:string)=>'verification-current/1/'+board;
const windowKey=(board:string,id:string)=>'verification-window/1/'+JSON.stringify([board,id]);
type Window={ids:string[];before?:string};
export interface VerificationView{
    pending:EntrySummary[];projects:string[];tasks:KanbanProjectVerificationTask[];
    automaticRepair:boolean;timeoutSeconds?:number;first:Window;
}

function reader(tx:Tx,path:string){
    return {async getMany<T>(keys:string[]){
        const values=keys.length?await tx.getEntries(path,keys):{};
        return keys.map(key=>values[key]?JSON.parse(values[key]) as T:undefined);
    }};
}

async function pendingRows(tx:Tx,path:string,board:string,index:BoardIndex){
    const read=reader(tx,path);
    const entries=(ids:string[])=>read.getMany<BatchVerificationWork>(ids.map(id=>'verification-entry:'+id));
    const active=await entries(index.entries);
    const keys=active.flatMap(row=>row?['verification-record:'+JSON.stringify([board,row.recordId])]:[]);
    const slots=await read.getMany<string[]>([...new Set(keys)]);
    const ids=new Set(index.entries),older=[...new Set(slots.flatMap(slot=>slot??[]))].filter(id=>!ids.has(id));
    const all=[...active,...await entries(older)].flatMap(row=>row?[row]:[]);
    return latestWork(all).filter(row=>ids.has(row.id)&&!terminal.has(row.state))
        .map(row=>({...publicEntry(row),mergedAt:row.mergedAt}));
}

function windowAt(history:string[],start:number):Window{
    const ids=history.slice(start,start+20);
    return {ids,before:start+ids.length<history.length?ids.at(-1):undefined};
}

async function publish(tx:Tx,path:string,board:string,index:BoardIndex,rebuild=false){
    const pending=await pendingRows(tx,path,board,index),projects=index.projects??[];
    const tasks=await projectVerificationTasks(reader(tx,path),projects,pending,index.projectChecks??{},false);
    const view:VerificationView={pending,projects,tasks,automaticRepair:index.autoRepair===true,
        timeoutSeconds:index.timeoutSeconds,first:windowAt(index.history,0)};
    // History is prepend-only. Existing cursor windows are immutable.
    for(const [i,id] of index.history.entries()){
        const key=windowKey(board,id);
        if(!rebuild&&await tx.getEntry(path,key))break;
        await tx.setEntry(path,key,JSON.stringify(windowAt(index.history,i+1)));
    }
    await tx.setEntry(path,viewKey(board),JSON.stringify(view));
}

async function rebuildEntrySummaries(tx:Tx,path:string){
    const rows:Array<[string,string]>=[];
    await tx.walkEntries(path,row=>{
        const entry:BatchVerificationWork=JSON.parse(row.value);
        rows.push([summaryKey(row.key),JSON.stringify({...publicEntry(entry),mergedAt:entry.mergedAt})]);
        return true;
    },{keyPrefix:'verification-entry:'});
    for(const [key,value] of rows)await tx.setEntry(path,key,value);
}

export async function rebuildVerification(tx:Tx,path:string){
    await rebuildEntrySummaries(tx,path);
    const boards:string[]=[];
    await tx.walkEntries(path,row=>{boards.push(row.key.slice(prefix.length));return true;},{keyPrefix:prefix});
    for(const board of boards)await publish(tx,path,board,JSON.parse((await tx.getEntry(path,prefix+board))!),true);
}

export async function publishVerification(tx:Tx,path:string,changes:ReadonlyMap<string,unknown>){
    const boards=new Set<string>();
    for(const [key,value] of changes){
        if(key.startsWith(prefix))boards.add(key.slice(prefix.length));
        if(key.startsWith('verification-entry:')){
            const entry=value as BatchVerificationWork;
            boards.add(entry.boardId);
            if(!changes.has(summaryKey(key)))await tx.setEntry(path,summaryKey(key),JSON.stringify({...publicEntry(entry),mergedAt:entry.mergedAt}));
        }
        if(key.startsWith('verification-record:'))boards.add(JSON.parse(key.slice('verification-record:'.length))[0]);
    }
    for(const board of boards){
        const index=await tx.getEntry(path,prefix+board);
        if(index)await publish(tx,path,board,JSON.parse(index));
    }
}

export async function readVerificationWindow(journal:KanbanAutomationJournal,view:VerificationView,board:string,before:string|undefined,
    selected:string|undefined,names:ReadonlyMap<string,string>|undefined,paused:boolean,canWaive:boolean,defaultTimeout:number){
    const window=before?await journal.get<Window>(windowKey(board,before)):view.first;
    requireValue(window,'CURSOR_STALE');
    if(selected)requireValue(await journal.get(windowKey(board,selected)),'BATCH_VERIFICATION_NOT_FOUND');
    const ids=selected?[...new Set([selected,...window.ids])]:window.ids;
    const batches=await batchSummaries(journal,ids);
    const sessions=new Map(view.pending.flatMap(row=>row.sessionResource?[[row.id,row.sessionResource] as const]:[]));
    const projectTasks=view.tasks.map(task=>({...task,projectName:names?.get(task.projectId),
        state:paused&&task.pending&&task.state!=='verifying'?'paused' as const:task.state}));
    return {entries:view.pending.map(publicEntry),batches:batches.map(row=>publicBatch(row,sessions)),projectTasks,
        automaticRepair:view.automaticRepair,timeoutSeconds:view.timeoutSeconds??defaultTimeout,canWaive,before:window.before};
}
