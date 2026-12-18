import type { InstructionOutcome } from './instruction-round-recovery';
import { KernelError, KernelErrorCode } from '@nestos/durable-kernel';
import {attachmentMetadata} from '../contracts/chat';
import {identifyRuntimeAttachments} from './attachment-integrity';
import type { InstructionQueueEdit, SessionInstruction, SessionInstructionInput, SessionInstructionQueue } from '../contracts/instruction-queue';
import type { SessionStatus } from '../core/types';
import type { BoundQueueReader, InstructionQueueStore, StoredInstructionQueue } from '../persistence/instruction-queue-store';
import { instructionQueueProjection } from '../persistence/instruction-queue-store';
import type { SessionHost } from '../utils/host-ports';
import { acceptedInstruction, assertInstructionSize, assertPreparedInstruction, editInstructionQueue, prepareInstruction, instructionDigest, queueError } from './instruction-queue-rules';
import { ulid } from '../persistence/ulid';

export interface InstructionQueuePorts {
    store: Pick<InstructionQueueStore, 'read' | 'write'>;
    host: SessionHost;
    assertWritable(sessionId: string): Promise<void>;
    branch(sessionId: string): Promise<string>;
    ready(sessionId: string): Promise<boolean>;
    submit(sessionId: string, item: SessionInstruction): Promise<string>;
    recover(sessionId: string, item: SessionInstruction): Promise<InstructionOutcome>;
    inspect?(sessionId: string, item: SessionInstruction, stop: boolean): Promise<SessionInstruction['observation']>;
    mark?(sessionId: string): Promise<void>;
    unmark?(sessionId: string): Promise<void>;
    prepare?(sessionId: string, item: SessionInstruction, immediate: boolean): Promise<SessionInstruction>;
    revise?(sessionId: string, item: SessionInstruction): Promise<SessionInstruction>;
    capture?(sessionId: string, item: SessionInstruction, source: SessionInstructionInput): Promise<SessionInstruction>;
    intercept?(sessionId: string, item: SessionInstruction): Promise<boolean>;
    previouslyAccepted?(sessionId: string, item: SessionInstruction, digest: string): Promise<boolean>;
    changed(queue: SessionInstructionQueue): void;
    idle?(sessionId: string): void;
}

/** Backend-owned queue. CAS arbitrates competing clients; local tails serialize dispatch and edits. */
export class SessionInstructionQueues {
    private readonly tails = new Map<string, Promise<unknown>>();
    private readonly active = new Map<string, string>();
    private readonly observed = new Map<string, number>();
    private readonly scheduled = new Set<string>();
    private readonly tracked = new Set<string>();
    private closed = false;
    private readonly inspections = new Map<string, Promise<void>>();
    private readonly inspectAgain = new Set<string>();
    constructor(private readonly ports: InstructionQueuePorts) {}

    get(sessionId: string): Promise<StoredInstructionQueue> { return this.ports.store.read(sessionId); }
    async view(sessionId: string): Promise<SessionInstructionQueue> {
        const queue = instructionQueueProjection(await this.get(sessionId));
        const item = queue.items[0];
        if (item && ['dispatching', 'uncertain'].includes(item.state) && this.ports.inspect)
            item.observation = await this.ports.inspect(sessionId, item, false);
        return queue;
    }
    observe(sessionId: string): Promise<void> {
        if (this.closed || !this.tracked.has(sessionId)) return Promise.resolve();
        const current = this.inspections.get(sessionId);
        if (current) {this.inspectAgain.add(sessionId); return current;}
        const pending = (async () => {
            do {
                this.inspectAgain.delete(sessionId);
                try {if (!this.closed) this.ports.changed(await this.view(sessionId));}
                catch (error) {this.log('inspect', sessionId, ulid(), error, 0);}
            } while (!this.closed && this.inspectAgain.has(sessionId));
        })().finally(() => this.inspections.delete(sessionId));
        this.inspections.set(sessionId, pending);
        return pending;
    }
    hasWork(owns: (sessionId: string) => boolean): boolean { return [...this.tails.keys()].some(owns); }

