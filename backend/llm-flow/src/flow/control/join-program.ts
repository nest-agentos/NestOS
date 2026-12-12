import type { DagNodeOutcome, FlowWaitPolicy, JsonValue } from '../../contracts';
import type { Decision, DurableTaskProgram, TaskInputEvent } from '@nestos/durable-kernel';
import { dependencyWait, extractNodeOutput } from '@nestos/llm-tasks';

export interface JoinInput {
    policy: FlowWaitPolicy;
    dependencies: Array<{ taskId: string; nodeId: string; input: string; output?: string }>;
}
interface JoinState extends JoinInput {
    received: Record<string, { status: string; value: JsonValue; error: string | null }>;
    order: string[];
    successes?: number;
    waitingAll?: boolean;
}
type Step = Decision<JoinState, DagNodeOutcome>;

export class FlowJoinProgram implements DurableTaskProgram<JoinState, JoinInput, DagNodeOutcome> {
    readonly manifest = { kind: 'flow.join', version: '1' };
    init(input: JoinInput): Step {
        validateWaitPolicy(input.policy, input.dependencies.length);
        if (new Set(input.dependencies.map(item => item.taskId)).size !== input.dependencies.length) throw new Error('Join dependencies must be unique');
        if (new Set(input.dependencies.map(item => item.input)).size !== input.dependencies.length) throw new Error('Join requires distinct result keys');
        return wait({ ...input, received: {}, order: [], successes: 0 });
    }

    reduceExits(current: Readonly<JoinState>, exits: readonly Extract<TaskInputEvent, {type: 'task-exited'}>[]): Step | undefined {
        // Early-exit policies must observe the exact receipt that crossed their threshold.
        if (current.policy.mode === 'all') return collect(current, exits);
    }

    reduce(current: Readonly<JoinState>, event: TaskInputEvent): Step {
        if (event.type !== 'task-exited') return wait({...current});
        return collect(current, [event]);
    }
}

function collect(current: Readonly<JoinState>, exits: readonly Extract<TaskInputEvent, {type: 'task-exited'}>[]): Step {
    const dependencies = new Map(current.dependencies.map(entry => [entry.taskId, entry]));
    const received = Object.assign(Object.create(null), current.received) as JoinState['received'];
    const order = current.order.slice();
    let successes = current.successes ?? order.filter(id => received[id].status === 'succeeded').length;
    for (const {taskId, exit} of exits) {
        const dependency = dependencies.get(taskId);
        if (!dependency || Object.hasOwn(received, taskId)) continue;
        if (exit.status === 'succeeded') successes++;
        const value = current.policy.result === 'discard' || exit.status !== 'succeeded' ? null
            : extractNodeOutput(exit.output, dependency.output ?? 'result');
        received[taskId] = {status: exit.status, value, error: exit.error?.message ?? null};
        order.push(taskId);
    }
    return evaluateJoin({...current, order, received, successes}, successes);
}

function evaluateJoin(state: JoinState, successes: number): Step {
    const mode = state.policy.mode;
    const required = mode === 'all' ? state.dependencies.length : mode === 'quorum' ? state.policy.quorum! : 1;
    const count = mode === 'first-success' || mode === 'quorum' ? successes : state.order.length;
    if (count >= required) return complete(state);
    const remaining = state.dependencies.length - state.order.length;
    if (count + remaining < required) {
        return { state, next: { type: 'fail', error: { code: 'JOIN_UNSATISFIED', message: `Join ${mode} cannot be satisfied` } } };
    }
    // The Kernel has already enqueued every receipt from a satisfied all-wait.
    if (state.waitingAll) return {state, next: {type: 'continue'}};
    return wait(state);
}

export function validateWaitPolicy(policy: FlowWaitPolicy, count?: number): void {
    if (!['all', 'any', 'first-success', 'quorum'].includes(policy.mode)) throw new Error('Invalid join mode');
    if (policy.remaining && !['continue', 'cancel'].includes(policy.remaining)) throw new Error('Invalid remaining-task policy');
    if (policy.failure && !['fail', 'partial'].includes(policy.failure)) throw new Error('Invalid join failure policy');
    if (policy.result && !['collect', 'discard'].includes(policy.result)) throw new Error('Invalid join result policy');
    if (count === 0 || (policy.mode === 'quorum' && (!Number.isSafeInteger(policy.quorum) || policy.quorum! < 1 || count !== undefined && policy.quorum! > count))) throw new Error('Invalid join quorum/dependencies');
}

function wait(state: JoinState): Step {
    if (state.policy.mode === 'all') return {state: {...state, waitingAll: true}, next: dependencyWait(state.dependencies, state.order)};
    return { state, next: { type: 'wait', on: { type: 'any', waits: state.dependencies
        .filter(item => !Object.hasOwn(state.received, item.taskId)).map(item => ({ type: 'task', id: item.taskId })) } } };
}

function complete(state: JoinState): Step {
    const failed = state.order.filter(id => state.received[id].status !== 'succeeded');
    if (failed.length && state.policy.failure !== 'partial' && ['all', 'any'].includes(state.policy.mode)) return { state, next: {
        type: 'fail', error: { code: 'JOIN_FAILED', message: state.received[failed[0]].error ?? 'Join dependency failed' } } };
    const selected = state.dependencies.filter(item => Object.hasOwn(state.received, item.taskId));
    const results = state.policy.result === 'discard' ? {} : Object.fromEntries(selected.filter(item => state.received[item.taskId].status === 'succeeded')
        .map(item => [item.input, state.received[item.taskId].value]));
    const failures = Object.fromEntries(selected.filter(item => state.received[item.taskId].status !== 'succeeded').map(item => [item.input, state.received[item.taskId].error ?? state.received[item.taskId].status]));
    const tasks = state.dependencies.filter(item => !Object.hasOwn(state.received, item.taskId)).map(({ taskId, nodeId }) => ({ taskId, nodeId }));
    return { state, next: { type: 'complete', output: {
        outputs: { result: { outputName: 'result', content: { results, failures }, type: 'json' } },
        ...(state.policy.remaining === 'cancel' && tasks.length ? { effects: [{ type: 'cancel-tasks', tasks, reason: `Join ${state.policy.mode} satisfied` }] } : {}),
    } } };
}
