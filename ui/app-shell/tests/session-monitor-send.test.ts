import {expect, it, vi} from 'vitest';
import {remoteSessionPath} from '@nestos/app-contracts';
import {SessionCommand} from '@nestos/llm-session/contracts';
import {createMonitorSender} from '../src/projects/session-monitor-send';

it('submits local instructions via submitSession with stable operationId and preferred target', async () => {
    const submitSession = vi.fn(async request => ({operationId: request.submission.id, status: 'accepted' as const}));
    const execute = vi.fn(async (name: string) => {
        if (name === SessionCommand.ListTargets) {
            return {entries: [{name: 'Default', target: {kind: 'agent', id: 'default', version: '1', digest: 'd'}}]};
        }
        return {operationId: 'op-1', status: 'pending'};
    });
    const send = createMonitorSender({
        backend: {submitSession},
        repository: {
            getManifest: async () => ({id: 's1', currentBranch: 'main', branches: {main: null}, createdWithAgentId: 'default'} as never),
            readDocument: async () => null,
        },
        commandBus: {execute} as never,
    });

    await send({sessionId: 's1', path: '/s1', branch: 'main'}, '  Run tests  ', 'op-1');
    expect(submitSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        expectedSessionId: 's1',
        expectedBranch: 'main',
        source: {kind: 'composer', text: 'Run tests', attachments: [], values: {}},
        submission: {id: 'op-1', source: {kind: 'conversation', ownerId: 's1', id: 'op-1'}},
    }));
});

it('sends remote native instructions through the conversation port and closes the handle', async () => {
    const remoteSend = vi.fn(async () => ({}) as never);
    const close = vi.fn(async () => {});
    const openConversation = vi.fn(async () => ({
        conversation: {
            read: async () => ({disconnected: false, canSend: true, canQueue: false, canSteer: false}),
            send: remoteSend,
            close,
        },
    }) as never);
    const send = createMonitorSender({
        backend: {submitSession: vi.fn()},
        repository: {getManifest: vi.fn(), readDocument: vi.fn()},
        opening: {openConversation},
    });
    const path = remoteSessionPath('/P', 'codex', 'native-1');
    await send({sessionId: path, path}, 'Continue refactor', 'op-remote-1');
    expect(openConversation).toHaveBeenCalledExactlyOnceWith(path);
    expect(remoteSend).toHaveBeenCalledExactlyOnceWith('Continue refactor', [], undefined, 'op-remote-1');
    expect(close).toHaveBeenCalledOnce();
});
