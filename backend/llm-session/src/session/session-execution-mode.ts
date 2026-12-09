import type { ISessionRepository } from '../persistence/types';
import type { TaskInput } from '../core/types';
import { directExecutionMode, snapshotTaskInput } from './direct-execution-mode';

/** Resolve the preference at admission. Queued inputs already carry their accepted mode. */
export async function resolveSessionExecutionMode(engine: Pick<ISessionRepository, 'getSessionSettings'>, input: TaskInput): Promise<TaskInput> {
    if (input.sendIntent?.execution.kind === 'flow' || input.overrides?.flowId
        || directExecutionMode(input) !== undefined || input.instructionId) return input;
    const {executionMode} = await engine.getSessionSettings(input.sessionId);
    return executionMode === undefined ? input : snapshotTaskInput({...input, overrides: {...input.overrides, executionMode}});
}
