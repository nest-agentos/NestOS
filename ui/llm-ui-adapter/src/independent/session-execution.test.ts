import {expect, it, vi} from 'vitest';
import {SessionExecution} from './session-execution';
it('keeps the whole Flow waiting while a completed step has a pending structured successor', async () => {
    const request = {id: 'review', kind: 'input', status: 'pending', prompt: 'Review', requestedAt: 1,
        payload: {fields: {cards: {type: 'json'}}, values: {cards: []}}};
    const tasks = [{id: 'root', sessionId: 's', rootTaskId: 'root', status: 'waiting', interactions: {}},
        {id: 'step', sessionId: 's', rootTaskId: 'root', status: 'succeeded', interactions: {}},
        {id: 'input', sessionId: 's', rootTaskId: 'root', status: 'waiting', interactions: {review: request}}];
    const kernel = {listSessionTasks: vi.fn(async () => tasks)};
    const execution = new SessionExecution(kernel as never, 's', () => [{execution: {taskId: 'root'}}] as never,
        () => true, vi.fn(), vi.fn(), true);
    try {
        await execution.refresh(); expect(execution.waiting).toBe(true); expect(execution.running).toBe(true);
        expect(execution.interactions).toEqual([]);
        request.status = 'resolved'; tasks[2].status = 'succeeded';
        await execution.refresh(); expect(execution.waiting).toBe(false); expect(execution.running).toBe(true);
        tasks[0].status = 'succeeded'; await execution.refresh(); expect(execution.running).toBe(false);
    } finally {execution.dispose();}
});

it.each([
    {access: 'read', accessKnown: true},
    {access: 'write', accessKnown: true},
    {access: 'write', accessKnown: false},
] as const)('projects structured tool approval for the supplied access classification (%j)', async ({access, accessKnown}) => {
    const payload = {calls: [{tool: 'Grep', args: {pattern: 'mdx'}}], toolPermission: {outcome: 'ask', revision: null, defaultRevision: 0, access, accessKnown}};
    const request = {id: 'approval', kind: 'approval', status: 'pending', prompt: 'Authorize tool', requestedAt: 1, payload};
    const task = {id: 'root', sessionId: 's', rootTaskId: 'root', status: 'waiting', interactions: {approval: request}};
    const respond = vi.fn(async () => {});
    const kernel = {listSessionTasks: async () => [task], openTask: async () => ({status: async () => ({task}), respond})};
    const execution = new SessionExecution(kernel as never, 's', () => [{execution: {taskId: 'root'}}] as never,
        () => true, vi.fn(), vi.fn());
    try {
        await execution.refresh();
        const view = execution.interactions[0];
        expect(view).toMatchObject({
            title: expect.stringContaining('Grep'),
            facts: [{label: expect.any(String), value: 'Grep'}, {label: expect.any(String), value: expect.any(String)}],
            details: [{label: expect.any(String), text: expect.stringContaining('"pattern": "mdx"')}],
            decisions: [
                {id: 'rejected', label: expect.any(String)},
                {id: 'approved', label: expect.any(String)},
                ...(accessKnown ? [{id: 'read', label: expect.any(String)}] : []),
                {id: 'all', label: expect.any(String)},
            ],
        });
        expect(view.detail).not.toContain('defaultRevision');
        const input = {id: view.id, revision: 1, response: {kind: 'approval' as const, decisionId: 'read'}};
        const context = {operationId: 'approve-tool', viewId: 'view'};
        if (!accessKnown) {
            await expect(execution.respond(input, context)).rejects.toMatchObject({code: 'TOOL_PERMISSION_DECISION_INVALID'});
            expect(respond).not.toHaveBeenCalled();
            return;
        }
        await expect(execution.respond(input, context)).resolves.toMatchObject({status: 'accepted'});
        expect(respond).toHaveBeenCalledWith({interactionId: 'approval', value: {approved: false, toolPermission: 'read'}},
            {requestId: 'approve-tool'});
    } finally {execution.dispose();}
});

it('uses the attached task approval without waiting for a stale execution read', async () => {
    let completeQuery!: (tasks: never[]) => void;
    const readExecution = vi.fn(() => new Promise<never[]>(resolve => {completeQuery = resolve;}));
    const execution = new SessionExecution({} as never, 's', () => [{execution: {taskId: 'root'}}] as never,
        () => true, vi.fn(), vi.fn(), false, readExecution);
    const approval = {id: 'approval', kind: 'approval', status: 'pending', requestedAt: 1, prompt: 'Authorize tool'};
    const task = {id: 'root', sessionId: 's', rootTaskId: 'root', status: 'waiting', interactions: {approval}};
    try {
        const pendingRead = execution.refresh();
        execution.observeAttached({...task, id: 'elsewhere', rootTaskId: 'elsewhere'} as never);
        expect(execution.interactions).toEqual([]);
        execution.observeAttached(task as never);
        expect(execution.interactions[0]).toMatchObject({kind: 'approval', state: 'pending'});
        completeQuery([]);
        await pendingRead;
        expect(execution.interactions[0]).toMatchObject({kind: 'approval', state: 'pending'});
        expect(readExecution).toHaveBeenCalledOnce();
    } finally {execution.dispose();}
});
