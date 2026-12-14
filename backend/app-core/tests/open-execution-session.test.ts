import {expect, it, vi} from 'vitest';
import {KernelError, KernelErrorCode, type Kernel} from '@nestos/durable-kernel';
import {roomExecutionSession} from '../src/rooms/execution-session';
import {openExecutionSession} from '../src/rooms/open-execution-session';
import {WorkflowExecution} from '../src/rooms/workflow-execution';

const id = (roomId: string) => roomExecutionSession({projectId: 'project', roomId});

function fixture() {
    const submit = vi.fn(async (_request: {requestId: string}) => ({}));
    const openSession = vi.fn(async (id: string) => ({id, submit}));
    const createSession = vi.fn(async ({id}: {id: string}) => ({id, submit}));
    const kernel = {openSession, createSession, registerProgram: vi.fn(), registerEffect: vi.fn()} as unknown as Kernel;
    return {kernel, openSession, createSession, submit};
}

it('shares pending session opens only within the same kernel and session ID', async () => {
    const a = fixture(), b = fixture();
    const opens = await Promise.all([
        openExecutionSession(a.kernel, id('one')), openExecutionSession(a.kernel, id('one')),
        openExecutionSession(a.kernel, id('two')), openExecutionSession(b.kernel, id('one')),
    ]);
    expect(opens[0]).toBe(opens[1]);
    expect(opens[0]).not.toBe(opens[3]);
    expect(a.openSession).toHaveBeenCalledTimes(2);
    expect(b.openSession).toHaveBeenCalledOnce();
    await openExecutionSession(a.kernel, id('one'));
    expect(a.openSession).toHaveBeenCalledTimes(3);
});

it('clears a failed open for a later retry without creating a session on unrelated errors', async () => {
    const {kernel, openSession, createSession} = fixture();
    const failure = new KernelError(KernelErrorCode.STORAGE_CORRUPT, 'storage failed');
    openSession.mockRejectedValueOnce(failure);
    const open = () => openExecutionSession(kernel, id('one'));
    const first = await Promise.allSettled([open(), open()]);
    expect(first).toEqual(Array(2).fill({status: 'rejected', reason: failure}));
    expect(createSession).not.toHaveBeenCalled();
    await expect(open()).resolves.toMatchObject({id: id('one')});
    expect(openSession).toHaveBeenCalledTimes(2);
});

it('coalesces first creation while authorizing, leasing and submitting each workflow command separately', async () => {
    const {kernel, openSession, createSession, submit} = fixture();
    openSession.mockRejectedValue(new KernelError(KernelErrorCode.SESSION_NOT_FOUND, 'new session'));
    const lease = {acquireMetadataLease: vi.fn(async () => true), acquireLater: vi.fn(async () => true)};
    const authorize = vi.fn(async () => {});
    const services = {} as ConstructorParameters<typeof WorkflowExecution>[1];
    const execution = new WorkflowExecution(kernel, services, {admit: vi.fn()}, lease,
        async () => {throw new Error('unexpected repository access');}, authorize);
    const job = {projectId: 'project', runId: 'run', branchId: 'main'};
    await Promise.all([execution.arm(job, 'a'), execution.arm(job, 'b')]);
    expect(openSession).toHaveBeenCalledOnce();
    expect(createSession).toHaveBeenCalledOnce();
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(lease.acquireMetadataLease).toHaveBeenCalledTimes(2);
    expect(lease.acquireLater).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls.map(([request]) => request.requestId).sort()).toEqual(['workflow-a', 'workflow-b']);
});
