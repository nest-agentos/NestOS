import {describe, expect, it} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {dreamHarnessDefaults, validateDreamHarnessSelection, validateDreamStageHarnesses} from '../src/dream/harness-defaults';
import {DreamConfigStore} from '../src/dream/config-store';

describe('Dream two-stage harness defaults and per-Dream harness config', () => {
    it('persists global observe & consolidate harness, model and reasoning effort with idempotent replay and revision fencing', async () => {
        const {manager} = await createVFS({rootBackend: new MemoryBackend()});
        try {
            const fs = await manager.openFileSystem('/');
            const store = dreamHarnessDefaults(fs, {
                catalog: async () => ({fields: [{name: 'harness-decision', label: 'Harness', choices: [{value: '', label: 'Auto'}, {value: 'agy', label: 'Antigravity'}, {value: 'codex', label: 'Codex'}]}]}),
                modelsForDefaults: async () => [{id: 'neon', label: 'Gemini Neon', reasoningEfforts: [{id: 'low', label: 'Low'}, {id: 'high', label: 'High'}]}],
            });
            const initial = await store.api.readDreamHarnessDefaults();
            expect(initial.revision).toBe(0);
            expect(initial.profiles.map(p => p.value)).toContain('agy');

            const twoStage = {
                observe: {profileId: 'codex', modelId: 'gpt-5-mini', reasoningEffort: 'low'},
                consolidate: {profileId: 'agy', modelId: 'neon', reasoningEffort: 'high'},
            };
            const saved = await store.api.saveDreamHarnessDefaults({operationId: 'op-1', revision: 0, harness: twoStage});
            expect(saved).toEqual({revision: 1, harness: twoStage});
            expect(await store.read('observe')).toEqual(twoStage.observe);
            expect(await store.read('consolidate')).toEqual(twoStage.consolidate);

            // Idempotent replay with same operationId
            const replayed = await store.api.saveDreamHarnessDefaults({operationId: 'op-1', revision: 0, harness: twoStage});
            expect(replayed).toEqual(saved);

            // Conflict on stale revision
            await expect(store.api.saveDreamHarnessDefaults({operationId: 'op-2', revision: 0, harness: null})).rejects.toThrow('CONFLICT');

            // Clear to default
            const cleared = await store.api.saveDreamHarnessDefaults({operationId: 'op-3', revision: 1, harness: null});
            expect(cleared).toEqual({revision: 2});
        } finally {await manager.dispose();}
    });

    it('rejects reasoningEffort without modelId, upgrades legacy single shape, and persists two-stage harness in DreamConfigStore', async () => {
        expect(() => validateDreamHarnessSelection({profileId: 'agy', reasoningEffort: 'high'})).toThrow('DREAM_HARNESS_INVALID');
        expect(validateDreamStageHarnesses({profileId: 'agy', modelId: 'neon'})).toEqual({
            observe: {profileId: 'agy', modelId: 'neon'},
            consolidate: {profileId: 'agy', modelId: 'neon'},
        });
        const {manager} = await createVFS({rootBackend: new MemoryBackend()});
        try {
            const fs = await manager.openFileSystem('/');
            const configs = new DreamConfigStore(fs);
            const saved = await configs.save('owner', 'dream1', 'op-save', null, {
                name: 'Dream', enabled: true, files: [],
                harness: {
                    observe: {profileId: 'codex', modelId: 'gpt-5-mini', reasoningEffort: 'low'},
                    consolidate: {profileId: 'agy', modelId: 'neon', reasoningEffort: 'high'},
                },
            }, {owner: async () => {}, source: async () => {}});
            expect(saved.config.harness).toEqual({
                observe: {profileId: 'codex', modelId: 'gpt-5-mini', reasoningEffort: 'low'},
                consolidate: {profileId: 'agy', modelId: 'neon', reasoningEffort: 'high'},
            });
        } finally {await manager.dispose();}
    });
});
