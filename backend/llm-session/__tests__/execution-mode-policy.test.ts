import { expect, it } from 'vitest';
import { DEFAULT_SESSION_SETTINGS } from '../src/contracts';
import { mergeExecutionMode } from '../src/session/execution-mode-policy';

it('changes a persisted preference and ignores a legacy session lock', () => {
    const legacy = {...DEFAULT_SESSION_SETTINGS, executionMode: 'agent' as const, executionModeLocked: true};
    expect(mergeExecutionMode(legacy, { executionMode: 'chat' })).toEqual({ executionMode: 'chat', executionModeLocked: false });
    expect(mergeExecutionMode(legacy, { executionMode: undefined })).toEqual({ executionMode: 'agent', executionModeLocked: false });
    expect(() => mergeExecutionMode(legacy, { executionMode: 'invalid' as never })).toThrow('Invalid chat execution mode');
});
