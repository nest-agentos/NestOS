import {jobsSettled} from '../kanban/review-settlement-index';
import {managementOwner} from '../kanban/task-owner';
import {waivedManagementDelivery} from './kanban-management-completion';
import {sha256HexSync} from '@nestos/common';
import type {KanbanService} from '@nestos/kanban/contracts';
import type {KanbanAutomationJournal} from '@nestos/kanban/integration';
import {reviewKey} from '@nestos/kanban/integration';
import {workProjectId} from '../kanban/task-projects';
import {requireValue} from '../kanban/validation';
import type {ReviewOperationScope,ReviewSettings} from '@nestos/kanban-development';

export interface ManagementContribution {itemId:string;title:string;dispatchId?:string;worktreeId?:string}
export interface ManagementScope extends ReviewOperationScope {
    schema:1;boardId:string;ownerId:string;projectId:string;createdAt?:number;
    contributors:ManagementContribution[];
    stage?:'prepared'|'merged'|'accepted'|'cleaned';
}
export const managementScopeKey=(id:string)=>'management-operation-scope:'+id;
export const managementScopesKey=(board:string,item:string)=>'management-operation-scopes:'+JSON.stringify([board,item]);
export const integratedContributionKey=(board:string,item:string,dispatch:string)=>'management-integrated:'+JSON.stringify([board,item,dispatch]);


type Reader=Pick<KanbanAutomationJournal,'get'|'getMany'>;
type Facts=import('@nestos/kanban').CoordinationFacts;
type KanbanBoard=Facts['board'];
type KanbanItem=KanbanBoard['items'][number];
type Contributions=Map<string,Map<string,ManagementContribution[]>>;
export async function managementInputs(service:KanbanService,board:KanbanBoard,saved?:Facts['dispatches']) {
    const dispatches=saved??Object.values((await service.workflow(board.id)).dispatches);
    const latest=new Map<string,Facts['dispatches'][number]>();
    for(const row of dispatches){
        const previous=latest.get(row.itemId);
        if(!previous||previous.attempt<row.attempt)latest.set(row.itemId,row);
    }
    const owners:Contributions=new Map();
    for(const item of board.items){
        if(item.deletedAt||item.status==='cancelled'||isManagementVerifier(item)||item.planning?.execution==='children')continue;
        const ownerId=!saved||item.managementId===undefined?(await managementOwner(service,board,item))?.id:item.managementId;
        const projectId=workProjectId(item);
        if(!ownerId||!projectId)continue;
        const groups=owners.get(ownerId)??new Map<string,ManagementContribution[]>();
        const dispatch=latest.get(item.id);
        const refs=item.externalRefs?.filter(ref=>ref.system==='nestos-worktree')??[],worktree=refs.length===1?refs[0]:undefined;
        const rows=groups.get(projectId)??[];
        rows.push({itemId:item.id,title:item.title,...(dispatch?{dispatchId:dispatch.id}:{}),...(worktree?{worktreeId:worktree.id}:{})});
        groups.set(projectId,rows);
        owners.set(ownerId,groups);
    }
    return {dispatches,owners};
}

