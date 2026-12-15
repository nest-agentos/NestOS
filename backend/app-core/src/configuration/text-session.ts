import {t, createModuleLogger} from '@nestos/common';
import {SessionCommand, assistantResponseText, type Round, type SessionInstructionQueue, type SubmissionRequest} from '@nestos/llm-session/contracts';
import type {ApplicationBackend, LocalApplicationServices} from '@nestos/app-contracts/services';
import {storeTextDocument, type TextDocument} from './text-document';

type Request = Parameters<ApplicationBackend['generateText']>[0];
interface TextSessionOptions {
    isolated?: boolean;
    attachments?: SubmissionRequest['attachments'];
    waitForObservation?<T>(observe: (signal: AbortSignal) => Promise<T>, options?: {confirmLocalStop?: boolean}): Promise<T>;
}
const failure = (code: string) => Object.assign(new Error(code), {code});
/** Uses the ordinary durable submission path and observes only this operation's round. */
export async function generateInSession(services: LocalApplicationServices, request: Request, connectionId: string,
    modelName: string | undefined, signal: AbortSignal, document?: TextDocument, options: TextSessionOptions = {}): Promise<string> {
    const call=await submitTextSession(services,request,connectionId,modelName,signal,document,options);
    try {return await (options.waitForObservation ? options.waitForObservation(call.read,{confirmLocalStop:true}) : call.read(signal));}
    finally {await call.dispose();}
}

/** Split admission from observation so a batch can wait under one Kernel observation permit. */
export async function submitTextSession(services: LocalApplicationServices, request: Request, connectionId: string,
    modelName: string | undefined, signal: AbortSignal, document?: TextDocument, options: TextSessionOptions = {}) {
    if (!services.acquireConversation) throw failure('TEXT_SESSION_UNAVAILABLE');
    const lease = await services.acquireConversation(request.sessionId);
    try {
        signal.throwIfAborted();
        await lease.commandBus.execute('vcs.branch.switch', {branchName: 'main'});
        const file = document && await storeTextDocument(services.sessionRepository, request, document, signal);
        signal.throwIfAborted();
        await lease.commandBus.execute(SessionCommand.Submit, {
            expectedSessionId: request.sessionId, expectedBranch: 'main', target: {kind: 'agent', id: 'default'},
            source: {kind: 'composer', text: generationPrompt(request, document), values: {}, attachments: []},
            ...(file || options.attachments ? {attachments: [...(file ? [file] : []), ...(options.attachments ?? [])]} : {}),
            submission: {id: request.operationId, source: {kind: 'text-generation', ownerId: request.sessionId, id: request.operationId}},
            overrides: {connectionId, modelName, executionMode: 'chat', webSearchEnabled: false,
                ...(document || options.isolated ? {includeConversationHistory: false} : {}),
                ...(request.thinkingEnabled !== undefined ? {thinkingEnabled: request.thinkingEnabled} : {})},
            historyPolicy: options.isolated ? 'exclude' : 'none',
        });
        const read = (activeSignal: AbortSignal) => observe(services, request, activeSignal, lease.commandBus);
        return {read,dispose:()=>lease.dispose()};
    } catch(error) {await lease.dispose();throw error;}
}

function generationPrompt(request: Request, document?: TextDocument): string {
    return [`${t('textGeneration.instructions')}\n${request.prompt}`,
        request.source && `${t('textGeneration.source')}\n${request.source}`,
        document && t('textGeneration.document', {name: document.name}),
        request.previousDraft && `${t('textGeneration.previousDraft')}\n${request.previousDraft}`].filter(Boolean).join('\n\n');
}

type SubmissionIdentity=Pick<Request,'sessionId'|'operationId'>;

/** Reattach to an admitted round without re-reading its materials or sending a second instruction. */
export async function resumeTextSession(services:LocalApplicationServices, request:SubmissionIdentity) {
    if(!services.acquireConversation)throw failure('TEXT_SESSION_UNAVAILABLE');
    const lease=await services.acquireConversation(request.sessionId);
    try {
        const queue=await lease.commandBus.execute<SessionInstructionQueue>(SessionCommand.GetInstructionQueue);
        const history=await services.sessionRepository.readHistoryChain?.(request.sessionId);
        if(queue.items.some(row=>row.id===request.operationId)||history?.rounds.some(r=>r.submission?.id===request.operationId)) {
            const read=(signal:AbortSignal)=>observe(services,request,signal,lease.commandBus);
            return {read,dispose:()=>lease.dispose()};
        }
    } catch(error) {await lease.dispose();throw error;}
    await lease.dispose();
}

