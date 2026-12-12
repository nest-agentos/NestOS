import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {DreamHarnessDefaults, DreamHarnessDefaultsView, DreamHarnessModel, DreamHarnessSelection, DreamHarnessStage, DreamStageHarnesses, SaveDreamHarnessDefaults} from '@nestos/app-contracts/settings';

export interface DreamHarnessDefaultsPort {
    readDreamHarnessDefaults(): Promise<DreamHarnessDefaultsView>;
    readDreamHarnessModels?(profileId: string): Promise<DreamHarnessModel[]>;
    saveDreamHarnessDefaults(request: SaveDreamHarnessDefaults): Promise<DreamHarnessDefaults>;
}

const STAGES: readonly DreamHarnessStage[] = ['observe', 'consolidate'];
const log = createModuleLogger('dream-model-defaults');

interface StageControls {
    stage: DreamHarnessStage;
    fieldset: HTMLFieldSetElement;
    profile: HTMLSelectElement;
    model: HTMLSelectElement;
    effort: HTMLSelectElement;
    modelField: HTMLLabelElement;
    effortField: HTMLLabelElement;
    models: DreamHarnessModel[];
    generation: number;
}

/** Mount global Dream Harness defaults (observe + consolidate: Harness / Model / Reasoning Effort) in Settings -> Models & Services -> Dream tab. */
export function mountDreamHarnessSettings(host: HTMLElement, port: DreamHarnessDefaultsPort): {destroy(): void} {
    const lifetime = new AbortController();
    const form = document.createElement('form');
    const status = document.createElement('p');
    const saveBtn = document.createElement('button');
    const refreshBtn = document.createElement('button');
    const modelCache = new Map<string, Promise<DreamHarnessModel[]>>();

    status.setAttribute('role', 'status');
    saveBtn.type = 'submit'; saveBtn.textContent = t('dream.harness.save');
    refreshBtn.type = 'button'; refreshBtn.textContent = t('kanban.refresh');

    const stages = STAGES.map(stage => createStageControls(stage));
    const actions = document.createElement('div');
    actions.className = 'kanban-sidebar-controls__actions';
    actions.append(saveBtn, refreshBtn);
    form.append(...stages.map(item => item.fieldset), status, actions);
    host.classList.add('model-defaults');
    host.append(form);

    let revision = 0;
    let savedHarnesses: DreamStageHarnesses | undefined;
    let pendingOpId: string | undefined;
    let pendingFingerprint: string | undefined;

    const lookupModels = (profileId: string): Promise<DreamHarnessModel[]> => {
        if (!port.readDreamHarnessModels) return Promise.resolve([]);
        const cached = modelCache.get(profileId);
        if (cached) return cached;
        const pending = port.readDreamHarnessModels(profileId).catch(error => {
            if (modelCache.get(profileId) === pending) modelCache.delete(profileId);
            throw error;
        });
        modelCache.set(profileId, pending);
        return pending;
    };

    const renderModels = (ctrl: StageControls, selection?: DreamHarnessSelection) => {
        fillOptions(ctrl.model, ctrl.models.map(m => ({value: m.id, label: m.label})), selection?.modelId);
        const currentModel = ctrl.models.find(m => m.id === ctrl.model.value);
        const efforts = currentModel?.reasoningEfforts ?? [];
        fillOptions(ctrl.effort, efforts.map(e => ({value: e.id, label: e.label})), selection?.reasoningEffort);
        ctrl.modelField.hidden = !ctrl.profile.value;
        ctrl.effortField.hidden = !ctrl.profile.value || (!efforts.length && !selection?.reasoningEffort);
    };

    const loadModels = async (ctrl: StageControls, profileId: string, selection?: DreamHarnessSelection) => {
        const gen = ++ctrl.generation;
        ctrl.models = [];
        renderModels(ctrl, selection);
        if (!profileId || !port.readDreamHarnessModels) return;
        const operationId = randomUUID(), started = performance.now();
        try {
            const fetched = await lookupModels(profileId);
            if (lifetime.signal.aborted || gen !== ctrl.generation) return;
            ctrl.models = fetched;
            renderModels(ctrl, selection);
            log.debug('dream.harness.models', {operationId, stage: ctrl.stage, result: 'success', count: ctrl.models.length, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            if (lifetime.signal.aborted || gen !== ctrl.generation) return;
            const code = safeErrorCode(error, 'DREAM_HARNESS_MODEL_UNAVAILABLE');
            status.setAttribute('role', 'alert');
            status.textContent = t('modelDefaults.harnessModelsFailed', {code});
            log.warn('dream.harness.models', {operationId, stage: ctrl.stage, result: 'failure', code, durationMs: Math.round(performance.now() - started)});
        }
    };

    const setDisabled = (busy: boolean) => {
        for (const ctrl of stages) ctrl.profile.disabled = ctrl.model.disabled = ctrl.effort.disabled = busy;
        saveBtn.disabled = refreshBtn.disabled = busy;
    };

    const load = async () => {
        status.setAttribute('role', 'status');
        status.textContent = t('kanban.boardControl.loading');
        setDisabled(true);
        modelCache.clear();
        const operationId = randomUUID(), started = performance.now();
        try {
            const view = await port.readDreamHarnessDefaults();
            if (lifetime.signal.aborted) return;
            revision = view.revision;
            savedHarnesses = view.harness;
            pendingOpId = undefined;
            pendingFingerprint = undefined;
            const profileOptions = view.profiles.filter(p => p.value !== '');
            status.textContent = '';
            await Promise.all(stages.map(ctrl => {
                const sel = view.harness?.[ctrl.stage];
                fillOptions(ctrl.profile, profileOptions, sel?.profileId);
                return loadModels(ctrl, ctrl.profile.value, sel);
            }));
            log.debug('dream.harness.read', {operationId, stage: 'read', result: 'success', revision, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            if (lifetime.signal.aborted) return;
            const code = safeErrorCode(error, 'DREAM_HARNESS_READ_FAILED');
            status.setAttribute('role', 'alert');
            status.textContent = `${t('dream.failed')} (${code})`;
            log.warn('dream.harness.read', {operationId, stage: 'read', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
        } finally {
            if (!lifetime.signal.aborted) setDisabled(false);
        }
    };

    for (const ctrl of stages) {
        ctrl.profile.addEventListener('change', () => {
            status.textContent = '';
            const prev = savedHarnesses?.[ctrl.stage];
            void loadModels(ctrl, ctrl.profile.value, ctrl.profile.value === prev?.profileId ? prev : undefined);
        }, {signal: lifetime.signal});
        ctrl.model.addEventListener('change', () => {
            renderModels(ctrl, {profileId: ctrl.profile.value, modelId: ctrl.model.value || undefined});
        }, {signal: lifetime.signal});
    }

    refreshBtn.addEventListener('click', () => {void load();}, {signal: lifetime.signal});

    form.addEventListener('submit', event => {
        event.preventDefault();
        void (async () => {
            const next: DreamStageHarnesses = {};
            for (const ctrl of stages) {
                if (!ctrl.profile.value) continue;
                next[ctrl.stage] = {
                    profileId: ctrl.profile.value,
                    ...(ctrl.model.value ? {modelId: ctrl.model.value} : {}),
                    ...(ctrl.model.value && ctrl.effort.value ? {reasoningEffort: ctrl.effort.value} : {}),
                };
            }
            const harness: DreamStageHarnesses | null = next.observe || next.consolidate ? next : null;
            const fingerprint = JSON.stringify([revision, harness]);
            if (pendingFingerprint !== fingerprint) {
                pendingOpId = randomUUID();
                pendingFingerprint = fingerprint;
            }
            const operationId = pendingOpId!, started = performance.now();
            setDisabled(true);
            status.setAttribute('role', 'status');
            status.textContent = t('kanban.boardControl.processing');
            try {
                const saved = await port.saveDreamHarnessDefaults({operationId, revision, harness});
                if (lifetime.signal.aborted) return;
                revision = saved.revision;
                savedHarnesses = saved.harness;
                pendingOpId = undefined;
                pendingFingerprint = undefined;
                status.textContent = t('dream.harness.saved');
                log.info('dream.harness.save', {operationId, stage: 'commit', result: 'success', revision, durationMs: Math.round(performance.now() - started)});
            } catch (error) {
                if (lifetime.signal.aborted) return;
                const code = safeErrorCode(error, 'DREAM_HARNESS_SAVE_FAILED');
                status.setAttribute('role', 'alert');
                status.textContent = `${t('dream.failed')} (${code})`;
                log.warn('dream.harness.save', {operationId, stage: 'commit', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
            } finally {
                if (!lifetime.signal.aborted) setDisabled(false);
            }
        })();
    }, {signal: lifetime.signal});

    void load();
    return {destroy: () => {lifetime.abort(); modelCache.clear(); host.replaceChildren();}};
}

function createStageControls(stage: DreamHarnessStage): StageControls {
    const fieldset = document.createElement('fieldset');
    fieldset.dataset.dreamHarnessStage = stage;
    const legend = document.createElement('legend');
    legend.textContent = t(`dream.harness.stage.${stage}`);
    const profile = document.createElement('select');
    const model = document.createElement('select');
    const effort = document.createElement('select');
    profile.name = `dream-harness-${stage}-profile`;
    model.name = `dream-harness-${stage}-model`;
    effort.name = `dream-harness-${stage}-effort`;
    profile.className = model.className = effort.className = 'settings-form__select';
    const profileField = labeled(t('dream.harness.profile'), profile);
    const modelField = labeled(t('dream.harness.model'), model);
    const effortField = labeled(t('dream.harness.effort'), effort);
    fieldset.append(legend, profileField, modelField, effortField);
    return {stage, fieldset, profile, model, effort, modelField, effortField, models: [], generation: 0};
}

function labeled(labelText: string, control: HTMLElement): HTMLLabelElement {
    const label = document.createElement('label');
    label.className = 'model-defaults__row';
    label.textContent = labelText;
    label.append(control);
    return label;
}

function fillOptions(select: HTMLSelectElement, choices: Array<{value: string; label: string}>, selected?: string): void {
    select.replaceChildren(new Option(t('dream.harness.default'), ''), ...choices.map(item => new Option(item.label, item.value)));
    if (selected && !choices.some(item => item.value === selected)) select.add(new Option(selected, selected));
    select.value = selected ?? '';
}

function safeErrorCode(error: unknown, fallback: string): string {
    const raw = (error as {code?: unknown} | null)?.code;
    if (typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw)) return raw;
    const msg = error instanceof Error ? error.message : '';
    return /^[A-Z][A-Z0-9_]{0,79}$/.test(msg) ? msg : fallback;
}