export async function managementScopes(options:{service:KanbanService;journal:Reader;projectLabel(id:string):Promise<string>;repositoryKey?(id:string):string},board:KanbanBoard,owner:KanbanItem,inputs?:ReturnType<typeof managementInputs>):Promise<ManagementScope[]> {
    const {dispatches,owners}=await (inputs??managementInputs(options.service,board));
    const groups=owners.get(owner.id)??new Map<string,ManagementContribution[]>();
    const repositories=new Map<string,{projectId:string;rows:ManagementContribution[]}>();
    for(const [projectId,rows] of groups){const key=options.repositoryKey?.(projectId)??projectId,group=repositories.get(key);
        if(group)group.rows.push(...rows);else repositories.set(key,{projectId,rows});}
    const current:ManagementScope[]=[];
    for(const [repository,{projectId,rows}] of repositories){
        rows.sort((a,b)=>a.itemId.localeCompare(b.itemId));
        const receipts=await options.journal.getMany(rows.map(row=>integratedContributionKey(board.id,owner.id,row.dispatchId??row.itemId)));
        const pending=rows.filter((_row,index)=>!receipts[index]);if(!pending.length)continue;
        const id='repository-'+sha256HexSync(JSON.stringify([board.id,owner.id,repository,pending.map(row=>[row.itemId,row.dispatchId])])).slice(0,40);
        const completed=await waivedManagementDelivery(options.journal,board,owner,rows,dispatches,id);
        current.push({schema:1,id,boardId:board.id,ownerId:owner.id,projectId,label:await options.projectLabel(projectId),contributors:pending,...(completed?{completed:true}:{})});
    }
    const previous=await savedManagementScopes(options.journal,board.id,owner.id);
    const historical=await supersededManagementScopes(options.journal,previous,!!inputs);
    return [...previous.filter(scope=>!historical.has(scope.id)&&!current.some(row=>row.id===scope.id)),...current];
}
/** Keep failed attempts accessible by ID without treating integrated sources as outstanding work. */
export async function supersededManagementScopes(journal:Reader,scopes:ManagementScope[],indexed=false):Promise<Set<string>> {
    const integrated=new Map(scopes.filter(scope=>scope.stage&&scope.stage!=='prepared').map(scope=>[scope.id,scope]));
    const superseded=new Set<string>();
    if(!integrated.size)return superseded;
    for(const scope of scopes.filter(row=>row.stage==='prepared'&&row.contributors.length>0)){
        const keys=scope.contributors.map(row=>integratedContributionKey(scope.boardId,scope.ownerId,row.dispatchId??row.itemId));
        const receipts=await journal.getMany<{scopeId:string;operationId:string;targetHead:string}>(keys);
        const replaced=scope.contributors.every((row,index)=>{
            const receipt=receipts[index],replacement=receipt&&integrated.get(receipt.scopeId);
            return !!receipt?.operationId&&!!receipt.targetHead&&replacement?.projectId===scope.projectId
                &&replacement.boardId===scope.boardId&&replacement.ownerId===scope.ownerId
                &&replacement.contributors.some(source=>source.itemId===row.itemId&&source.dispatchId===row.dispatchId);
        });
        if(replaced&&await settledScopeJobs(journal,scope,indexed))superseded.add(scope.id);
    }
    return superseded;
}
async function settledScopeJobs(journal:Reader,scope:ManagementScope,indexed:boolean):Promise<boolean> {
    const settings=await journal.get<ReviewSettings>(reviewKey(scope.boardId,scope.ownerId,scope.id));
    return jobsSettled(journal,settings?.jobs??[],indexed);
}
export async function savedManagementScopes(journal:Reader,board:string,item:string):Promise<ManagementScope[]> {
    const ids=await journal.get<string[]>(managementScopesKey(board,item))??[];
    const rows=await journal.getMany<ManagementScope>(ids.map(managementScopeKey));
    return rows.filter((row):row is ManagementScope=>!!row&&row.boardId===board&&row.ownerId===item);
}
export async function freezeManagementScope(journal:KanbanAutomationJournal,scope:ManagementScope):Promise<void> {
    await journal.update<ManagementScope>(managementScopeKey(scope.id),old=>{
        requireValue(!old||old.boardId===scope.boardId&&old.ownerId===scope.ownerId&&old.projectId===scope.projectId
            &&JSON.stringify(old.contributors.map(row=>[row.itemId,row.dispatchId,row.worktreeId]))===JSON.stringify(scope.contributors.map(row=>[row.itemId,row.dispatchId,row.worktreeId])),'OPERATION_SCOPE_CHANGED');
        return old??{...scope,createdAt:Date.now(),stage:'prepared'};
    });
    await journal.update<string[]>(managementScopesKey(scope.boardId,scope.ownerId),old=>old?.includes(scope.id)?old:[...old??[],scope.id]);
}

export function isManagementVerifier(item:KanbanItem):boolean {return !!item.externalRefs?.some(ref=>ref.system==='nestos-work-delivery'&&ref.id==='verification');}
