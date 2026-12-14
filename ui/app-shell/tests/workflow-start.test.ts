// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {randomUUID} from '@nestos/common';
import type {RoomWorkflowOperatorPort} from '@nestos/app-contracts/services';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
    sessionStorage.clear();
});

async function host(owner: string) {
    const {setFileRecoveryOwner} = await import('../src/persistence/file-recovery-store');
    setFileRecoveryOwner(owner);
    return (await import('../src/rooms/workflow-start')).submitWorkflowStart;
}

function request(projectId = 'root') {
    const id = randomUUID();
    return {projectId, kind: 'start' as const, runId: id, branchId: id, operationId: randomUUID(),
        benchmark: {scenario: 'scatter' as const, connectionId: 'test'}, initialInput: 'private material',
        confirmDigest: 'approved', evidenceEntryIds: []};
}

it('reconciles a re-confirmed workflow after reload with the original identity only in its user and project scope', async () => {
    const submit = await host('alice'), command = request();
    const change = vi.fn<RoomWorkflowOperatorPort['change']>(async req => req)
        .mockRejectedValueOnce({code: 'ETIMEOUT', outcome: 'unknown'});
    await expect(submit({change}, command)).rejects.toMatchObject({code: 'ETIMEOUT'});
    expect(JSON.stringify(sessionStorage)).not.toContain(command.initialInput);
    expect(JSON.stringify(sessionStorage)).not.toContain(command.confirmDigest);
    vi.resetModules();
    const other = await host('bob');
    expect(change).toHaveBeenCalledOnce();
    expect((await other({change}, request())).runId).not.toBe(command.runId);
    const restored = await host('alice');
    expect((await restored({change}, request('another'))).runId).not.toBe(command.runId);
    expect((await restored({change}, {...request(), confirmDigest: 'changed'})).runId).not.toBe(command.runId);
    await restored({change}, request());
    expect(change).toHaveBeenLastCalledWith(command);
    expect((await restored({change}, request())).runId).not.toBe(command.runId);
});

it('preserves an unresolved identity across a mismatched receipt and a failed access check', async () => {
    const submit = await host('alice'), command = request();
    const change = vi.fn<RoomWorkflowOperatorPort['change']>(async req => req)
        .mockResolvedValueOnce(request()).mockRejectedValueOnce({code: 'EACCES'});
    await expect(submit({change}, command)).rejects.toMatchObject({code: 'WORKFLOW_START_RECEIPT_MISMATCH'});
    await expect(submit({change}, request())).rejects.toMatchObject({code: 'EACCES'});
    await submit({change}, request());
    expect(change).toHaveBeenLastCalledWith(command);
});

it.each(['WORKFLOW_START_RECONCILE_REQUIRED', 'WORKFLOW_COMMAND_RECONCILE_REQUIRED'])(
    'reuses the accepted start after a reload when the host reports %s', async code => {
        const submit = await host('alice'), command = request();
        const change = vi.fn<RoomWorkflowOperatorPort['change']>(async req => req).mockRejectedValueOnce({code});
        await expect(submit({change}, command)).rejects.toMatchObject({code});
        vi.resetModules();
        const reconcile = await host('alice');
        expect(change).toHaveBeenCalledOnce();
        await reconcile({change}, request());
        expect(change).toHaveBeenLastCalledWith(command);
        expect(sessionStorage.length).toBe(0);
    });

it.each(['missing', 'throws'])('keeps the live operation without storage when native randomUUID is %s', async mode => {
    const native = mode === 'missing' ? undefined : () => {throw Error('unsupported');};
    vi.stubGlobal('crypto', {randomUUID: native, getRandomValues: crypto.getRandomValues.bind(crypto)});
    const submit = await host('fallback'), command = request();
    const change = vi.fn<RoomWorkflowOperatorPort['change']>(async req => req)
        .mockRejectedValueOnce({code: 'HTTP_CONNECTION_LOST'});
    vi.stubGlobal('sessionStorage', undefined);
    await expect(submit({change}, command)).rejects.toMatchObject({code: 'HTTP_CONNECTION_LOST'});
    await submit({change}, request());
    expect(change).toHaveBeenLastCalledWith(command);
});
