import {sha256HexSync} from '@nestos/common';
import type {KanbanBatchVerificationEntry,KanbanProjectVerificationTask} from '@nestos/kanban/contracts';
import type {KanbanAutomationJournal} from '@nestos/kanban/integration';

type SavedTask=Pick<KanbanProjectVerificationTask,'id'|'projectId'|'createdAt'>;
type State=KanbanProjectVerificationTask['state'];

const taskIdentity=(projectId:string)=>'verify-project-'+sha256HexSync(projectId);
const taskKey=(projectId:string)=>'verification-project-task:'+taskIdentity(projectId);

export function ensureProjectTask(projectId:string,createdAt:number){
    return {key:taskKey(projectId),change:(previous:unknown)=>previous??{id:taskIdentity(projectId),projectId,createdAt}};
}

export async function projectVerificationTasks(journal:Pick<KanbanAutomationJournal,'getMany'>,projects:string[],
    pending:KanbanBatchVerificationEntry[],checks:Record<string,number>,paused:boolean,names?:ReadonlyMap<string,string>):Promise<KanbanProjectVerificationTask[]>{
    const active=groupProjectVerification(pending);
    const tasks=await journal.getMany<SavedTask>(projects.map(taskKey));
    return tasks.flatMap(task=>{
        if(!task)return [];
        const entries=active.get(task.projectId)??[];
        return [{...task,projectName:names?.get(task.projectId),pending:entries.length,state:taskState(entries,paused),lastCheckedAt:checks[task.id]}];
    });
}

export function groupProjectVerification<T extends {projectId:string}>(entries:T[]):Map<string,T[]>{
    const groups=new Map<string,T[]>();
    for(const entry of entries){
        const group=groups.get(entry.projectId);
        if(group)group.push(entry);else groups.set(entry.projectId,[entry]);
    }
    return groups;
}

export function projectVerificationOrder(projects:Iterable<string>,checks:Record<string,number>):string[]{
    return [...projects].sort((left,right)=>(checks[taskIdentity(left)]??0)-(checks[taskIdentity(right)]??0));
}

export function projectVerificationChecked(projects:string[],at:number):Record<string,number>{
    return Object.fromEntries(projects.map(projectId=>[taskIdentity(projectId),at]));
}

function taskState(entries:KanbanBatchVerificationEntry[],paused:boolean):State{
    if(!entries.length)return 'idle';
    if(entries.some(row=>row.state==='verifying'))return 'verifying';
    if(paused)return 'paused';
    if(entries.some(row=>row.state==='waiting-verification'||row.state==='retry'||row.state==='repairing'))return 'waiting-verification';
    if(entries.some(row=>row.state==='waiting-deployment'))return 'waiting-deployment';
    return 'manual';
}
