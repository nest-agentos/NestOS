import {hasFlowControlTree} from '@nestos/llm-flow/contracts';
import {SessionCommand, type SubmissionRequest, type Round, type ISessionRepository} from '../contracts';
import {taskExecutionStat, type Kernel, type TaskRecord} from '@nestos/durable-kernel';
import type {ICommandBus} from '../contracts';
import {persistTerminalRound} from './instruction-round-recovery';
import type {PersistedRound} from '../persistence/round-types';
const failure=(code:string)=>Object.assign(new Error(code),{code});

export interface SessionSubmissionOptions {contexts:{open(id:string):Promise<{commandBus:Pick<ICommandBus,'execute'>;dispose():Promise<void>}>}; repository: Pick<ISessionRepository, 'readDocument'>;
    kernel: Pick<Kernel,'inspectSession'>; ensureWritable?(sessionId: string): Promise<boolean>;
    recoverHistory?(round:PersistedRound,task:TaskRecord,branch:string):Promise<void>}
function requireValue(value: unknown, code: string): asserts value {if (!value) throw failure(code);}
export interface SessionSubmissionObservation {controlCapabilities?: {pause:'boundary'|'none';resume:boolean}; sessionId: string; outcome: 'running' | 'unknown' | 'succeeded' | 'failed' | 'cancelled'; code?: string; executionOutcome?: 'not-started'}
/** Recover the admitted Session and inspect durable facts without activating a view or replaying input. */
export function createSessionSubmission(options: SessionSubmissionOptions) {
    const inspect = async (request: SubmissionRequest): Promise<SessionSubmissionObservation> => {
        if (options.ensureWritable && !await options.ensureWritable(request.expectedSessionId!))
            return {sessionId: request.expectedSessionId!, outcome: 'unknown', code: 'SESSION_WRITER_UNAVAILABLE'};
        return inspectSubmission(options, request);
    };
    return {inspect, async start(request: SubmissionRequest) {
        requireValue(request.expectedSessionId && request.submission?.id && request.expectedBranch, 'SUBMISSION_INVALID');
        if (options.ensureWritable && !await options.ensureWritable(request.expectedSessionId))
            throw Object.assign(failure('SESSION_WRITER_UNAVAILABLE'), {executionOutcome: 'not-started', retryable: true});
        const lease = await options.contexts.open(request.expectedSessionId).catch(error => {
            if ((error as {code?:string})?.code === 'SERVICE_STOPPING')
                throw Object.assign(error as Error, {executionOutcome:'not-started',retryable:true});
            throw error;
        });
        try {await lease.commandBus.execute(SessionCommand.Submit, request);}
        catch (error) {
            if ((error as {code?: string})?.code === 'QUEUE_READ_ONLY')
                throw Object.assign(error as Error, {executionOutcome: 'not-started', retryable: true});
            throw error;
        }
        finally {await lease.dispose();}
        return inspect(request);
    }};
}
async function inspectSubmission(options: SessionSubmissionOptions, request: SubmissionRequest): Promise<SessionSubmissionObservation> {
    const sessionId = request.expectedSessionId!, id = request.submission!.id;
    const raw = await options.repository.readDocument(sessionId, `round-${id}.json`);
    if (!raw) return {sessionId, outcome: 'unknown', code: 'SUBMISSION_RECEIPT_UNKNOWN'};
    const round = JSON.parse(raw) as PersistedRound;
    requireValue(round.id === id && round.sessionId === sessionId
        && JSON.stringify(round.submission) === JSON.stringify(request.submission), 'SUBMISSION_HISTORY_CONFLICT');
    if (!isTerminalRound(round)) {
        const lease = await options.contexts.open(sessionId);
        await lease.dispose();
    }
    const primary = round.executions.find(execution => execution.role === 'primary');
    if (!primary) return {sessionId, outcome: 'unknown', code: 'SUBMISSION_EXECUTION_MISSING'};
    const snapshot=await (await options.kernel.inspectSession(sessionId)).snapshot(),task=snapshot.tasks.find(row=>row.id===primary.taskId);
    if(!task)return {sessionId,outcome:'unknown',code:'SUBMISSION_EXECUTION_MISSING'};
    requireValue(task.sessionId===sessionId&&task.labels?.roundId === id, 'SUBMISSION_EXECUTION_CONFLICT');
    const supported = task.program?.kind !== 'flow.aggregate' && task.labels?.kind !== 'flow-root' || hasFlowControlTree(task);
    const controlCapabilities = {pause:supported ? 'boundary' as const : 'none' as const, resume:supported};
    const execution=taskExecutionStat(task,snapshot.tasks);
    if(execution.indeterminate)return {sessionId,controlCapabilities,outcome:'unknown',code:execution.code??'SUBMISSION_EFFECT_INDETERMINATE'};
    if(!execution.settled)return {sessionId,controlCapabilities,outcome:'running'};
    if(!task.exit)return {sessionId,controlCapabilities,outcome:'unknown',code:'SUBMISSION_EXIT_MISSING'};
    if(!isTerminalRound(round)){
        if(!primary.invocation||task.labels?.invocationId!==primary.invocation.invocationId||!request.expectedBranch||!options.recoverHistory)
            return {sessionId,controlCapabilities,outcome:'running',code:'SUBMISSION_SETTLEMENT_PENDING'};
        await options.recoverHistory(round,task,request.expectedBranch);
    }
    const outcome = task.exit.status === 'succeeded' ? 'succeeded' : task.exit.status === 'cancelled' ? 'cancelled' : 'failed';
    const code = (task.exit.error as {code?: string})?.code;
    return {sessionId, controlCapabilities, outcome, ...(outcome === 'failed' ? {code: code && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'SUBMISSION_EXECUTION_FAILED',
        ...(bindingRejectedBeforeDispatch(task)?{executionOutcome:'not-started' as const}:{})} : {})};
}

