import { createSessionHost, type SessionHost } from '../utils/host-ports';
import { FlowEventPages } from './flow-events';
import type { Kernel } from '@nestos/durable-kernel';
import { readFlowRunMembers } from '@nestos/llm-flow';
import type { PersistedRound } from './round-types';
import { indexFlowTasks, projectTaskInteractions, runTasks } from './flow-run-projection';
import { ulid } from './ulid';

async function readTaskIndex(kernel: Kernel, sessionId: string, host: SessionHost) {
    const operationId = ulid(), started = Date.now();
    let stage = 'inspect';
    try {
        const session = await kernel.inspectSession(sessionId);
        stage = 'list';
        const tasks = await session.listTasks();
        stage = 'index';
        const index = indexFlowTasks(tasks);
        host.logger.debug('flow.history.restore', {operationId, sessionId, stage, result: 'success',
            taskCount: tasks.length, durationMs: Date.now() - started});
        return {session, index};
    } catch (error) {
        const raw = (error as {code?: unknown})?.code;
        const code = typeof raw === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(raw) ? raw : 'FLOW_HISTORY_READ_FAILED';
        host.logger.warn('flow.history.restore', {operationId, sessionId, stage, result: 'failure', code, durationMs: Date.now() - started});
        throw error;
    }
}

function historyRoot(round: PersistedRound): string | undefined {
    if (!round.flow || round._deleted) return;
    if (['completed', 'failed', 'cancelled'].includes(round.status) && round.result?.flowInteractions?.length) return;
    return round.executions.find(execution => execution.role === 'primary')?.taskId;
}

/** A registry load owns its scope. Never reuse a listing across loads, sessions or runtimes. */
export function createFlowHistoryRestorer(kernel: Kernel, host: SessionHost = createSessionHost()) {
    const scopes = new WeakMap<object, Map<string, ReturnType<typeof readTaskIndex>>>();
    return async (round: PersistedRound, scope: object): Promise<PersistedRound> => {
        const rootId = historyRoot(round);
        if (!rootId) return round;
        let sessions = scopes.get(scope);
        if (!sessions) scopes.set(scope, sessions = new Map());
        const {sessionId} = round;
        let listing = sessions.get(sessionId);
        if (!listing) sessions.set(sessionId, listing = readTaskIndex(kernel, sessionId, host));
        const {session, index} = await listing;
        const root = index.byId.get(rootId);
        if (!root || root.program.kind !== 'flow.aggregate' || root.labels?.kind !== 'flow-root') return round;
        const members = await readFlowRunMembers({getShared: session.getShared}, root);
        const children = runTasks(root, index, members.map(member => member.taskId)).filter(task => task.id !== root.id);
        if (!children.length) return round;
        const events = new FlowEventPages();
        await events.sync(kernel, sessionId, children);
        const interactions = children.flatMap(task => projectTaskInteractions(task, events.get(task.id), host.translate));
        if (!interactions.length) return round;
        const flowInteractions = interactions.sort((a, b) => a.createdAt - b.createdAt);
        return {...round, result: {assistantBlocks: [], toolResults: [], ...round.result, flowInteractions}};
    };
}

/** Rebuild a display snapshot without modifying the Round or resuming its tasks. */
export function restoreFlowHistory(kernel: Kernel, round: PersistedRound, host?: SessionHost): Promise<PersistedRound> {
    return createFlowHistoryRestorer(kernel, host)(round, {});
}
