import type { JsonValue, SessionHandle } from '@nestos/durable-kernel';
import type { SchedulerCheckpoint } from './scheduler-checkpoint';
import { decodeSchedulerCheckpoint } from './checkpoint-decoder';
import { isRecord } from './graph-decoder';

const frozenFields = new Set(['controlTreeVersion', 'invocationIdentityVersion', 'spec', 'nodes', 'edges', 'appliedPatches', 'nodeDefaults', 'nodeConnections',
    'catalog', 'parameters', 'sessionContext']);
const checkpointKey = (rootTaskId: string) => `flow.run.${rootTaskId}.scheduler`;
type Reader = Pick<SessionHandle, 'getShared'>;

type Writer = Pick<SessionHandle, 'setShared'>;
type Save = { session: Writer; prefix: string; key: string; frozen: string; state: string };

/** Keep every immutable graph revision reachable from its historical checkpoint. */
export class SchedulerCheckpointWriter {
    private sequence = 0;
    private tail = Promise.resolve();
    private queuedGraph?: string;
    private previous?: { session: Writer; json: string; prefix: string; key: string };

    /** Capture the graph and mutable receipts in the same turn, before any storage await. */
    async save(session: Writer, rootTaskId: string, epoch: number, checkpoint: SchedulerCheckpoint): Promise<void> {
        if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error('Invalid Flow checkpoint writer epoch');
        const graph: Record<string, unknown> = {}, state: Record<string, unknown> = {};
        for (const [name, value] of Object.entries(checkpoint)) {
            (frozenFields.has(name) ? graph : state)[name] = value;
        }
        // Reuse the serialized graph while concurrent saves are waiting for the writer.
        const key = checkpointKey(rootTaskId), frozen = JSON.stringify(graph);
        if (this.queuedGraph !== frozen) this.queuedGraph = frozen;
        const request = { session, key, prefix: `${key}.frozen.${epoch}.`,
            frozen: this.queuedGraph, state: JSON.stringify(state) };
        const pending = this.tail.then(() => this.publish(request));
        this.tail = pending.catch(() => {});
        return pending;
    }

    /** Fenced publication must preserve save order and must never reuse a different Run's graph. */
    private async publish({session, prefix, key, frozen, state}: Save): Promise<void> {
        if (this.previous?.session !== session || this.previous.prefix !== prefix || this.previous.json !== frozen) {
            const reference = prefix + ++this.sequence;
            await session.setShared(reference, { version: 1, value: JSON.parse(frozen) }, { expectedVersion: null });
            this.previous = { session, json: frozen, prefix, key: reference };
        }
        const value: JsonValue = { version: 2, frozenKey: this.previous.key, state: JSON.parse(state) };
        await session.setShared(key, value);
    }
}

/** Resolve both legacy full checkpoints and compact checkpoints without consulting current definitions. */
export async function readFlowSchedulerCheckpoint(session: Reader, rootTaskId: string,
    fallback?: unknown): Promise<SchedulerCheckpoint | undefined> {
    const key = checkpointKey(rootTaskId);
    const saved = await session.getShared(key);
    const value = saved ? saved.value : fallback;
    if (!isRecord(value) || value.version !== 2) return decodeSchedulerCheckpoint(value);
    const reference = frozenReference(value, key);
    const component = await session.getShared(reference);
    if (!component) throw new Error(`Flow scheduler checkpoint frozen component is missing: ${rootTaskId}`);
    if (component.version !== 1 || !isRecord(component.value) || component.value.version !== 1
        || !isRecord(component.value.value) || Object.keys(component.value.value).some(name => !frozenFields.has(name))) {
        throw new TypeError('Invalid Flow scheduler checkpoint: frozen component');
    }
    return decodeSchedulerCheckpoint({ ...value.state as object, ...component.value.value });
}

function frozenReference(value: Record<string, unknown>, key: string): string {
    const prefix = `${key}.frozen.`;
    if (typeof value.frozenKey !== 'string' || !value.frozenKey.startsWith(prefix)
        || !/^[1-9]\d*\.[1-9]\d*$/.test(value.frozenKey.slice(prefix.length))
        || !isRecord(value.state) || value.state.version !== 1
        || Object.keys(value.state).some(name => frozenFields.has(name))) {
        throw new TypeError('Invalid Flow scheduler checkpoint: frozen reference');
    }
    return value.frozenKey;
}
