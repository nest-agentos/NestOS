import {createModuleLogger, randomUUID} from '@nestos/common';
import {FSError, type IFileSystem} from '@nestos/vfs-core';
import type {DreamHarnessDefaults, DreamHarnessDefaultsView, DreamHarnessModel, DreamHarnessProfileChoice, DreamHarnessSelection, DreamHarnessStage, DreamStageHarnesses, SaveDreamHarnessDefaults} from '@nestos/app-contracts/settings';
import {safeCode} from '@nestos/kanban/integration';
import type {kanbanHarnessSettings} from '../presets/kanban-harness-settings';

const path = '/var/lib/dream/harness-defaults.seq', entry = 'defaults';
const log = createModuleLogger('dream-harness-defaults');
export const dreamHarnessStages: readonly DreamHarnessStage[] = ['observe', 'consolidate'];

type RecordValue = DreamHarnessDefaults & {operationId?: string};
const validId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,128}$/.test(id);

export function validateDreamHarnessSelection(value: unknown): DreamHarnessSelection {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('DREAM_HARNESS_INVALID');
    const item = value as Record<string, unknown>;
    if (typeof item.profileId !== 'string' || !item.profileId.trim() || item.profileId.length > 128)
        throw new Error('DREAM_HARNESS_INVALID');
    if (item.modelId !== undefined && (typeof item.modelId !== 'string' || !item.modelId.trim() || item.modelId.length > 256))
        throw new Error('DREAM_HARNESS_INVALID');
    if (item.reasoningEffort !== undefined && (typeof item.reasoningEffort !== 'string' || !item.reasoningEffort.trim() || item.reasoningEffort.length > 128))
        throw new Error('DREAM_HARNESS_INVALID');
    if (item.reasoningEffort && !item.modelId) throw new Error('DREAM_HARNESS_INVALID');
    return {
        profileId: item.profileId.trim(),
        ...(item.modelId ? {modelId: item.modelId.trim()} : {}),
        ...(item.reasoningEffort ? {reasoningEffort: item.reasoningEffort.trim()} : {}),
    };
}

export function validateDreamStageHarnesses(value: unknown): DreamStageHarnesses | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error('DREAM_HARNESS_INVALID');
    const raw = value as Record<string, unknown>;
    // Backward compatibility: single-stage legacy shape {profileId, modelId?, reasoningEffort?}
    if ('profileId' in raw) {
        const single = validateDreamHarnessSelection(raw);
        return {observe: {...single}, consolidate: {...single}};
    }
    for (const key of Object.keys(raw)) {
        if (key !== 'observe' && key !== 'consolidate') throw new Error('DREAM_HARNESS_INVALID');
    }
    const observe = raw.observe !== undefined && raw.observe !== null ? validateDreamHarnessSelection(raw.observe) : undefined;
    const consolidate = raw.consolidate !== undefined && raw.consolidate !== null ? validateDreamHarnessSelection(raw.consolidate) : undefined;
    if (!observe && !consolidate) return undefined;
    return {...(observe ? {observe} : {}), ...(consolidate ? {consolidate} : {})};
}

function decode(raw?: string | null): RecordValue {
    if (!raw) return {revision: 0};
    const parsed = JSON.parse(raw) as RecordValue;
    const harness = parsed.harness ? validateDreamStageHarnesses(parsed.harness) : undefined;
    return {revision: parsed.revision, ...(harness ? {harness} : {}), ...(parsed.operationId ? {operationId: parsed.operationId} : {})};
}
const toDefaults = ({revision, harness}: RecordValue): DreamHarnessDefaults => ({revision, ...(harness ? {harness} : {})});

