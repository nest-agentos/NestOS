import {escapeHTML as esc,randomUUID,t} from '@nestos/common';
import {roomChainPath} from '@nestos/app-contracts';
import type {SwarmTaskChoice,SwarmTaskScope,SwarmTaskProjection} from '@nestos/app-contracts/services';
import type {KanbanItem} from '@nestos/kanban/contracts';
import type {PageHost} from '../workspaces/page-entry';
import {dialog} from '../superadmin/handoff';

async function choose(host:PageHost,item:KanbanItem) {
    const {backend,services}=host;
    const projectId=item.externalRefs?.find(r=>r.system==='nestos-remote-project')?.id??(await services.projects.personal()).project.id;
    const [{presetChoices},groups,targets]=await Promise.all([import('../rooms/chain-plan'),
        backend.discussionGroups?.({kind:'catalog',operationId:randomUUID()}),backend.roomTargets!(projectId)]);
    const choices=presetChoices(groups?.kind==='catalog'?groups.entries:[],targets,'sequence');
    const options=choices.map((c,i)=>`<option value="${i}">${esc(c.label)}</option>`).join('');
    const result=await dialog(`<label>${t('handoff.template')}<select required name="source">${options}</select></label>
        <select name="purpose"><option value="research">${t('handoff.research')}</option>
        <option value="planning">${t('handoff.plan')}</option><option value="review">${t('handoff.review')}</option></select>`,t('handoff.preview'));
    if(!result)return;
    return {source:choices[Number(result.get('source'))].source,purpose:result.get('purpose') as SwarmTaskChoice['purpose']};
}

async function bind(host:PageHost,item:KanbanItem,scope:SwarmTaskScope){
    const port=host.backend.blackboard!,choice=await choose(host,item);
    if(!choice)return false;
    const p=await port.previewSwarmTask!({...scope,...choice,operationId:randomUUID()});
    const ok=await dialog(`<strong>${esc(p.title)} · ${esc(p.group)}</strong>
        <p>${esc(p.projectId)} · ${p.tokenBudget} tokens</p><pre>${esc(p.models.join('\n'))}</pre><pre>${esc(p.input)}</pre>`,t('handoff.bind'));
    if(!ok)return false;
    await port.bindSwarmTask!(scope,p.requestId,p.digest);
    return true;
}

function steer(host:PageHost,el:HTMLElement,row:SwarmTaskProjection,refresh:()=>Promise<void>){
    const {projectId,runId,branchId,invocationId,status}=row;
    if(!runId||!branchId||!invocationId||!['running','paused_human'].includes(status))return;
    const button=document.createElement('button'),error=document.createElement('span');
    const scope={projectId,runId,branchId,invocationId,operationId:randomUUID()};
    button.type='button';button.textContent=t(status==='running'?'room.workflow.pause':'room.workflow.steer');
    button.onclick=async()=>{
        button.disabled=true;
        try{
            const api=host.backend.roomWorkflows!;
            if(status==='running')await api.change({...scope,kind:'pauseRunningNode'});
            else{
                const form=await dialog(`<label>${t('room.workflow.instruction')}<textarea required name="body"></textarea></label>`,t('room.workflow.steer'));
                if(!form)return;
                const edits=[{title:t('room.workflow.instruction'),body:String(form.get('body')),citations:[],supersedes:[]}];
                await api.change({...scope,kind:'injectHumanSteerAndResume',edits});
            }
            await refresh();
        }catch(e){error.textContent=(e as Error).message;}
        finally{button.disabled=false;}
    };
    el.append(button,error);
}

function project(host:PageHost,el:HTMLElement,row:SwarmTaskProjection,refresh:()=>Promise<void>){
    el.dataset.swarmBoard=row.projectId;
    const entries=(row.entries??[]).map(e=>`<li>${esc(e.kind)} · ${esc(e.title)}</li>`).join('');
    el.innerHTML=`<strong>${esc(row.group)} · ${t(`room.workflow.state.${row.status}`)}</strong> ${row.spent??0} / ${row.limit??'…'} tokens<ul>${entries}</ul>`;
    if(!row.runId)return;
    const open=document.createElement('button');
    open.type='button';open.textContent=t('handoff.open');
    open.onclick=()=>void host.navigate({target:'chat',resourceId:roomChainPath(row.projectId,row.runId,row.branchId)});
    el.append(open);
    steer(host,el,row,refresh);
}

function sessionPanel(host:PageHost,el:HTMLElement,boardId:string,item:KanbanItem){
    const port=host.backend.blackboard;
    if(!port?.linkedBlackboard||!item.externalRefs?.some(ref=>ref.system==='nestos-session-blackboard'))return;
    const details=document.createElement('details'),label=document.createElement('summary'),body=document.createElement('p');
    label.textContent=t('handoff.human');
    details.append(label,body);
    details.ontoggle=async()=>{
        if(!details.open)return;
        try{
            const tab=await port.linkedBlackboard!(boardId,item.id);
            body.textContent=`${tab.title} · r${tab.revision} · ${t(`board.${tab.review}`)}`;
        }catch{body.textContent=t('handoff.unavailable');}
    };
    el.hidden=false;
    el.append(details);
}

export function mountSwarmPanel(host:PageHost,el:HTMLElement,boardId:string,item:KanbanItem){
    sessionPanel(host,el,boardId,item);
    const port=host.backend.blackboard,scope={boardId,itemId:item.id};
    if(!port?.previewSwarmTask||!host.backend.roomWorkflows||!host.backend.roomTargets)return;
    let linked=item.externalRefs?.some(r=>r.system==='nestos-swarm-playbook');
    if(!linked&&(item.taskType!=='execution'||!['backlog','open'].includes(item.status)))return;
    const button=document.createElement('button'),body=document.createElement('div');
    el.hidden=false;button.type='button';el.append(button,body);
    async function refresh(){
        if(!el.isConnected||button.disabled)return;
        button.disabled=true;
        try{
            if(!linked)linked=await bind(host,item,scope);
            if(!linked)return;
            button.textContent=t('room.chain.refresh');
            const row=await port!.swarmTask!(scope);
            if(el.isConnected)project(host,body,row,refresh);
        }catch(error){body.textContent=String((error as Error).message);}
        finally{button.disabled=false;}
    }
    button.textContent=t(linked?'room.chain.refresh':'handoff.template');
    body.addEventListener('swarm-refresh',event=>{
        const id=(event as CustomEvent<string>).detail;
        if(linked&&id?.split('/')[1]===body.dataset.swarmBoard)void refresh();
    });
    button.onclick=()=>void refresh();
    if(linked)void refresh();
}

export async function mountLinkedSwarm(host:PageHost,el:HTMLElement,scope:SwarmTaskScope,signal:AbortSignal){
    const port=host.backend.blackboard;
    if(!port?.swarmTask)throw Error('SWARM_UNAVAILABLE');
    const body=document.createElement('div'),button=document.createElement('button');
    button.type='button';button.textContent=t('room.chain.refresh');el.append(button,body);
    async function refresh(){
        if(signal.aborted||button.disabled)return;
        button.disabled=true;
        try{
            const row=await port!.swarmTask!(scope);
            if(!signal.aborted)project(host,body,row,refresh);
        }catch{body.textContent=t('handoff.unavailable');}
        finally{button.disabled=false;}
    }
    button.onclick=()=>void refresh();
    await refresh();
    return async()=>{el.replaceChildren();};
}
