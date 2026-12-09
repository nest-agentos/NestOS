import type { ChatSessionSettings } from '../contracts';

export function mergeExecutionMode(current: ChatSessionSettings, patch: Partial<ChatSessionSettings>) {
    const mode = patch.executionMode ?? current.executionMode;
    if (mode !== undefined && mode !== 'chat' && mode !== 'agent')
        throw Object.assign(new Error('Invalid chat execution mode'), {code: 'INVALID_EXECUTION_MODE'});
    return {executionMode: mode, executionModeLocked: false};
}
