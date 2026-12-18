import {resolveBrowserTarget} from '@nestos/app-contracts';
import {t} from '@nestos/common';
import type {PageHost} from '../workspaces/page-entry';

function preview(el:HTMLElement,text:string,name:string){
    const button=document.createElement('button'),body=document.createElement('div');
    button.type='button';button.textContent=t('kanban.goals.download');
    button.onclick=()=>{
        const link=document.createElement('a');
        link.href=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'}));
        link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
    };
    el.replaceChildren(button,body);
    return body;
}

export async function mountArtifacts(host:PageHost,el:HTMLElement,path:string,signal:AbortSignal,pinned?:string){
    signal.throwIfAborted();
    const route=resolveBrowserTarget(path.startsWith('/')?path:'/'+path),port=host.backend.blackboard;
    el.textContent=t('kanban.goals.empty');
    if(route.kind!=='session'||!port?.readArtifact)return;
    const {sessionId}=route;
    const branch=pinned??(await host.services.sessionRepository.getManifest(sessionId)).currentBranch??'main';
    signal.throwIfAborted();
    const rows=(await port.read(sessionId,branch))?.artifacts;
    if(!rows?.length||signal.aborted)return;
    const body=document.createElement('div');
    let latest=0;
    el.replaceChildren();
    for(const row of rows){
        const button=document.createElement('button');
        button.type='button';button.title=row.sha256;
        button.textContent=row.name+' v'+row.version+' · '+row.bytes+' B · '+row.summary;
        button.onclick=async()=>{
            const current=++latest;
            body.replaceChildren();
            try{
                const text=await port.readArtifact!({sessionId,branch,id:row.id});
                if(signal.aborted||current!==latest)return;
                const view=preview(body,text,row.name);
                if(row.kind==='diff')(await import('./goal-diff')).renderDiff(view,text);
                else view.appendChild(document.createElement('pre')).textContent=text;
            }catch{if(!signal.aborted&&current===latest)body.textContent=t('kanban.goals.failed');}
        };
        el.append(button);
    }
    el.append(body);
}