const isTerminalRound=(round:Round)=>['completed','failed','cancelled'].includes(round.status);

/** Restore missing history from an already-settled submission and its bound task. */
export const recoverSubmissionHistory=(repository:ISessionRepository,log:(fields:object)=>void)=>async(round:PersistedRound,task:TaskRecord,branch:string):Promise<void>=>{
    const started=Date.now();
    const raw=await repository.readDocument(round.sessionId,`round-${round.id}.json`);
    requireValue(raw,'SUBMISSION_HISTORY_CONFLICT');
    const saved=JSON.parse(raw) as PersistedRound;
    requireValue(saved.sessionId===round.sessionId&&saved.id===round.id&&JSON.stringify(saved.submission)===JSON.stringify(round.submission)
        &&saved.executions.some(row=>row.role==='primary'&&row.taskId===task.id&&row.invocation?.invocationId===task.labels?.invocationId),'SUBMISSION_HISTORY_CONFLICT');
    if(isTerminalRound(saved))return;
    requireValue((await repository.getManifest(round.sessionId)).currentBranch===branch,'SUBMISSION_HISTORY_CONFLICT');
    const status=await persistTerminalRound(repository,saved,task);
    log({operation:'session.history.recover',operationId:round.id,sessionId:round.sessionId,stage:'terminal-submission',result:'success',
        taskId:task.id,outcome:status,durationMs:Date.now()-started});
};

/** The first harness effect rejects a stale binding before submitting any native turn. */
function bindingRejectedBeforeDispatch(task:TaskRecord):boolean {
    const effect=task.effects.harness;
    return task.program.kind==='kernel-adapters.harness'&&task.exit?.error?.code==='CONTEXT_BINDING_CHANGED'
        &&effect?.request.kind==='harness.execute'&&effect.status==='failed'&&effect.error?.code==='CONTEXT_BINDING_CHANGED'
        &&!effect.cleanupPending&&effect.attempts?.length===1&&effect.attempts[0].outcome==='failed'&&!effect.replayAuthorized;
}
