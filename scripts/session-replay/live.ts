import {randomUUID} from '../../shared/common/src/index';
import {HttpViewClient} from '../../shared/app-transport/src/http/view-client';
import {mountManagementConfirmations} from '../../ui/app-shell/src/superadmin/workbench-panels';
import type {SuperadminPort,SuperadminChangeEvent} from '../../shared/app-contracts/src/superadmin';
import type {ClientDiagnostic} from '../../shared/app-contracts/src/services';

interface Input {sessionId:string;requestId:string;operationId:string;legacy:boolean}
async function sample(port:SuperadminPort,input:Input,report:(value:ClientDiagnostic)=>Promise<void>) {
    const {sessionId,requestId,operationId,legacy}=input;
    const host=document.body.appendChild(document.createElement('main'));
    const start=Date.now();
    let finish!:(d:ClientDiagnostic)=>void,received=0,queries=0;
    const done=new Promise<ClientDiagnostic>(resolve=>{finish=resolve;});
    const safePort={listConfirmations:async filter=>{queries++;return port.listConfirmations(filter);}} as SuperadminPort;
    const observe=(listener:(event:SuperadminChangeEvent)=>void)=>port.onChange(event=>{
        if (event.operationId!==operationId || event.resourceId!==requestId || received) return;
        received=Date.now();
        listener(legacy?{...event,proposal:undefined}:event);
    },undefined,sessionId,requestId);
    const dock=mountManagementConfirmations(host,{port:safePort,canOperate:false,isAdmin:false,observe,reportDelivery:finish},
        sessionId,()=>{}, {initial:[]});
    try {
        const result=await Promise.race([done,new Promise<never>((_,reject)=>setTimeout(()=>reject(Error('REPLAY_TIMEOUT')),25000))]);
        if (result.result!=='success'||host.querySelector<HTMLElement>('[data-request-id]')?.dataset.requestId!==requestId)
            throw Error('REPLAY_CARD_MISMATCH');
        const elapsed=Date.now()-start;
        await report(result);
        return {elapsed,queries,subscribeMs:received-start,code:result.code,...result.confirmation};
    } finally {dock.close();host.remove();}
}

async function live(input:Input) {
    const {userId}=await (await fetch('/api/identity')).json();
    const view=new HttpViewClient(randomUUID(),location.origin+'/api/application',(url,init)=>{
        const headers=new Headers(init?.headers);
        headers.set('X-NestOS-User',userId);
        return fetch(url,{...init,headers});
    });
    try {
        const {backend}=await view.start();
        const results=[];
        for (const legacy of [true,false,false,true]) {
            const result=await sample(backend.superadmin!,{...input,legacy},d=>backend.reportClientDiagnostic!(d));
            results.push(result);
        }
        return results;
    } finally {await view.close();}
}
Object.assign(window,{live});
