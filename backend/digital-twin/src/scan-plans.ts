import type {TwinCollectionExecutor} from '@nestos/app-contracts';
import {uniqueScanSources} from './scan-plan-sources';
import { migrateMailDefault } from './default-rules';
import type { TwinSourceIndex } from './source-index';
import {sha256HexSync} from '@nestos/llm-context';
import { randomUUID, createModuleLogger } from '@nestos/common';
import { selectedRules } from './selection';
import { TWIN_KINDS, type TwinSourceData, type TwinSettings } from './domain';
import { scanInput, type TwinScanPlan, type TwinScanPlanInput, type TwinScanRun } from './scan-domain';
import { TwinScanStore, retry, type ScanSchedule } from './scan-store';
import { write, type TwinDataRecord } from './records';
import { TwinSources } from './sources';
const log = createModuleLogger('twin-scanner');

export class TwinScanPlans {
    constructor(readonly store: TwinScanStore, private readonly sources: TwinSources, private readonly index?: TwinSourceIndex) {}
    async save(id: string | null, revision: string | null, input: TwinScanPlanInput): Promise<string> {
        const data = await this.input(input), current = id ? await this.store.records.get<TwinScanPlan>('scan-plan', id) : null;
        if ((id && !current) || (current?.revision ?? null) !== revision) throw new Error('TWIN_REVIEW_CONFLICT');
        const connectionFingerprint = data.mode === 'collect' ? '' : await this.sources.fingerprint(data.connectionId);
        const sources = await this.boundSources(data.rules ? [] : data.sourceIds, data.connectionId, connectionFingerprint);
        id ??= randomUUID();
        const schedule = await this.schedule(id);
        await this.store.commit([write('scan-plan', id, { ...data, connectionFingerprint,
            createdAt: current?.data.createdAt ?? this.store.now(), updatedAt: this.store.now() }, revision),
            write('checkpoint', scheduleId(id), { planRevision: '', nextAt: data.trigger === 'manual' ? 0 : this.store.now(), signature: '' }, schedule?.revision ?? null)],
        sources.map(source => ({ family: 'source', id: source.id, expectedRevision: source.revision })));
        return id;
    }
    async ensure(id: string, input: TwinScanPlanInput): Promise<{id: string; revision: string}> {
        if (!id || id.length > 256) throw new Error('TWIN_SCAN_PLAN_ID_INVALID');
        const data = await this.input(input), fingerprint = data.mode === 'collect' ? '' : await this.sources.fingerprint(data.connectionId);
        const sources = await this.boundSources(data.rules ? [] : data.sourceIds, data.connectionId, fingerprint);
        const expected = JSON.stringify({...data, connectionFingerprint: fingerprint});
        const verify = async () => {
            const current = await this.store.records.get<TwinScanPlan>('scan-plan', id);
            if (!current) return null;
            if (JSON.stringify({...scanInput(current.data), connectionFingerprint: current.data.connectionFingerprint}) !== expected)
                throw new Error('TWIN_SCAN_PLAN_ID_CONFLICT');
            return {id, revision: current.revision};
        };
        const current = await verify(); if (current) return current;
        try {
            await this.store.commit([write('scan-plan', id, {...data, connectionFingerprint: fingerprint, createdAt: this.store.now(), updatedAt: this.store.now()}, null),
                write('checkpoint', scheduleId(id), {planRevision: '', nextAt: data.trigger === 'manual' ? 0 : this.store.now(), signature: ''}, null)],
            sources.map(source => ({family: 'source', id: source.id, expectedRevision: source.revision})));
        } catch (error) {const recovered = await verify(); if (!recovered) throw error; return recovered;}
        const saved = await verify(); if (!saved) throw new Error('TWIN_SCAN_PLAN_MISSING'); return saved;
    }
    async initializeDefault(): Promise<void> {
        await migrateMailDefault(this.store);
        if (await this.store.records.get('checkpoint', 'scan-rules-initialized')) return;
        const settings = (await this.store.records.get<TwinSettings>('settings', 'pot'))!;
        if (!settings.data.connectionId) return;
        const writes = [write('checkpoint', 'scan-rules-initialized', { initialized: true }, null)];
        if (!(await this.store.records.list<TwinScanPlan>('scan-plan')).some(plan => plan.data.rules)) {
            const id = randomUUID(), connectionFingerprint = await this.sources.fingerprint(settings.data.connectionId).catch(() => '');
            if (!connectionFingerprint) return;
            const data: TwinScanPlan = { name: 'Mail', rules: { include: ['file:**/*.email', 'resource:file/%2Fhome%2Fadmin%2Femails%2F**'], exclude: [] }, sourceIds: [],
                connectionId: settings.data.connectionId, connectionFingerprint, kinds: [...TWIN_KINDS], mode: 'analyze',
                trigger: 'interval', intervalMinutes: 30, tokenLimit: settings.data.tokenLimit, enabled: true, autoConfirm: true,
                createdAt: this.store.now(), updatedAt: this.store.now() };
            writes.push(write('scan-plan', id, data, null), write('checkpoint', scheduleId(id), { planRevision: '', nextAt: this.store.now(), signature: '' }, null));
        }
        try { await this.store.commit(writes, [{ family: 'settings', id: settings.id, expectedRevision: settings.revision }]); }
        catch (error) { if (!await this.store.records.get('checkpoint', 'scan-rules-initialized')) throw error; }
    }
    async refreshBindings(active: () => boolean = () => true): Promise<Array<{ id: string; revision: string }>> {
        const settings = (await this.store.records.get<TwinSettings>('settings', 'pot'))!.data;
        if (!settings.connectionId) return [];
        const fingerprint = await this.sources.fingerprint(settings.connectionId).catch(() => '');
        if (!fingerprint) return [];
        const changed: Array<{ id: string; revision: string }> = [];
        for (const plan of await this.store.records.list<TwinScanPlan>('scan-plan')) {
            if (!active()) return changed;
            if (plan.data.mode === 'collect' || !plan.data.rules || (plan.data.connectionId === settings.connectionId && plan.data.connectionFingerprint === fingerprint)) continue;
            await this.save(plan.id, plan.revision, plan.data);
            changed.push({ id: plan.id, revision: (await this.store.records.get('scan-plan', plan.id))!.revision });
        }
        return changed;
    }
    private async input(input: TwinScanPlanInput): Promise<TwinScanPlanInput> {
        if (input.mode === 'collect') return scanInput({...input, connectionId: '', tokenLimit: 0, sourceIds: []});
        if (!input.rules) return scanInput(input);
        const settings = (await this.store.records.get<TwinSettings>('settings', 'pot'))!.data;
        if (!settings.connectionId) throw new Error('TWIN_CONNECTION_REQUIRED');
        return scanInput({ ...input, sourceIds: [], connectionId: settings.connectionId ?? '', tokenLimit: settings.tokenLimit });
    }
    async selected(plan: TwinScanPlan): Promise<TwinDataRecord<TwinSourceData>[]> {
        if (plan.mode === 'collect') return [];
        if (!plan.rules) return this.boundSources(plan.sourceIds, plan.connectionId, plan.connectionFingerprint);
        const all = (await this.store.records.list<TwinScanPlan>('scan-plan')).filter(item => item.data.enabled && item.data.mode !== 'collect' && item.data.rules).map(item => item.data.rules!);
        return uniqueScanSources((await this.store.records.list<TwinSourceData>('source')).filter(source => source.data.managed && source.data.enabled
            && source.data.status === 'available' && source.data.resource && selectedRules(source.data.resource, plan.rules!, all)
            && source.data.connectionFingerprint === plan.connectionFingerprint));
    }
    async boundSources(ids: string[], connectionId: string, fingerprint: string) {
        const sources = await Promise.all(ids.map(id => this.store.records.get<TwinSourceData>('source', id)));
        if (sources.some(source => !source?.data.enabled || source.data.connectionId !== connectionId
            || source.data.connectionFingerprint !== fingerprint)) throw new Error('TWIN_SCAN_SOURCE_DENIED');
        return sources as TwinDataRecord<TwinSourceData>[];
    }
    async schedule(id: string) {
        const schedule = await this.store.records.get<ScanSchedule>('checkpoint', scheduleId(id));
        if (schedule && (typeof schedule.data.planRevision !== 'string' || typeof schedule.data.signature !== 'string'
            || !Number.isSafeInteger(schedule.data.nextAt) || schedule.data.nextAt < 0)) throw new Error('TWIN_INVALID_SCAN_SCHEDULE');
        return schedule;
    }
    async enqueue(planId: string, trigger: TwinScanRun['trigger'] = 'manual', signature = '', preparedRevision?: string, eventId?: string, beforeQueue?: (runId: string) => Promise<void>): Promise<string> {
        if (eventId !== undefined && (typeof eventId !== 'string' || !eventId.trim() || eventId.length > 256)) throw new Error('TWIN_EVENT_INVALID');
        const eventKey = eventId === undefined ? undefined : 'scan-event:' + sha256HexSync(JSON.stringify([planId, eventId]));
        return retry(async () => {
            const plan = await this.store.records.get<TwinScanPlan>('scan-plan', planId);
            if (!plan?.data.enabled) throw new Error('TWIN_SCAN_PLAN_DISABLED');
            if (preparedRevision !== undefined && preparedRevision !== plan.revision) throw new Error('TWIN_SCAN_PLAN_STALE');
            if (preparedRevision === undefined) await this.refreshForEnqueue(planId, plan.data.mode);
            if (eventKey) {
                if (plan.data.trigger !== 'event') throw new Error('TWIN_EVENT_TRIGGER_REQUIRED');
                const receipt = await this.store.records.get<{runId: string}>('checkpoint', eventKey);
                if (receipt) {await beforeQueue?.(receipt.data.runId); return receipt.data.runId;}
            }
            if (plan.data.mode !== 'collect' && await this.sources.fingerprint(plan.data.connectionId) !== plan.data.connectionFingerprint) throw new Error('TWIN_CONNECTION_CHANGED');
            const sources = await this.selected(plan.data);
            const settings = (await this.store.records.get<TwinSettings>('settings', 'pot'))!.data;
            return this.insert(planId, plan.revision, { ...plan.data, tokenLimit: plan.data.rules ? settings.tokenLimit : plan.data.tokenLimit, sourceIds: sources.map(source => source.id) }, trigger, false, signature, Boolean(plan.data.rules && settings.budgetUnlimited), eventKey, beforeQueue);
        });
    }
    async enqueueStandalone(input: {operationId: string; name: string; collection: TwinCollectionExecutor}, validate: () => void): Promise<string> {
        if (typeof input.operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.operationId))
            throw new Error('TWIN_COLLECTION_OPERATION_INVALID');
        const id = 'manual-collection-' + input.operationId;
        const data = scanInput({name: input.name, collection: input.collection, mode: 'collect', trigger: 'manual',
            enabled: true, sourceIds: [], connectionId: '', kinds: ['fact'], tokenLimit: 0, intervalMinutes: 1});
        return retry(async () => {
            const existing = await this.store.records.get<TwinScanRun>('scan-run', id);
            if (existing) {
                if (existing.data.name !== data.name || JSON.stringify(existing.data.collection) !== JSON.stringify(data.collection))
                    throw new Error('TWIN_COLLECTION_OPERATION_CONFLICT');
                return id;
            }
            validate();
            return this.insert('', '', {...data, connectionFingerprint: ''}, 'manual', true, '', false, undefined, undefined, id);
        });
    }
    private async refreshForEnqueue(planId: string, mode: TwinScanPlan['mode']): Promise<void> {
        const started = Date.now(), operationId = randomUUID();
        const stage = 'source-index.sync';
        try {
            const skipped = mode === 'collect';
            if (!skipped) await this.index?.sync();
            log.info('twin.scan.enqueue', {operationId, planId, stage, result: 'success', skipped, durationMs: Date.now() - started});
        } catch (error) {
            const code = error instanceof Error && /^TWIN_[A-Z_]+$/.test(error.message) ? error.message : 'TWIN_SCAN_PREPARE_FAILED';
            log.warn('twin.scan.enqueue', {operationId, planId, stage, result: 'failure', code, durationMs: Date.now() - started});
            throw error;
        }
    }
    async enqueueSource(id: string): Promise<string> {
        const source = await this.store.records.get<TwinSourceData>('source', id);
        if (!source?.data.enabled) throw new Error('TWIN_SOURCE_DENIED');
        const settings = (await this.store.records.get<TwinSettings>('settings', 'pot'))!.data;
        return retry(() => this.insert('', '', { name: source.data.label || source.data.target, sourceIds: [id],
            connectionId: source.data.connectionId, connectionFingerprint: source.data.connectionFingerprint,
            kinds: [...TWIN_KINDS], mode: 'analyze', tokenLimit: 10000000 }, 'manual', true, '', settings.budgetUnlimited === true));
    }
    private async insert(planId: string, planRevision: string, data: Pick<TwinScanPlan, 'name' | 'sourceIds' | 'connectionId' | 'connectionFingerprint' | 'kinds' | 'mode' | 'tokenLimit' | 'rules' | 'autoConfirm' | 'focus' | 'runTokenLimit' | 'executor' | 'collection' | 'maxOutputTokens'>,
        trigger: TwinScanRun['trigger'], singleBatch: boolean, signature = '', budgetUnlimited = false, eventKey?: string, beforeQueue?: (runId: string) => Promise<void>, fixedId?: string): Promise<string> {
        const queue = await this.store.queue(), active = await this.store.active();
        const existing = fixedId ? undefined : active.find(run => (!eventKey || run.data.state === 'queued') && (planId ? run.data.planId === planId : !run.data.planId && run.data.sourceIds[0] === data.sourceIds[0]));
        if (existing) {
            await beforeQueue?.(existing.id);
            if (eventKey) await this.store.commit([write('checkpoint', eventKey, {runId: existing.id}, null)],
                [{family: 'scan-run', id: existing.id, expectedRevision: existing.revision}, {family: 'scan-plan', id: planId, expectedRevision: planRevision}]);
            return existing.id;
        }
        if (queue.runIds.length >= 100) throw new Error('TWIN_SCAN_QUEUE_LIMIT');
        const id = fixedId ?? randomUUID(), run: TwinScanRun = { ...(data.collection ? {collection: data.collection} : {}), ...(data.maxOutputTokens !== undefined ? {maxOutputTokens: data.maxOutputTokens} : {}), ...(data.executor ? {executor: data.executor} : {}), ...(data.runTokenLimit !== undefined ? {runTokenLimit: data.runTokenLimit} : {}), name: data.name, sourceIds: data.sourceIds, connectionId: data.connectionId,
            connectionFingerprint: data.connectionFingerprint, focus: data.focus ?? '', kinds: data.kinds, mode: data.mode, tokenLimit: data.tokenLimit,
            autoConfirm: data.autoConfirm, ...(data.rules ? { rules: data.rules } : {}), planId, planRevision, state: 'queued', trigger, singleBatch,
            budgetUnlimited, completedSourceIds: [], reservedTokens: 0, spentTokens: 0, createdAt: this.store.now(), startedAt: 0, finishedAt: 0, owner: '', fence: 0, error: '' };
        const writes = [write('scan-run', id, run, null), write('checkpoint', 'scan-queue', { runIds: [...queue.runIds, id] }, queue.record?.revision ?? null)];
        if (eventKey) writes.push(write('checkpoint', eventKey, {runId: id}, null));
        if (planId) {
            const plan = (await this.store.records.get<TwinScanPlan>('scan-plan', planId))!, schedule = await this.schedule(planId);
            writes.push(write('checkpoint', scheduleId(planId), { planRevision, nextAt: this.store.now() + plan.data.intervalMinutes * 60000, signature }, schedule?.revision ?? null));
        }
        await beforeQueue?.(id);
        await this.store.commit(writes, planId ? [{ family: 'scan-plan', id: planId, expectedRevision: planRevision }] : []);
        return id;
    }
}
export const scheduleId = (id: string) => `scan-schedule:${id}`;