    enqueue(sessionId: string, input: SessionInstructionInput): Promise<string> {
        const snapshot = structuredClone({ ...input, files: input.files.map(file => ({
            ...attachmentMetadata(file), fileRef: file.fileRef,
        })) });
        return this.serialize(sessionId, async () => this.accept(sessionId, {...snapshot,
            files: await identifyRuntimeAttachments(snapshot.files)}), 'enqueue', input.sendIntent?.submission?.id);
    }

    private async accept(sessionId: string, snapshot: SessionInstructionInput): Promise<string> {
        if (this.closed) throw queueError('QUEUE_CLOSED', 'Session execution runtime is closed');
        await this.ports.assertWritable(sessionId);
        const item = prepareInstruction(snapshot, sessionId, await this.ports.branch(sessionId));
        const queue = await this.get(sessionId);
        const digest = await instructionDigest(item);
        if (this.alreadyAdmitted(queue, item.id, digest)) return item.id;
        if (await this.ports.previouslyAccepted?.(sessionId, item, digest)) return item.id;
        if (snapshot.expectedBranch !== undefined && snapshot.expectedBranch !== item.branch)
            throw queueError('QUEUE_BRANCH_CHANGED', 'Branch changed before instruction admission');
        if (await this.ports.intercept?.(sessionId, item)) {
            await this.admit(queue, 'host-consumed', item.id, digest);
            return item.id;
        }
        await this.enqueuePrepared(queue, item, snapshot, digest);
        return item.id;
    }

    private alreadyAdmitted(queue: StoredInstructionQueue, id: string, digest: string): boolean {
        if (queue.cancelledIds?.includes(id))
            throw Object.assign(queueError('SUBMISSION_CANCELLED', 'Submission was cancelled before execution'), {executionOutcome: 'not-started'});
        return acceptedInstruction(queue, id, digest);
    }

    private async enqueuePrepared(queue: StoredInstructionQueue, item: SessionInstruction, snapshot: SessionInstructionInput, digest: string): Promise<void> {
        if (queue.items.length >= 100) throw queueError('QUEUE_LIMIT', 'Instruction queue is full (100 instructions)');
        const { sessionId } = queue;
        const immediate = !queue.paused && !queue.items.length && await this.ports.ready(sessionId);
        item = await this.ports.prepare?.(sessionId, item, immediate) ?? item;
        await this.ports.mark?.(sessionId);
        item = await this.ports.capture?.(sessionId, item, snapshot) ?? item;
        assertPreparedInstruction(item);
        item = { ...item, submissionDigest: digest }; assertInstructionSize(item);
        const resume = queue.paused && queue.reason === 'failed' && item.sendIntent?.submission?.source.kind === 'conversation'
            && (item.origin ?? 'user') === 'user'
            && queue.items.every(entry => entry.state === 'pending' && entry.branch === item.branch);
        if (resume) { queue.paused = false; queue.reason = undefined; }
        queue.items.push(item);
        const saved = await this.admit(queue, resume ? 'enqueue-resume' : 'enqueue', item.id, digest);
        if (saved) await this.dispatchAdmitted(saved, item.id);
    }

    private async dispatchAdmitted(queue: StoredInstructionQueue, id: string): Promise<void> {
        const started = Date.now();
        this.tracked.add(queue.sessionId);
        try { await this.dispatch(queue.sessionId, queue); }
        catch (error) {
            if (!(error instanceof KernelError && error.code === KernelErrorCode.CONFLICT)) throw error;
            // Another writer changed the queue after our successful admission. Never submit from the stale claim.
            this.log('dispatch', queue.sessionId, id, error, Date.now() - started);
            const current = await this.get(queue.sessionId);
            this.report(current);
            if (!current.items.length) this.tracked.delete(queue.sessionId);
            if (!current.paused && current.items[0]?.state === 'pending') this.wake(queue.sessionId);
        }
    }