function observe(services: LocalApplicationServices, request: SubmissionIdentity, signal: AbortSignal,
    commands: import('@nestos/llm-session/contracts').ICommandBus): Promise<string> {
    return new Promise((resolve, reject) => {new TextSessionObserver(services, request, signal, commands, resolve, reject).start();});
}
class TextSessionObserver {
    private checking = false;
    private again = false;
    private finished = false;
    private roundId?: string;
    private unsubscribe = () => {};
    private timer?: ReturnType<typeof setInterval>;
    constructor(private services: LocalApplicationServices, private request: SubmissionIdentity, private signal: AbortSignal,
        private commands: import('@nestos/llm-session/contracts').ICommandBus,
        private resolve: (content: string) => void, private reject: (error: unknown) => void) {}
    start(): void {
        this.unsubscribe = this.services.sessionRepository.subscribe(change => {
            if (!change?.sessionId || change.sessionId === this.request.sessionId) this.check();
        });
        this.timer = setInterval(this.check, 1000); this.signal.addEventListener('abort', this.check); this.check();
    }
    private finish = (error?: unknown, content?: string): void => {
        if (this.finished) return; this.finished = true; this.unsubscribe(); clearInterval(this.timer);
        this.signal.removeEventListener('abort', this.check); error ? this.reject(error) : this.resolve(content!);
    };
    private check = (): void => {
        if (this.finished) return; if (this.checking) {this.again = true; return;} this.checking = true;
        void this.inspect().catch(this.finish).finally(() => {this.checking = false; if (this.again) {this.again = false; this.check();}});
    };
    private async inspect(): Promise<void> {
        const repository = this.services.sessionRepository, {sessionId, operationId} = this.request;
        const round: Round | undefined = this.roundId ? JSON.parse(await repository.readDocument(sessionId, `round-${this.roundId}.json`) ?? 'null')
            : (await repository.readHistoryChain?.(sessionId))?.rounds.find(item => item.submission?.id === operationId);
        if (round) this.roundId = round.id;
        const queue = await this.commands.execute<SessionInstructionQueue>(SessionCommand.GetInstructionQueue);
        const queued = queue.items.find(item => item.id === operationId);
        if (this.signal.aborted && this.signal.reason?.code==='WORKER_OBSERVATION_DRAINED') {
            this.finish(this.signal.reason);
            return;
        }
        if (this.signal.aborted) {await this.cancel(queue, round); return;}
        if (queued?.state === 'failed' || queued?.state === 'uncertain') throw failure('TEXT_SESSION_FAILED');
        if (!round || !['completed', 'failed', 'cancelled'].includes(round.status)) return;
        this.finish(undefined, completedText(round));
    }
    private async cancel(queue: SessionInstructionQueue, round?: Round): Promise<void> {
        const queued = queue.items.find(item => item.id === this.request.operationId);
        const executions = round?.executions ?? [];
        if (queued?.state === 'dispatching' && !executions.length) return;
        if (queued && queued.state !== 'dispatching') {
            try {await this.commands.execute(SessionCommand.EditInstructionQueue, {action: 'remove', id: queued.id, expectedRevision: queue.revision});}
            catch (error) {if ((error as {code?: string}).code === 'QUEUE_CONFLICT') return; throw error;}
        }
        for (const execution of executions) await this.services.kernel.kernel.cancel(this.request.sessionId, execution.taskId, 'Text generation cancelled');
        if (queued || round?.executions.length || (round && ['completed', 'failed', 'cancelled'].includes(round.status))) this.finish(failure('TEXT_CANCELLED'));
    }
}
function completedText(round: Round): string {
    if (round.status !== 'completed') throw failure(round.status === 'cancelled' ? 'TEXT_CANCELLED' : 'TEXT_SESSION_FAILED');
    const content = assistantResponseText(round);
    const finishReason = round.result?.finishReason;
    const metadata = {operationId: round.submission?.id, roundId: round.id, stage: 'output', result: content ? 'available' : 'empty', finishReason, outputCharacters: content.length};
    if (finishReason === 'length') createModuleLogger('text-generation').warn('text.output', metadata);
    if (!content) throw failure('TEXT_OUTPUT_EMPTY'); return content;
}
