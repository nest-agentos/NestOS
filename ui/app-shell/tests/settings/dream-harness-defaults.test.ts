// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {createSettingsFactory, type SettingsFactoryOptions} from '@nestos/app-settings';
import {t} from '@nestos/common';
import type {DreamService, ProjectService} from '@nestos/app-contracts/services';
import {mountDreamHarnessSettings} from '../../src/dream/model-defaults-section';
import {DreamPage} from '../../src/dream/page';

afterEach(() => {vi.restoreAllMocks(); document.body.replaceChildren();});

it('adds Dream tab under Settings -> Models & Services and saves observe + consolidate harness, model and reasoning effort', async () => {
    const port = {
        readDreamHarnessDefaults: vi.fn(async () => ({
            revision: 1,
            harness: {observe: {profileId: 'codex'}, consolidate: {profileId: 'agy'}},
            profiles: [{value: '', label: 'Auto'}, {value: 'agy', label: 'Antigravity'}, {value: 'codex', label: 'Codex'}],
        })),
        readDreamHarnessModels: vi.fn(async (profileId: string) => profileId === 'codex'
            ? [{id: 'gpt-5-mini', label: 'GPT-5 Mini', reasoningEfforts: [{id: 'low', label: 'Low'}]}]
            : [{id: 'neon', label: 'Gemini Neon', reasoningEfforts: [{id: 'high', label: 'High'}]}]),
        saveDreamHarnessDefaults: vi.fn(async req => ({revision: req.revision + 1, harness: req.harness ?? undefined})),
    };
    class Editor {async init(host: HTMLElement) {host.textContent = 'Models';} async destroy() {}}
    const dreamSection = vi.fn(async (host: HTMLElement) => mountDreamHarnessSettings(host, port));
    const kanbanSection = vi.fn(async () => ({destroy() {}}));
    const factory = createSettingsFactory({
        llmUiEditors: {ModelDefaultsEditor: Editor},
        modelDefaultsSection: kanbanSection,
        dreamDefaultsSection: dreamSection,
    } as unknown as SettingsFactoryOptions);

    const host = document.createElement('div');
    const editor = await factory(host, {target: {kind: 'configuration', id: 'model-defaults'}} as never);
    const tabs = host.querySelectorAll<HTMLButtonElement>('[role=tab]');
    expect([...tabs].map(tab => tab.textContent)).toEqual([t('modelDefaults.modelsTab'), t('modelDefaults.kanbanTab'), t('modelDefaults.dreamTab')]);
    expect(dreamSection).not.toHaveBeenCalled();

    tabs[2].click();
    await vi.waitFor(() => expect(host.querySelector<HTMLSelectElement>('select[name=dream-harness-observe-profile]')?.value).toBe('codex'));
    const obsModel = host.querySelector<HTMLSelectElement>('select[name=dream-harness-observe-model]')!;
    const obsEffort = host.querySelector<HTMLSelectElement>('select[name=dream-harness-observe-effort]')!;
    const conModel = host.querySelector<HTMLSelectElement>('select[name=dream-harness-consolidate-model]')!;
    const conEffort = host.querySelector<HTMLSelectElement>('select[name=dream-harness-consolidate-effort]')!;
    await vi.waitFor(() => {
        expect(obsModel.querySelector('option[value="gpt-5-mini"]')).toBeTruthy();
        expect(conModel.querySelector('option[value="neon"]')).toBeTruthy();
    });

    obsModel.value = 'gpt-5-mini'; obsModel.dispatchEvent(new Event('change'));
    obsEffort.value = 'low'; obsEffort.dispatchEvent(new Event('change'));
    conModel.value = 'neon'; conModel.dispatchEvent(new Event('change'));
    conEffort.value = 'high'; conEffort.dispatchEvent(new Event('change'));
    obsModel.form!.dispatchEvent(new Event('submit', {cancelable: true}));

    await vi.waitFor(() => expect(port.saveDreamHarnessDefaults).toHaveBeenCalledWith({
        operationId: expect.any(String),
        revision: 1,
        harness: {
            observe: {profileId: 'codex', modelId: 'gpt-5-mini', reasoningEffort: 'low'},
            consolidate: {profileId: 'agy', modelId: 'neon', reasoningEffort: 'high'},
        },
    }));
    await editor.destroy();
    expect(host.children).toHaveLength(0);
});

it('configures per-Dream observe + consolidate harness, model and reasoning effort on the Workbench Dream page', async () => {
    const config = {revision: 3, config: {name: 'Dream', enabled: true, files: []}};
    const configureHarness = vi.fn(async () => ({...config, revision: 4}));
    const service = {
        list: async () => ({items: [{id: 'dream', name: 'Dream', enabled: true, revision: 3}], primaryId: 'dream', scanned: 1, truncated: false}),
        openView: async () => ({config, history: {items: [], scanned: 0}, targets: [], models: [], scheduleStatus: null}),
        configureHarness,
    } as unknown as DreamService;
    const projects = {list: async () => [{project: {id: 'owner'}, name: 'Owner'}]} as unknown as ProjectService;
    const harnessPort = {
        readDefaults: vi.fn(async () => ({revision: 1, profiles: [{value: 'codex', label: 'Codex'}, {value: 'agy', label: 'Antigravity'}]})),
        readModels: vi.fn(async (profileId: string) => profileId === 'codex'
            ? [{id: 'gpt-5-mini', label: 'GPT-5 Mini', reasoningEfforts: [{id: 'low', label: 'Low'}]}]
            : [{id: 'neon', label: 'Gemini Neon', reasoningEfforts: [{id: 'high', label: 'High'}]}]),
    };
    const page = new DreamPage(service, projects, vi.fn(), vi.fn(), vi.fn(), {project: {id: 'owner'}, name: 'Owner'} as never, harnessPort);
    try {
        await page.mount(document.body);
        const obsBox = document.querySelector<HTMLElement>('[data-dream-harness-stage="observe"]')!;
        const conBox = document.querySelector<HTMLElement>('[data-dream-harness-stage="consolidate"]')!;
        const [obsProfile, obsModel, obsEffort] = obsBox.querySelectorAll<HTMLSelectElement>('select');
        const [conProfile, conModel, conEffort] = conBox.querySelectorAll<HTMLSelectElement>('select');
        await vi.waitFor(() => expect(obsProfile.querySelector('option[value=codex]')).toBeTruthy());

        obsProfile.value = 'codex'; obsProfile.dispatchEvent(new Event('change'));
        conProfile.value = 'agy'; conProfile.dispatchEvent(new Event('change'));
        await vi.waitFor(() => {
            expect(obsModel.querySelector('option[value="gpt-5-mini"]')).toBeTruthy();
            expect(conModel.querySelector('option[value="neon"]')).toBeTruthy();
        });
        obsModel.value = 'gpt-5-mini'; obsModel.dispatchEvent(new Event('change'));
        obsEffort.value = 'low'; obsEffort.dispatchEvent(new Event('change'));
        conModel.value = 'neon'; conModel.dispatchEvent(new Event('change'));
        conEffort.value = 'high'; conEffort.dispatchEvent(new Event('change'));

        const save = [...document.querySelectorAll('button')].find(btn => btn.textContent === t('dream.harness.save'))!;
        save.click();
        await vi.waitFor(() => expect(configureHarness).toHaveBeenCalledWith('owner', 'dream', expect.any(String), 3, {
            observe: {profileId: 'codex', modelId: 'gpt-5-mini', reasoningEffort: 'low'},
            consolidate: {profileId: 'agy', modelId: 'neon', reasoningEffort: 'high'},
        }));
    } finally {page.destroy();}
});