    private async admit(queue: StoredInstructionQueue, stage: string, id: string, digest: string): Promise<StoredInstructionQueue | undefined> {
        queue.accepted = [...(queue.accepted ?? []), { id, digest }].slice(-256);
        if (new TextEncoder().encode(JSON.stringify(queue)).byteLength > 4 * 1024 * 1024) throw queueError('QUEUE_LIMIT', 'Instruction queue exceeds 4 MiB');
        try { return await this.save(queue, stage, id); }
        catch (error) {
            if (!(error instanceof KernelError && error.code === KernelErrorCode.CONFLICT)) throw error;
            const current = await this.get(queue.sessionId);
            if (!this.alreadyAdmitted(current, id, digest)) throw error;
            return undefined;
        }
    }

    edit(sessionId: string, edit: InstructionQueueEdit): Promise<SessionInstructionQueue> {
        edit = structuredClone(edit);
        return this.serialize(sessionId, async () => {
            await this.ports.assertWritable(sessionId);
            const previous = await this.get(sessionId);
            if (edit.action === 'check' || edit.action === 'stop') return this.control(previous, edit);
            const next = editInstructionQueue(previous, edit);
            await this.reviseEdit(sessionId, previous, next);
            return this.save(next, edit.action);
        }, `edit.${edit.action}`).then(queue => { this.wake(sessionId); return instructionQueueProjection(queue); });
    }

    private async control(queue: StoredInstructionQueue, edit: InstructionQueueEdit & {action: 'check' | 'stop'; id: string}): Promise<StoredInstructionQueue> {
        if (queue.revision !== edit.expectedRevision) throw queueError('QUEUE_CONFLICT', 'Queue changed; refresh before continuing');
        const item = queue.items[0];
        if (!item || item.id !== edit.id || !['dispatching', 'uncertain'].includes(item.state) || !this.ports.inspect)
            throw queueError('QUEUE_EXECUTION_UNSETTLED', 'The original execution is unavailable for this action');
        item.observation = await this.ports.inspect(queue.sessionId, item, edit.action === 'stop');
        const outcome = await this.ports.recover(queue.sessionId, item);
        if (outcome !== 'running' && outcome !== 'uncertain') {
            this.active.delete(queue.sessionId);
            this.finishHead(queue, outcome, edit.action === 'stop' || item.observation?.stopping === true);
        }
        return this.save(queue, edit.action, item.id);
    }

    private async reviseEdit(sessionId: string, previous: SessionInstructionQueue, next: SessionInstructionQueue): Promise<void> {
        for (let index = 0; index < next.items.length; index++) {
            const item = next.items[index], old = previous.items.find(entry => entry.id === item.id);
            const sourceChanged = item.source && JSON.stringify(item.source) !== JSON.stringify(old?.source);
            if (!sourceChanged && item.text === old?.text) continue;
            if (sourceChanged) {
                if (!this.ports.revise) throw queueError('QUEUE_INPUT_EDIT_UNAVAILABLE', 'Input revision requires the owning execution host');
                next.items[index] = await this.ports.revise(sessionId, item);
            }
            next.items[index] = await this.ports.capture?.(sessionId, next.items[index], next.items[index]) ?? next.items[index];
            assertPreparedInstruction(next.items[index]); assertInstructionSize(next.items[index]);
        }
        if (new TextEncoder().encode(JSON.stringify(next)).byteLength > 4 * 1024 * 1024)
            throw queueError('QUEUE_LIMIT', 'Instruction queue exceeds 4 MiB');
    }

    pause(sessionId: string): Promise<void> {
        return this.serialize(sessionId, async () => {
            await this.ports.assertWritable(sessionId);
            const queue = await this.get(sessionId);
            if (!queue.items.length || queue.paused) return;
            queue.paused = true;
            await this.save(queue, 'pause');
        }, 'pause');
    }

