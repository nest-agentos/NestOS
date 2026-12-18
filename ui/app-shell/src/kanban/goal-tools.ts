import {createModuleLogger,randomUUID,t} from '@nestos/common';
import type {KanbanProjectRecord,KanbanTaskSnapshot} from '@nestos/kanban/contracts';
import type {PageHost} from '../workspaces/page-entry';
import {mountLinkedSwarm} from './swarm';
import './goal-tools.css';

const log=createModuleLogger('kanban-goal');
interface Source {path:string;label:string;branch?:string;swarm?:{boardId:string;itemId:string}}
function sources(snapshot:KanbanTaskSnapshot|undefined,record:KanbanProjectRecord,boardId:string){
    const list:Source[]=[];
    const add=(path?:string,label?:string,branch?:string)=>{
        if(path&&!list.some(row=>row.path===path&&row.branch===branch))list.push({path,label:label||path,branch});
    };
    const items=[snapshot?.detail.item,...snapshot?.children?.value?.items??[]];
    for(const item of items){
        if(item?.externalRefs?.some(ref=>ref.system==='nestos-swarm-playbook')){
            list.push({path:'',label:item.title,swarm:{boardId,itemId:item.id}});
        }
    }
    const session=snapshot?.planning?.value??snapshot?.execution?.value?.current;
    add(session?.resourceId??session?.sessionId,snapshot?.detail.item.title);
    for(const child of snapshot?.children?.value?.items??[])add(child.execution?.resourceId??child.execution?.sessionId,child.title);
    add(record.discussionSessionId);
    for(const row of record.sources??[])add(row.sessionId);
    for(const ref of record.externalRefs??[]){
        if(ref.system!=='nestos-session-blackboard'||!ref.revision)continue;
        try{
            const source=JSON.parse(ref.revision);
            if(source.id===ref.id&&typeof source.branch==='string')add(ref.id,t('kanban.goals.source'),source.branch);
        }catch{continue;}
    }
    return list;
}

async function load(host:PageHost,slot:HTMLElement,kind:'chat'|'artifacts',source:Source,signal:AbortSignal){
    const operationId=randomUUID(),started=performance.now();
    const context=()=>({operationId,stage:kind,durationMs:Math.round(performance.now()-started)});
    try{
        signal.throwIfAborted();
        slot.replaceChildren();
        if(source.swarm)return await mountLinkedSwarm(host,slot,source.swarm,signal);
        const dispose=kind==='chat'
            ?await (await import('./goal-chat')).mountChat(host,slot,source.path,signal,source.branch)
            :await (await import('./goal-artifacts')).mountArtifacts(host,slot,source.path,signal,source.branch);
        log.debug('goal.open',{...context(),result:'success'});
        return dispose;
    }catch(error){
        if(signal.aborted)return;
        const code=(error as {code?:string})?.code;
        log.warn('goal.open',{...context(),result:'failure',code:code&&/^[A-Z_]{1,80}$/.test(code)?code:'GOAL_OPEN_FAILED'});
        slot.textContent=t('kanban.goals.failed');
    }
}

export async function mountGoalTool(host:PageHost,el:HTMLElement,kind:'chat'|'artifacts',snapshot:KanbanTaskSnapshot|undefined,
    record:KanbanProjectRecord,signal:AbortSignal,boardId:string){
    signal.throwIfAborted();
    const rows=sources(snapshot,record,boardId);
    if(!rows.length||kind==='chat'&&!host.createChatFactory){
        el.textContent=t('kanban.goals.empty');return async()=>{};
    }
    const select=document.createElement('select');
    select.setAttribute('aria-label',t('kanban.goals.source'));
    rows.forEach((row,i)=>select.add(new Option(row.label,String(i))));
    if(rows.length>1)el.append(select);
    let controller=new AbortController();
    let pending:ReturnType<typeof load>=Promise.resolve(undefined);
    const stop=()=>controller.abort();
    const open=()=>{
        stop();
        const slot=document.createElement('div'),source=rows[select.selectedIndex]!;
        if(source.swarm)slot.dataset.swarm='true';
        else slot.className='goal-'+kind;
        el.querySelector('div')?.remove();el.append(slot);
        const current=controller=new AbortController();
        pending=pending.then(async release=>{
            await release?.();
            if(!signal.aborted)return load(host,slot,kind,source,current.signal);
        });
    };
    select.onchange=open;signal.addEventListener('abort',stop,{once:true});open();
    return async()=>{stop();signal.removeEventListener('abort',stop);select.onchange=null;await (await pending)?.();};
}
