import {createModuleLogger} from '@nestos/common';
import type {ApplicationServices} from '@nestos/app-contracts/services';
import type {ProjectConversationPort, ProjectConversationSnapshot, ProjectRemoteMountPort} from '@nestos/app-contracts/services';
import type {GameLlmDocument} from '@nestos/entertainment-ui';

const log = createModuleLogger('game-harness');
export const harnessPrefix = 'harness:';
export type GameHarness = Pick<ApplicationServices, 'agentService' | 'projects'>;
type Connections = NonNullable<GameHarness['agentService']['getHarnessConnections']>;
type Connection = Awaited<ReturnType<Connections>>[number];

export async function harnessConnections(services?: GameHarness): Promise<Connection[]> {
    const remote = services?.projects.remoteMounts;
    if (!remote) return [];
    return (await services.agentService.getHarnessConnections?.() ?? []).filter(connection => eligible(remote, connection));
}

function eligible(remote: ProjectRemoteMountPort, connection: Connection): boolean {
    const root = remote.list(connection.projectId).find(item => item.at === '/');
    return connection.enabled !== false && (!connection.directory || connection.directory === '/')
        && !!root?.serverProjectId && root.connectionId === connection.nodeConnectionId
        && (root.capabilities?.sessionControl ?? root.access === 'rw');
}

export async function harnessGameResult(services: GameHarness | undefined, id: string, title: string, prompt: string,
    operationId: string, signal: AbortSignal, document?: GameLlmDocument): Promise<string> {
    const remote = services?.projects.remoteMounts;
    const connection = (await harnessConnections(services)).find(item => item.id === id);
    if (!remote || !connection) throw Object.assign(new Error('Harness selection unavailable'), {code: 'GAME_TARGET_UNAVAILABLE'});
    signal.throwIfAborted();
    if (new TextEncoder().encode(prompt).length > 128 * 1024) throw Object.assign(new Error('Harness prompt too large'), {code: 'TEXT_INPUT_TOO_LARGE'});
    const port = await remote.projectConversation(connection.projectId, connection.profileId, undefined, {signal, timeoutMs: 8_000},
        false, undefined, title);
    let state: ProjectConversationSnapshot | undefined;
    try {
        signal.throwIfAborted();
        state = await port.send(prompt, document ? [{kind: 'text', name: document.name, content: document.text, mimeType: 'text/plain'}] : [],
            connection.selection, operationId);
        return await waitForAnswer(port, state, operationId, signal);
    } finally {
        try {await port.close();}
        catch {log.warn('game.harness', {operationId, stage: 'close', result: 'failure', code: 'GAME_HARNESS_CLOSE_FAILED'});}
    }
}

async function waitForAnswer(port: ProjectConversationPort, initial: ProjectConversationSnapshot, operationId: string,
    signal: AbortSignal): Promise<string> {
    let state = initial;
    const started = performance.now();
    try {
        while (true) {
            signal.throwIfAborted();
            if (state.requests.length) throw Object.assign(new Error('Harness interaction required'), {code: 'GAME_HARNESS_INTERACTION'});
            if (state.resultError?.operationId === operationId) throw new Error('Harness turn failed');
            if (!state.pending && state.observation.execution === 'idle') return answer(state);
            await waitForChange(port, signal);
            state = await port.refresh();
        }
    } finally {
        const {sessionId, canInterrupt, observation, submittedTurnId} = state;
        const turnId = observation.activeTurnId ?? submittedTurnId;
        if ((signal.aborted || state.requests.length) && sessionId && turnId && canInterrupt) {
            try {await port.interrupt({sessionId, turnId});}
            catch {log.warn('game.harness', {operationId, stage: 'interrupt', result: 'failure', code: 'GAME_HARNESS_INTERRUPT_FAILED',
                durationMs: Math.round(performance.now() - started)});}
        }
    }
}

function answer(state: ProjectConversationSnapshot): string {
    if (state.observation.lastResult === 'failed' || state.observation.lastResult === 'cancelled') throw new Error('Harness turn failed');
    const messages = state.messages.filter(message => message.role === 'assistant'
        && (!state.submittedTurnId || message.turnId === state.submittedTurnId || !message.turnId)
        && !message.contentPartKinds?.includes('assistant.reasoning'));
    return messages.at(-1)?.text ?? '';
}

function waitForChange(port: ProjectConversationPort, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
        let unsubscribe = () => {};
        const finish = () => {
            window.clearTimeout(timer); signal.removeEventListener('abort', finish); unsubscribe(); resolve();
        };
        const timer = window.setTimeout(finish, 1500);
        signal.addEventListener('abort', finish, {once: true});
        try {unsubscribe = port.subscribe(finish);} catch { /* Refresh reads the authorized snapshot. */ }
        if (signal.aborted) finish();
    });
}