    async restore(sessionId: string, bound?: BoundQueueReader): Promise<SessionInstructionQueue> {
        const queue = await this.ports.store.read(sessionId, bound);
        if (queue.revision > 0) this.report(queue);
        if (queue.items.length) { this.tracked.add(sessionId); this.wake(sessionId); }
        return instructionQueueProjection(queue);
    }

    wake(sessionId: string): void {
        if (this.closed || !this.tracked.has(sessionId) || this.active.has(sessionId) || this.scheduled.has(sessionId)) return;
        this.scheduled.add(sessionId);
        void this.serialize(sessionId, () => {
            // A signal during the read schedules one trailing check.
            this.scheduled.delete(sessionId);
            return this.dispatch(sessionId);
        }, 'dispatch').catch(() => {});
    }

    settled(sessionId: string, status: SessionStatus, instructionId?: string): void {
        if (this.closed || !this.tracked.has(sessionId)) return;
        void this.serialize(sessionId, async () => {
            const id = instructionId, owned = id !== undefined && this.active.get(sessionId) === id;
            if (owned) this.active.delete(sessionId);
            await this.ports.assertWritable(sessionId);
            const queue = await this.get(sessionId).catch(error => {
                // Reconcile the durable claim once through normal dispatch, never replay the submission.
                if (owned) this.wake(sessionId);
                throw error;
            });
            if (id && !await this.completeInstruction(queue, id, status)) return;
            if (!id) {
                if (status !== 'aborted' || !queue.items.length) return;
                queue.paused = true; queue.reason = 'aborted';
            }
            await this.save(queue, 'settle', id);
        }, 'settle', instructionId).then(() => this.wake(sessionId)).catch(() => {});
    }

    dispose(): void { this.closed = true; this.tracked.clear(); }
    async whenIdle(): Promise<void> {
        while (this.tails.size || this.inspections.size) await Promise.allSettled([...this.tails.values(), ...this.inspections.values()]);
    }

    private async dispatch(sessionId: string, admitted?: StoredInstructionQueue): Promise<void> {
        if (this.closed || this.active.has(sessionId)) return;
        await this.ports.assertWritable(sessionId);
        const queue = admitted ?? await this.get(sessionId);
        this.report(queue);
        if (!queue.items.length) { this.tracked.delete(sessionId); return; }
        const item = queue.items[0];
        if (item.state === 'uncertain' && queue.reason === 'recovery') return this.reconcile(queue,item);
        if (queue.paused) return;
        if (item.state === 'dispatching') return this.reconcile(queue, item);
        if (item.state === 'pending' && await this.ports.ready(sessionId)) await this.claim(queue, item);
    }

    private async claim(queue: StoredInstructionQueue, item: SessionInstruction): Promise<void> {
        const started = Date.now(), { sessionId } = queue;
        if (await this.ports.branch(sessionId) !== item.branch) {
            queue.paused = true; queue.reason = 'branch-changed';
            await this.save(queue, 'branch-check', item.id); return;
        }
        item.state = 'dispatching'; item.dispatchedAt = Date.now();
        item.invocation ??= {invocationId: ulid()};
        queue = await this.save(queue, 'claim', item.id);
        this.active.set(sessionId, item.id);
        try { await this.ports.submit(sessionId, item); }
        catch (error) { await this.reject(queue, item, error, started); }
    }

    private async completeInstruction(queue: SessionInstructionQueue, id: string, status: SessionStatus): Promise<boolean> {
        const item = queue.items[0];
        if (item?.id !== id || !['dispatching', 'uncertain'].includes(item.state)) return false;
        const outcome = status === 'completed' ? 'completed' : await this.ports.recover(queue.sessionId, item);
        this.finishHead(queue, outcome, status === 'aborted');
        return true;
    }

