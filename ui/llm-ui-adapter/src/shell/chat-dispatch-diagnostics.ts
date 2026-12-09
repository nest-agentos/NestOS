import type {ClientDiagnostic} from '@nestos/app-contracts/services';
import type {OperationDiagnostic} from '@nestos/llm-ui';

export type ChatDiagnosticReporter = (diagnostic: ClientDiagnostic) => void | Promise<void>;

/** Report the pre-dispatch guard without forwarding the input or current draft. */
export function reportChatDispatchFailure(report: ChatDiagnosticReporter | undefined, sessionId: string, event: OperationDiagnostic): void {
    if (!report || event.stage !== 'dispatch.gate' || event.result !== 'failed' || !event.code) return;
    try {
        void Promise.resolve(report({operation: `chat.${event.kind}`, operationId: event.operationId, sessionId,
            stage: event.stage, result: 'failure', code: event.code, durationMs: event.durationMs})).catch(() => {});
    } catch { /* Diagnostic delivery cannot change the chat operation. */ }
}