export function dreamHarnessDefaults(fs: IFileSystem, policy?: Pick<ReturnType<typeof kanbanHarnessSettings>, 'catalog' | 'modelsForDefaults'>) {
    const seq = fs.meta.seq!;
    const read = async (): Promise<RecordValue> => decode(await fs.driver.exists(path) ? await seq.getEntry(path, entry) : null);

    async function readProfiles(current: RecordValue): Promise<DreamHarnessProfileChoice[]> {
        if (!policy) return [];
        const settings: Record<string, string> = {};
        if (current.harness?.observe?.profileId) settings['harness-decision'] = current.harness.observe.profileId;
        if (current.harness?.consolidate?.profileId) settings['harness-execution'] = current.harness.consolidate.profileId;
        const catalog = await policy.catalog({settings});
        const choices = new Map<string, string>();
        for (const field of catalog.fields) {
            for (const choice of field.choices) if (!choices.has(choice.value)) choices.set(choice.value, choice.label);
        }
        return [...choices.entries()].map(([value, label]) => ({value, label}));
    }

    async function readDreamHarnessDefaults(): Promise<DreamHarnessDefaultsView> {
        const operationId = randomUUID(), started = Date.now();
        let stage = 'read';
        try {
            const current = await read();
            stage = 'catalog';
            const profiles = await readProfiles(current);
            log.debug('dream.harness.defaults', {operationId, stage, result: 'success', count: profiles.length, durationMs: Date.now() - started});
            return {...toDefaults(current), profiles};
        } catch (error) {
            log.warn('dream.harness.defaults', {operationId, stage, result: 'failure', code: safeCode(error, 'DREAM_HARNESS_READ_FAILED'), durationMs: Date.now() - started});
            throw error;
        }
    }

    async function readDreamHarnessModels(profileId: string): Promise<DreamHarnessModel[]> {
        if (typeof profileId !== 'string' || !profileId.trim() || profileId.length > 128) throw new Error('DREAM_HARNESS_INVALID');
        if (!policy) return [];
        return policy.modelsForDefaults(profileId);
    }

    async function saveDreamHarnessDefaults(input: SaveDreamHarnessDefaults): Promise<DreamHarnessDefaults> {
        const started = Date.now(), operationId = validId(input?.operationId) ? input.operationId : randomUUID();
        let stage = 'validate';
        try {
            if (!input || !validId(input.operationId) || !Number.isSafeInteger(input.revision) || input.revision < 0)
                throw new Error('DREAM_HARNESS_INVALID');
            const harness = input.harness === null ? undefined : validateDreamStageHarnesses(input.harness);
            stage = 'read-current';
            const current = await read();
            if (isReplay(current, input.operationId, input.revision, harness)) return toDefaults(current);
            if (current.revision !== input.revision) throw new Error('CONFLICT');
            stage = 'persist';
            await ensureStore(fs);
            const result = await seq.transaction!(async tx => {
                const prior = decode(await tx.getEntry(path, entry));
                if (isReplay(prior, input.operationId, input.revision, harness)) return toDefaults(prior);
                if (prior.revision !== input.revision) throw new Error('CONFLICT');
                const next: RecordValue = {revision: input.revision + 1, ...(harness ? {harness} : {}), operationId};
                await tx.setEntry(path, entry, JSON.stringify(next));
                return toDefaults(next);
            });
            log.info('dream.harness.defaults', {operationId, stage, result: 'success', revision: result.revision, durationMs: Date.now() - started});
            return result;
        } catch (error) {
            log.warn('dream.harness.defaults', {operationId, stage, result: 'failure', code: safeCode(error, 'DREAM_HARNESS_SAVE_FAILED'), durationMs: Date.now() - started});
            throw error;
        }
    }

    return {
        read: async (stage: DreamHarnessStage) => (await read()).harness?.[stage],
        api: {readDreamHarnessDefaults, readDreamHarnessModels, saveDreamHarnessDefaults},
    };
}

function isReplay(current: RecordValue, operationId: string, expectedRevision: number, harness: DreamStageHarnesses | undefined): boolean {
    if (current.operationId !== operationId) return false;
    if (current.revision !== expectedRevision + 1 || JSON.stringify(current.harness ?? null) !== JSON.stringify(harness ?? null))
        throw new Error('IDEMPOTENCY_CONFLICT');
    return true;
}

async function ensureStore(fs: IFileSystem): Promise<void> {
    try {await fs.driver.createFile({parentPath: '/var/lib/dream', name: 'harness-defaults.seq', type: 'seqfile', recursive: true});}
    catch (error) {if (!(error instanceof FSError) || error.code !== 'EEXIST') throw error;}
}
