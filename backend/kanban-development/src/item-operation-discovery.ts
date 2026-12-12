import {kanbanTaskType,type KanbanBoard,type KanbanItem} from '@nestos/kanban/contracts';
import {safeCode,scanIndependentScopes} from '@nestos/kanban/integration';
import type {ReviewOperationsOptions} from './item-operation-types';
import {scopedOperationOptions} from './item-operation-scopes';
export type Registered={board:string;item:string;scopeId?:string};

export function operationGroups(registered:Registered[]):Registered[][] {
    const groups=new Map<string,Registered[]>();
    for(const scope of registered){
        const key=JSON.stringify([scope.board,scope.item]),group=groups.get(key)??[];
        group.push(scope);groups.set(key,group);
    }
    return [...groups.values()];
}

/** Discover ready management scopes in the background; opening a view never starts work. */
export async function discoverOperationScopes(options:ReviewOperationsOptions,registered:Registered[],active:()=>boolean,scan:(options:ReviewOperationsOptions,board:string,item:string)=>Promise<void>):Promise<void> {
    if(!options.scopes||!options.automatic||!active())return;
    const known=new Set(registered.map(row=>JSON.stringify([row.board,row.item,row.scopeId])));
    const entries=await (options.service.boardHeaders?.()??options.service.catalog());
    await scanIndependentScopes(entries,async entry=>{
        if(!active()||entry.automation?.enabled===false||entry.executionControl?.paused||entry.lifecycle)return;
        const board=await options.service.read(entry.id);
        if(!board.automation?.enabled||board.executionControl?.paused||board.lifecycle)return;
        const items=board.items.filter(item=>!item.deletedAt&&item.status!=='cancelled'&&item.control?.action!=='cancel'&&kanbanTaskType(item)==='coordination');
        await scanIndependentScopes(items,item=>discoverItem(options,known,board,item,active,scan),4);
    },2);
}
type ScanScope=(options:ReviewOperationsOptions,board:string,item:string)=>Promise<void>;
async function discoverItem(options:ReviewOperationsOptions,known:Set<string>,board:KanbanBoard,item:KanbanItem,active:()=>boolean,scan:ScanScope) {
    if(!active())return;
    const started=Date.now();
    const failed=(error:unknown,operationId=item.id)=>options.log({operationId,itemId:item.id,boardId:board.id,stage:'operation.scope.discover',
        result:'failure',code:safeCode(error,'OPERATION_SCOPE_UNAVAILABLE'),durationMs:Date.now()-started});
    try{
        if(!await options.automatic!(board,item)||!active())return;
        const route=await options.scopes!.describe(board.id,item.id,{board,item});
        for(const scope of route?.scopes??[]){
            if(!active())return;
            if(!pendingScope(scope,known,board.id,item.id))continue;
            try{await scan(await scopedOperationOptions(options,board.id,item.id,scope.id),board.id,item.id);}
            catch(error){failed(error,scope.id);}
        }
    }catch(error){failed(error);}
}

function pendingScope(scope:{id:string;completed?:boolean;ready?:boolean},known:Set<string>,board:string,item:string) {
    return !scope.completed&&scope.ready!==false&&!known.has(JSON.stringify([board,item,scope.id]));
}
