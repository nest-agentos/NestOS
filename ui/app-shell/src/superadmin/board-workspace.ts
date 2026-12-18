import {escapeHTML,randomUUID,t} from '@nestos/common';
import type {BoardReview,SessionArtifact,SuperadminBlackboardDataset,SuperadminBlackboardSnapshot} from '@nestos/app-contracts/superadmin';
import type {ManagementBlackboardOptions} from './blackboard';

const button=(action:string,label:string)=>`<button type="button" class="superadmin__blackboard-act" data-review="${action}">${escapeHTML(label)}</button>`;

export function reviewBar(ds:SuperadminBlackboardDataset) {
    const locked=ds.review==='locked';
    return `<div class="bb-review" data-state="${ds.review??'proposed'}">
        <strong>${escapeHTML(t(locked?'board.locked':ds.review==='pending'?'board.pending':'board.proposed'))}</strong>
        ${ds.view==='document'&&!locked?button('edit',t('board.edit')):''}
        ${locked?button('proposed',t('board.unlock')):button('locked',t('board.lock'))}
    </div>`;
}

export function artifactDirectory(files:SessionArtifact[]) {
    const groups=new Map<string,SessionArtifact[]>();
    for(const file of files){
        const group=groups.get(file.name)??[];
        group.push(file);
        groups.set(file.name,group);
    }
    const entries=[...groups].map(([name,versions])=>`<details open><summary>${escapeHTML(name)}</summary>
        ${versions.map(file=>`<button type="button" class="bb-version" data-artifact="${escapeHTML(file.id)}">
        <b>v${file.version} · ${escapeHTML(file.kind)} · ${file.bytes} B</b>
        <span>${escapeHTML(file.summary)}</span></button>`).join('')}</details>`);
    return `<div class="bb-directory">${entries.join('')}</div>`;
}

function dialog(title:string) {
    const view=document.createElement('dialog');
    view.className='bb-detail';
    view.innerHTML=`<form method="dialog"><strong>${escapeHTML(title)}</strong><button aria-label="${escapeHTML(t('board.close'))}">×</button></form>`;
    view.onclose=()=>view.remove();
    document.body.append(view);
    view.showModal();
    return view;
}

function preview(file:SessionArtifact,content:string) {
    const view=dialog(file.name+' · v'+file.version);
    const body=document.createElement('pre'), link=document.createElement('a');
    body.textContent=content;
    link.textContent=t('board.download');
    link.download=file.name;
    link.href=URL.createObjectURL(new Blob([content],{type:'text/plain;charset=utf-8'}));
    view.addEventListener('close',()=>URL.revokeObjectURL(link.href),{once:true});
    view.append(body,link);
    return view;
}

function editor(ds:SuperadminBlackboardDataset,save:(value:string)=>Promise<void>) {
    const view=dialog(ds.title),text=document.createElement('textarea'),submit=document.createElement('button');
    text.maxLength=65536;
    text.value=ds.markdown??'';
    text.setAttribute('aria-label',ds.title);
    submit.className='superadmin__blackboard-act is-primary';
    submit.textContent=t('board.save');
    submit.onclick=async()=>{
        if(!text.value.trim()||submit.disabled)return;
        submit.disabled=true;
        try {await save(text.value);view.close();}
        catch {submit.disabled=false;submit.textContent=t('board.conflict');}
    };
    view.append(text,submit);
    text.focus();
    return view;
}

export function boardActions(options:ManagementBlackboardOptions) {
    let view:HTMLDialogElement|undefined,sequence=0;
    const {sessionPort,sessionId,branch}=options;
    function close(){++sequence;view?.close();view=undefined;}
    async function open(file:SessionArtifact) {
        close();
        const token=sequence;
        const body=await sessionPort?.readArtifact?.({sessionId,branch,id:file.id});
        if(token===sequence&&body!==undefined&&options.isActive?.()!==false)view=preview(file,body);
    }
    async function change(action:string,ds:SuperadminBlackboardDataset,board:SuperadminBlackboardSnapshot) {
        close();
        const revision=board.boardRevision??board.revision,operationId=randomUUID();
        const save=async(review:BoardReview,markdown?:string)=>{
            await sessionPort?.editDataset?.({sessionId,branch,datasetId:ds.id,operationId,revision,review,markdown});
        };
        if(action==='edit')view=editor(ds,markdown=>save(ds.review??'proposed',markdown));
        else await save(action==='locked'?'locked':'proposed');
    }
    return {close,open,change};
}
