import {mountManagementConfirmations} from '../../ui/app-shell/src/superadmin/workbench-panels';
import {RpcPeer} from '../../shared/app-transport/src/application/peer';
import type {PendingConfirmationRecord,SuperadminChangeEvent,SuperadminPort} from '../../shared/app-contracts/src/superadmin';
import type {ClientDiagnostic} from '../../shared/app-contracts/src/services';

interface Branch {sessionId:string; record:PendingConfirmationRecord; before:PendingConfirmationRecord[]; createdAt:number}
const deny=()=>{throw Error('REPLAY_OPERATION_DENIED');};
function readOnlyPort(state:Branch,readDelay:number) {
    let reads=0,listener:((event:SuperadminChangeEvent)=>void)|undefined;
    const port={
        capabilities:deny,overview:deny,listResources:deny,proposeAction:deny,
        onChange(receive:typeof listener,_cursor?:unknown,scope?:string){
            if(scope===state.sessionId)listener=receive;
            return ()=>{if(listener===receive)listener=undefined;};
        },
        async listConfirmations(){
            reads++;
            if (readDelay) await new Promise(resolve=>setTimeout(resolve,readDelay));
            return structuredClone([state.record,...state.before]);
        },
    };
    return {port,reads:()=>reads,notify(event:SuperadminChangeEvent){
        if(!listener)throw Error('REPLAY_SUBSCRIPTION_MISSING');
        listener(event);
    }};
}

async function connect(state:Branch,delay:number) {
    const source=readOnlyPort(state,delay);
    const client=new RpcPeer('client',call=>server.handle(call));
    const server=new RpcPeer('server',async call=>{
        const wire=JSON.parse(JSON.stringify(call));
        return client.handle(wire);
    });
    const boot=await server.bootstrap(source.port);
    client.applyUpdates(boot.updates);
    const port=client.decode(boot.value!) as SuperadminPort;
    return {...source,port,ready:()=>client.whenIdle(),close:async()=>{await client.close();await server.close();}};
}

async function replay(state:Branch,inline:boolean,readDelay:number) {
    const {sessionId,record,before,createdAt}=state;
    const host=document.body.appendChild(document.createElement('section'));
    let finish!:(value:ClientDiagnostic)=>void;
    const done=new Promise<ClientDiagnostic>(resolve=>{finish=resolve;});
    const connection=await connect(state,readDelay);
    const view=mountManagementConfirmations(host,{port:connection.port,canOperate:true,isAdmin:false,reportDelivery:finish},
        sessionId,deny,{initial:before});
    const clock=Date.now;
    try {
        await connection.ready();
        Date.now=()=>createdAt;
        const start=performance.now();
        connection.notify({kind:'confirmation',resourceId:record.requestId,operationId:record.operationId,revision:1,
            publishedAt:createdAt,...(inline?{proposal:structuredClone(record)}:{})});
        const timing=await done;
        const card=host.querySelector<HTMLElement>('[data-request-id]');
        const reads=connection.reads();
        if (!card || card.dataset.requestId!==record.requestId || reads!==(inline?0:1)) throw Error('REPLAY_CARD_MISMATCH');
        return {reads,code:timing.code,durationMs:timing.durationMs,elapsed:Math.round(performance.now()-start),...timing.confirmation};
    } finally {Date.now=clock;view.close();host.remove();await connection.close();}
}
Object.assign(window,{replay});
