import type {BlackboardEntry,NodeInvocation,RunnableNode} from '@nestos/app-contracts/services';
import type {WorkflowRepository} from './workflow-repository';
import {fail} from './rules';
import {roomErrorCode,workflowAuthorizationErrors} from './turn-result';

export type ExternalNode=Extract<RunnableNode['executor'],{nodeKind:'external_agent'}>;
export interface ExternalRequest {project:string;operationId:string;executor:ExternalNode;signal:AbortSignal}
export type ExternalResult={state:'pending';taskId:string}|{state:'completed';data:unknown}|{state:'failed'|'canceled';code:string};
export interface WorkflowExternalPort {
    describe(project:string,executor:ExternalNode):{revision:string;budgetCap:number};
    send(req:ExternalRequest,board:readonly BlackboardEntry[]):Promise<ExternalResult>;
    poll(req:ExternalRequest,task:string,cancel:boolean):Promise<ExternalResult>;
}

export class WorkflowExternalExecution {
    private readonly active=new Map<string,AbortController>();
    constructor(private readonly port:WorkflowExternalPort|undefined) {}
    async step(db:WorkflowRepository,project:string,row:NodeInvocation,executor:ExternalNode,authorize:()=>Promise<void>,cancel=false) {
        const port=this.port ?? fail('EXTERNAL_BINDING_NOT_FOUND'),op=(row.phaseId ?? row.invocationId)+'-external';
        if (this.active.has(op)) {if (cancel) this.active.get(op)!.abort();return false;}
        const existing=db.externalReceipt(op);
        if (cancel && (!existing || existing.settled)) return true;
        let cap:number;
        try {
            const binding=port.describe(project,executor);
            if (binding.revision!==executor.bindingRevision) fail('EXTERNAL_BINDING_CHANGED');
            cap=binding.budgetCap;
        } catch (error) {
            if (!cancel && workflowAuthorizationErrors.has(roomErrorCode(error))) throw error;
            if (existing && !existing.settled) db.finishExternal(row,op,executor.budgetCap!,{code:'EXTERNAL_RECEIPT_UNKNOWN'});
            if (cancel) return true;
            throw error;
        }
        const controller=new AbortController(),signal=AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]);
        const req={project,operationId:op,executor,signal};
        this.active.set(op,controller);
        try {
            if (!cancel) await authorize();
            return await this.deliver(db,row,port,req,cap,cancel,authorize);
        } catch (error) {return this.recover(db,row,op,cap,cancel,error);}
        finally {this.active.delete(op);}
    }

    private async deliver(db:WorkflowRepository,row:NodeInvocation,port:WorkflowExternalPort,req:ExternalRequest,
        cap:number,cancel:boolean,authorize:()=>Promise<void>) {
        const op=req.operationId,call=db.externalIntent(row,op,cap,cancel);
        if (!call || call.settled) return true;
        if (call.sha) {db.finishExternal(row,op,cap,{sha:call.sha,body:call.body});return true;}
        if (!call.fresh && !call.taskId) {db.finishExternal(row,op,cap,{code:'EXTERNAL_RECEIPT_UNKNOWN'});return true;}
        const result=call.taskId?await port.poll(req,call.taskId,cancel):
            await port.send(req,db.board.read(row.invocationId).filter(r=>r.entry.status==='active').map(r=>r.entry));
        if (result.state==='pending') {db.trackExternal(op,result.taskId);return false;}
        if (result.state!=='completed') {db.finishExternal(row,op,cap,{code:result.code});return true;}
        const raw=JSON.stringify(result.data),sha=await db.blobs.write(new TextEncoder().encode(raw));
        const body=raw.slice(0,2048);
        db.stageExternal(op,sha,body);
        if (!cancel) await authorize();
        db.finishExternal(row,op,cap,{body,sha});
        return true;
    }

    private recover(db:WorkflowRepository,row:NodeInvocation,op:string,cap:number,cancel:boolean,error:unknown) {
        const pending=db.externalReceipt(op),code=roomErrorCode(error);
        if (!pending || pending.settled || pending.sha) throw error;
        // Keep the remote identity while a read-only poll awaits renewed authorization.
        if (pending.taskId && !cancel && workflowAuthorizationErrors.has(code)) throw error;
        if (pending.taskId && Date.now()<db.turnState(row.roomId!).deadline && (cancel || code==='EXTERNAL_TRANSPORT')) return false;
        db.finishExternal(row,op,cap,{code:'EXTERNAL_RECEIPT_UNKNOWN'});
        throw error;
    }
}
