import {createModuleLogger,sha256HexSync} from '@nestos/common';
import {bindCapabilities,type SessionHandle} from '@nestos/durable-kernel';
import type {DurableChatOutput, DurableProgramInput} from '@nestos/llm-tasks';
import type {WorkflowTurn} from './workflow-tools';
import {fail} from './rules';

const log=createModuleLogger('room-workflow');

type Exchange = Pick<WorkflowTurn,'db'|'row'|'provider'>;
type ExchangeKind = 'handoff' | 'clarification';

/** The budget receipt permits reconciliation only, even if the rate lease has already expired. */
async function settledTask(session:SessionHandle,input:DurableProgramInput) {
    const start=performance.now();
    const matches=(await session.listTasks()).filter(task=>{
        const prior=task.input as DurableProgramInput;
        return task.program.kind==='llm.chat' && prior.roundId===input.roundId && prior.sessionId===input.sessionId
            && prior.model===input.model && prior.connectionId===input.connectionId;
    });
    const fields={operationId:input.roundId,stage:'reconcile',durationMs:Math.round(performance.now()-start)};
    if (matches.length!==1 || !matches[0]?.exit) {
        log.warn('workflow.model',{...fields,result:'failure',code:'ROOM_MODEL_UNVERIFIED'});
        return fail('ROOM_MODEL_UNVERIFIED');
    }
    log.debug('workflow.model',{...fields,result:'success'});
    return matches[0];
}

async function submit(session:SessionHandle,input:DurableProgramInput,authorize:()=>Promise<void>) {
    const task=await session.submit<DurableProgramInput,DurableChatOutput>({
        program:{kind:'llm.chat',version:'1'},input,requestId:input.roundId,deferStart:true,
    });
    const {task:state}=await task.status();
    if (state.status==='created') await bindCapabilities(task,[{kind:'llm',uri:'llm://'+input.connectionId,
        rights:['execute','write'],signalKey:'llmHandleId'}],authorize);
    return state;
}

function admit({db,row,provider}:Exchange,input:DurableProgramInput,reserved:number,kind:ExchangeKind) {
    const op=input.roundId;
    const admission=db.admitModel(op,row.invocationId,provider,input.model!,reserved);
    if (admission!==true) return admission;
    try {db.reserveBudget(op,row.rootRunId,reserved,row,kind==='handoff',kind==='handoff'?'handoff':'ordinary');}
    catch (error) {db.releaseModel(op,'undispatched');throw error;}
    const {messages:renderedMessages,connectionSnapshot:_credentials,...modelParameters}=input;
    db.audit.record(row,op+'-request','model',{renderedPromptHash:sha256HexSync(JSON.stringify(renderedMessages)),
        renderedMessages,...(kind==='handoff'?{modelParameters}:{})},op);
    return true;
}

export async function workflowModelExit(session:SessionHandle,exchange:Exchange,input:DurableProgramInput,
    reserved:number,authorize:()=>Promise<void>,kind:ExchangeKind) {
    await authorize();
    const admission=admit(exchange,input,reserved,kind);
    if (!admission) return;
    const state=admission==='settled'?await settledTask(session,input):await submit(session,input,authorize);
    if (!state.exit) return;
    if (Object.values(state.effects).some(effect=>effect.status==='indeterminate')) return fail('ROOM_MODEL_UNVERIFIED');
    if (Object.values(state.effects).some(effect=>effect.cleanupPending || effect.status==='leased')) return;
    return state.exit;
}
