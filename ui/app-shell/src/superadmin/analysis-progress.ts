import {createModuleLogger,randomUUID,t} from '@nestos/common';
import {workbenchHash} from '@nestos/app-contracts/routing';
import {SUPERADMIN_PROJECT_ID,type SuperadminAnalysisProgress as Snapshot,type SuperadminChangeEvent} from '@nestos/app-contracts/superadmin';
import {ViewRefresh} from '../lifecycle/view-refresh';

const log=createModuleLogger('mcp.analysis.progress');
type Read=()=>Promise<Snapshot|undefined>;

function row(group:Snapshot['groups'][number]) {
    const item=document.createElement('li'), {index,offset,count,childSessionId}=group;
    const title=t('superadmin.batch.range',{index:index+1,start:offset+1,end:offset+count});
    if(childSessionId&&/^[a-zA-Z0-9_-]{1,100}$/.test(childSessionId)) {
        const link=document.createElement('a');
        link.href=workbenchHash(childSessionId,SUPERADMIN_PROJECT_ID);
        link.textContent=title;item.append(link);
    } else item.append(title);
    item.append(' · '+t(`superadmin.batch.${group.state}`));
    return item;
}

function details(value:Snapshot) {
    const {completed,total,failed,unknown,cancelled,truncated,conflicts}=value;
    const count=(state:string)=>value.groups.filter(g=>g.state===state).length;
    const body=document.createElement('div'),list=document.createElement('ul');
    const counts=t('superadmin.batch.counts',{pending:count('pending'),reading:count('reading'),analyzing:count('analyzing'),conflicts});
    body.append(t('superadmin.batch.summary',{completed,total,failed,unknown,cancelled,truncated}),document.createElement('br'),counts);
    list.append(...value.groups.map(row));
    body.append(list,document.createTextNode(value.batchId));
    return body;
}

function progressCard(host:HTMLElement) {
    const dock=document.createElement('details'),heading=document.createElement('summary');
    const body=document.createElement('div');
    dock.className='superadmin__confirm-dock superadmin__analysis-progress';
    dock.hidden=true;
    heading.setAttribute('aria-live','polite');
    dock.append(heading,body);host.prepend(dock);
    let last='';
    function render(snapshot?:Snapshot) {
        dock.hidden=!snapshot;
        if(!snapshot){last=heading.textContent='';body.replaceChildren();return;}
        const {status,total,completed,updatedAt}=snapshot;
        const time=new Date(updatedAt).toLocaleTimeString();
        heading.textContent=last=t('superadmin.batch.progress',{status:t(`superadmin.batch.${status}`),total,completed,time});
        body.replaceChildren(details(snapshot));
    }
    function disconnected(){if(last)heading.textContent=last+' · '+t('superadmin.batch.disconnected');}
    return {render,disconnected,close:()=>dock.remove()};
}

function observe(host:HTMLElement,refresh:ViewRefresh,disconnected:()=>void) {
    const resume=()=>refresh.mark('resume');
    const observer=new MutationObserver(resume);
    observer.observe(host,{attributes:true,attributeFilter:['hidden','inert']});
    window.addEventListener('online',resume);window.addEventListener('offline',disconnected);
    document.addEventListener('visibilitychange',resume);
    return ()=>{
        observer.disconnect();
        window.removeEventListener('online',resume);window.removeEventListener('offline',disconnected);
        document.removeEventListener('visibilitychange',resume);
    };
}

export function analysisProgress(host:HTMLElement,sessionId:string,read:Read,active?:()=>boolean) {
    const card=progressCard(host);
    let closed=false,revision=0;
    const visible=()=>!closed&&!document.hidden&&!host.hidden&&!host.inert&&(active?.()??true);
    const refresh=new ViewRefresh({visible,delay:200,report:()=>{},run:async()=>{
        const started=performance.now(),operationId=randomUUID(),requested=revision;
        const entry={operation:'mcp.analysis.progress',operationId,sessionId,stage:'read'};
        try {
            const data=await read();
            if(visible()&&requested===revision)card.render(data);
            log.debug('mcp.analysis.progress',{...entry,result:'success',durationMs:performance.now()-started});
        } catch(error) {
            const code=String((error as {code?:string})?.code);
            if(closed||requested!==revision)return;
            if(['EACCES','EINVAL','ENOENT'].includes(code))card.render();else card.disconnected();
            log.warn('mcp.analysis.progress',{...entry,result:'failure',durationMs:performance.now()-started,
                code:/^[A-Z][A-Z0-9_]{1,63}$/.test(code)?code:'ANALYSIS_PROGRESS_FAILED'});
            throw error;
        }
    }});
    const stop=observe(host,refresh,card.disconnected);
    function invalidate(event:SuperadminChangeEvent) {
        if(event.kind==='permissions'){revision++;card.render();}
        if((event.kind==='analysis'&&event.resourceId===sessionId)||['refresh','permissions'].includes(event.kind))refresh.mark(event.kind);
    }
    return {invalidate,start:()=>refresh.mark('open'),close:()=>{closed=true;stop();void refresh.close();card.close();}};
}
