import {expect, it, vi} from 'vitest';
import {readSessionExecution} from '../../src/host/session-execution-view';

it('projects only the interruption code from the existing task read', async () => {
    const task = {id: 'a', rootTaskId: 'a', sessionId: 's', status: 'waiting', interactions: {}};
    const effect = {status: 'indeterminate', request: {prompt: 'secret'}, error: {code: 'LLM_INDETERMINATE', message: 'private'}};
    const listSessionTasks = vi.fn(async () => [{...task, effects: {a: effect}},
        {...task, id: 'b', effects: {b: {...effect, error: {code: 'invalid text'}}}},
        {...task, id: 'c', status: 'cancelled', effects: {c: effect}}]);
    expect(await readSessionExecution({listSessionTasks} as never, 's')).toEqual([
        {...task, epoch: 0, interruption: 'LLM_INDETERMINATE'},
        {...task, id: 'b', epoch: 0, interruption: 'QUEUE_EXECUTION_INDETERMINATE'},
    ]);
    expect(listSessionTasks).toHaveBeenCalledExactlyOnceWith('s');
});
