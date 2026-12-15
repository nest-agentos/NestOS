import type {EffectExecutionContext} from '@nestos/durable-kernel';

/** Shared subset of the direct host command and durable effect contexts. */
export type MailExecution = import('../session/analysis-batch').AnalysisTracking & Pick<EffectExecutionContext,
    'sessionId' | 'taskId' | 'effectId' | 'abortSignal' | 'sessionState' | 'waitForObservation'>;