    private finishHead(queue: SessionInstructionQueue, outcome: InstructionOutcome, stopped = false): void {
        if (outcome === 'running' || outcome === 'uncertain') {
            queue.items[0].state = 'uncertain';
            queue.items[0].error = 'Execution ended without a confirmed history record; inspect the previous request before removing this instruction';
            if (stopped) { queue.paused = true; queue.reason = 'aborted'; }
            else if (!queue.paused) { queue.paused = true; queue.reason = 'recovery'; }
            return;
        }
        queue.items.shift();
        if (!queue.items.length) { queue.paused = false; queue.reason = undefined; }
        else if (stopped || outcome === 'cancelled') { queue.paused = true; queue.reason = 'aborted'; }
        else if (queue.reason === 'recovery') { queue.paused = false; queue.reason = undefined; }
    }

    private async reconcile(queue: SessionInstructionQueue, item: SessionInstruction): Promise<void> {
        const outcome = await this.ports.recover(queue.sessionId, item);
        if (outcome === 'running') return;
        if (outcome === 'uncertain' && item.state === 'uncertain' && queue.reason === 'recovery') return;
        this.finishHead(queue, outcome);
        await this.save(queue, 'recover', item.id);
        if (!queue.paused) this.wake(queue.sessionId);
    }

    private async reject(queue: SessionInstructionQueue, item: SessionInstruction, error: unknown, started: number): Promise<void> {
        this.active.delete(queue.sessionId);
        const current = queue.items.find(entry => entry.id === item.id)!;
        if ((error as {code?: string})?.code === 'SESSION_BUSY') {
            current.state = 'pending'; delete current.dispatchedAt;
            await this.save(queue, 'defer', item.id); return;
        }
        current.state = 'failed'; current.error = error instanceof Error ? error.message : 'Instruction admission failed';
        queue.paused = true;
        await this.save(queue, 'admission', item.id);
        this.log('admission', queue.sessionId, item.id, error, Date.now() - started);
    }

    private async save(queue: StoredInstructionQueue, stage: string, operationId?: string): Promise<StoredInstructionQueue> {
        const started = Date.now();
        const saved = await this.ports.store.write(queue);
        this.report(saved);
        if (!saved.items.length) {
            try { await this.ports.unmark?.(saved.sessionId); }
            catch (error) { this.log('recovery-index', saved.sessionId, operationId ?? ulid(), error, Date.now() - started); }
        }
        try { this.ports.host.logger.info('Session instruction queue', { operation: 'session.instructions', stage,
            outcome: 'success', sessionId: queue.sessionId, operationId: operationId ?? ulid(), revision: saved.revision,
            count: saved.items.length, durationMs: Date.now() - started }); }
        catch { /* Diagnostics cannot undo the durable write. */ }
        return saved;
    }

    private log(stage: string, sessionId: string, operationId: string, error: unknown, durationMs: number): void {
        try { this.ports.host.logger.warn('Session instruction queue', { operation: 'session.instructions', stage, outcome: 'failure',
            sessionId, operationId, code: (error as { code?: string })?.code ?? 'QUEUE_EXECUTION', durationMs }); }
        catch { /* Preserve the original failure. */ }
    }

    private report(queue: SessionInstructionQueue): void {
        if ((this.observed.get(queue.sessionId) ?? -1) >= queue.revision) return;
        this.observed.set(queue.sessionId, queue.revision);
        try { this.ports.changed(instructionQueueProjection(queue)); }
        catch (error) { this.log('notify', queue.sessionId, ulid(), error, 0); }
    }

    private serialize<T>(sessionId: string, work: () => Promise<T>, stage: string, operationId = ulid()): Promise<T> {
        const next = (this.tails.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(async () => {
            const started = Date.now();
            try { return await work(); }
            catch (error) { this.log(stage, sessionId, operationId, error, Date.now() - started); throw error; }
        });
        this.tails.set(sessionId, next);
        void next.finally(() => {
            if (this.tails.get(sessionId) !== next) return;
            this.tails.delete(sessionId); this.ports.idle?.(sessionId);
        }).catch(() => {});
        return next;
    }
}
