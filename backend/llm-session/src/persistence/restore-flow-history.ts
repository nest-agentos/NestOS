import { createSessionHost, type SessionHost } from '../utils/host-ports';
import { FlowEventPages } from './flow-events';
import type { Kernel } from '@nestos/durable-kernel';
import { readFlowRunMembers } from '@nestos/llm-flow';
import type { PersistedRound } from './round-types';
import { projectTaskInteractions, runTasks } from './flow-run-projection';

/** Rebuild a display snapshot without modifying the Round or resuming its tasks. */
export async function restoreFlowHistory(kernel: Kernel, round: PersistedRound, host: SessionHost = createSessionHost()): Promise<PersistedRound> {
    if (!round.flow || round._deleted || (['completed', 'failed', 'cancelled'].includes(round.status) && round.result?.flowInteractions?.length)) return round;
    const rootId = round.executions.find(execution => execution.role === 'primary')?.taskId;
    if (!rootId) return round;
    const session = await kernel.inspectSession(round.sessionId);
    const tasks = await session.listTasks();
    const root = tasks.find(task => task.id === rootId);
    if (!root || root.program.kind !== 'flow.aggregate' || root.labels?.kind !== 'flow-root') return round;
    const members = await readFlowRunMembers({...session, listTasks: async () => tasks}, root);
    const children = runTasks(root, tasks, members.map(member => member.taskId)).filter(task => task.id !== root.id);
    const events = new FlowEventPages();
    await events.sync(kernel, round.sessionId, children);
    const interactions = children.flatMap(task => projectTaskInteractions(task, events.get(task.id), host.translate));
    if (!interactions.length) return round;
    return { ...round, result: { assistantBlocks: [], toolResults: [], ...round.result, flowInteractions: interactions.sort((a, b) => a.createdAt - b.createdAt) } };
}
