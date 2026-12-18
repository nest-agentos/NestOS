import './handoff.css';
import {workspaceHash} from '@nestos/app-contracts/routing';
import {escapeHTML as esc, randomUUID, t} from '@nestos/common';
import type {HandoffProposal,HandoffStatus,HandoffSelection} from '@nestos/app-contracts/services';
import type {SessionBlackboardPort,SuperadminBlackboardSnapshot} from '@nestos/app-contracts/superadmin';

export function dialog(body:string,action:string){
    const el=document.createElement('dialog');
    el.className='bb-handoff';
    el.innerHTML=`<form method="dialog">${body}<footer><button value="cancel" formnovalidate autofocus>${esc(t('handoff.cancel'))}</button>
        <button value="ok">${esc(action)}</button></footer></form>`;
    return new Promise<FormData|undefined>(resolve=>{
        el.onclose=()=>{resolve(el.returnValue==='ok'?new FormData(el.querySelector('form')!):undefined);el.remove();};
        document.body.append(el);
        el.showModal();
    });
}

export async function chooseBoard(port:SessionBlackboardPort,title?:string,current?:HandoffProposal){
    const boards=await port.handoffTargets!();
    if(!boards.length)throw new Error(t('handoff.noBoard'));
    const select=boards.map(b=>`<option value="${esc(b.id)}" ${current?.boardId===b.id?"selected":""}>${esc(b.title)} · ${esc(b.id)}</option>`).join('');
    const fields=title===undefined?'':`<label>${t('handoff.title')}<input name="title" required maxlength="160" value="${esc(title)}"></label>
        <label>${t('handoff.acceptance')}<textarea name="acceptance" maxlength="2000">${esc(current?.acceptance??"")}</textarea></label>
        <select name="kind"><option value="decision">${t('handoff.decision')}</option><option value="task" ${current?.targetKind==="task"?"selected":""}>${t('handoff.task')}</option></select>
        <label>${t('handoff.mode')}<select name="mode"><option value="source">${t('handoff.source')}</option>
        <option value="build" ${current?.deliveryMode==="build"?"selected":""}>${t('handoff.build')}</option><option value="release" ${current?.deliveryMode==="release"?"selected":""}>${t('handoff.release')}</option></select></label>`;
    const data=await dialog(`<label>${t('handoff.board')}<select required name="board">${select}</select></label>${fields}`,t('handoff.preview'));
    if(!data)return;
    const targetKind:HandoffProposal['targetKind']=data.get('kind')==='task'?'task':'decision';
    return {deliveryMode:data.get('mode') as HandoffSelection['deliveryMode'],boardId:String(data.get('board')),title:String(data.get('title')),acceptance:String(data.get('acceptance')||'')||undefined,targetKind};
}

function review(p:HandoffProposal){
    const source=p.source;
    return `<strong>${esc(p.title)}</strong><p>${t(p.origin==='agent'?'handoff.agent':p.origin==='swarm'?'handoff.swarm':'handoff.human')}
        · ${esc(source.id)} / ${esc(source.branch)} / ${esc(source.snapshotId)} @${source.revision}</p>
        <p>${esc(p.projectId)} → ${esc(p.boardTitle)} (${esc(p.boardId)}) · ${t(p.targetKind==='task'?'handoff.task':'handoff.decision')} ${p.deliveryMode?t(`handoff.${p.deliveryMode}`):''}</p>
        ${p.suggestedPlaybook?`<p>${t('handoff.advisory')} · ${esc(p.suggestedPlaybook.title)}</p>`:''}
        <pre>${esc(p.content)}</pre><p>${t('handoff.acceptance')} · ${esc(p.acceptance)}</p>
        <small>${t('handoff.expires')} ${new Date(p.expiresAt).toLocaleString()}</small>`;
}

export async function reviewSwarm(p:HandoffProposal){
    return !!await dialog(review(p),t('handoff.approve'));
}

function stateLabel(code:string){
    const names:Record<string,Parameters<typeof t>[0]>={
        draft:'kanban.decisionTable.state.draft',confirmed:'kanban.decisionTable.state.confirmed',running:'kanban.decisionTable.state.running',
        completed:'kanban.decisionTable.state.completed',failed:'kanban.decisionTable.state.failed',blocked:'kanban.decisionTable.state.needs-action',
        backlog:'handoff.backlog',review:'handoff.toReview',open:'handoff.ready',claimed:'handoff.claimed',unavailable:'handoff.unavailable',
    };
    return Object.hasOwn(names,code)?t(names[code]):code;
}

export function handoffPanel(state:SuperadminBlackboardSnapshot|undefined,links:HandoffStatus[]){
    const p=state?.handoff;
    const badges=links.map(l=>`<a href="${esc(workspaceHash('kanban','/board/'+encodeURIComponent(l.boardId)+'/'+(l.targetKind==='task'?'':'@record/')+encodeURIComponent(l.id)))}" title="${esc([l.reference,l.title??l.id].filter(Boolean).join(' · '))}">${esc(l.targetKind==='decision'&&l.number?'#'+l.number:l.reference??'…')} · ${esc(stateLabel(l.status))} ${esc(l.blocked??(l.status==='confirmed'||l.status==='draft'?l.failureCode:'')??'')}</a>`).join('');
    if(!p&&!state?.linked?.length)return '';
    const decision=p?.targetKind==='decision';
    const choice=(action:'start'|'record'|'confirm',label:string)=>{
        const marker=action==='confirm'?p?.requestId:p?.requestId+'-'+action;
        return state?.committing&&state.committing!==marker?'':`<button type="button" data-handoff="${action}">${esc(label)}</button>`;
    };
    const buttons=`${decision?(p.startBlocker?`<p>${t(p.startBlocker==='project'?'kanban.goals.project':'kanban.goals.automation')}</p>`:choice('start',t('kanban.goals.start')))+choice('record',t('kanban.goals.record')):''}
        ${choice('confirm',t(decision?'kanban.goals.draft':'handoff.confirm'))}
        <button type="button" data-handoff="adjust" ${state?.committing?"disabled":""}>${t('handoff.adjust')}</button>
        <button type="button" data-handoff="dismiss" ${state?.committing?"disabled":""}>${t('handoff.dismiss')}</button>`;
    return `<section class="bb-handoff">${badges}${p?review(p)+buttons:''}</section>`;
}

export async function proposeSelection(port:SessionBlackboardPort,selection:Omit<HandoffSelection,'operationId'>,title:string){
    const target=await chooseBoard(port,title);
    if(target)await port.proposeHandoff!({...selection,...target,operationId:randomUUID()});
}

export async function adjustProposal(port:SessionBlackboardPort,state:SuperadminBlackboardSnapshot,p:HandoffProposal){
    const target=await chooseBoard(port,p.title,p);
    if(!target)return;
    const {id:sessionId,branch,snapshotId:datasetId,selected}=p.source;
    const tab=state.datasets.find(ds=>ds.id===datasetId);
    const selection=tab?.view==='document'?{selectedTaskIndices:selected.map(Number)}:{itemIds:selected};
    await port.proposeHandoff!({...target,...selection,sessionId,branch,datasetId,revision:state.boardRevision??state.revision,
        operationId:randomUUID(),replacesDigest:p.digest});
}
