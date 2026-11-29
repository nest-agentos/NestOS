import {isDreamSessionName} from '../src/dream/session-name';
import {describe, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {dreamHarnessDefaults, validateDreamHarnessSelection, validateDreamStageHarnesses} from '../src/dream/harness-defaults';
import {DreamConfigStore} from '../src/dream/config-store';
import {estimateTokens, extractJsonBlock, formatDreamSessionName, pickAutoApprovalDecision, runDreamHarnessPrompt} from '../src/dream/harness-runner';
import type {ProjectRemoteMountService} from '../src/projects/remote-mounts';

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

    it('executes Dream prompt via HarnessClient and records native cost + tokens (or estimates fallback)', async () => {
        expect(extractJsonBlock('```json\n{"proposals":[]}\n```')).toBe('{"proposals":[]}');
        expect(estimateTokens('hello world')).toBeGreaterThan(0);
        const close = vi.fn(async () => {});
        const client = {
            create: vi.fn(async () => ({session: {id: 'hs-1'}})),
            turn: vi.fn(async () => ({turnId: 'turn-1'})),
            inspect: vi.fn(async () => ({session: {id: 'hs-1', status: 'idle', activeTurnId: null}})),
            read: vi.fn(async () => ({
                session: {id: 'hs-1', status: 'idle', activeTurnId: null},
                turns: [{id: 'turn-1', items: [
                    {id: 'r-1', type: 'reasoning', text: 'thinking...'},
                    {id: 'm-1', type: 'agentMessage', text: '{"observations":[]}'},
                ]}],
            })),
            usage: vi.fn(async () => ({totals: {inputTokens: 1200, outputTokens: 300, cacheReadTokens: 100, cacheWriteTokens: 0, reasoningTokens: 50}})),
            metrics: vi.fn(async () => ({cost: {amountUsd: 0.015, kind: 'native-estimate'}})),
            close,
        };
        const remote = {
            list: () => [{at: '/', serverProjectId: 'ws-1', connectionId: 'c1'}],
            projectHarness: vi.fn(async () => client),
        } as unknown as ProjectRemoteMountService;
        const result = await runDreamHarnessPrompt(remote, 'proj-1', {profileId: 'agy', modelId: 'neon', reasoningEffort: 'high'}, 'prompt text', {stage: 'observe'});
        expect(result.text).toBe('{"observations":[]}');
        expect(result.usage).toEqual({
            inputTokens: 1200, outputTokens: 300, cacheReadTokens: 100, reasoningTokens: 50,
            costUsd: 0.015, profileId: 'agy', modelId: 'neon',
        });
        expect(close).toHaveBeenCalledOnce();
    });

    it('auto-approves harness tool requests with allowAllForSession during Dream runs', async () => {
        expect(pickAutoApprovalDecision(['accept', 'decline', 'cancel', 'allowAllForSession'])).toBe('allowAllForSession');
        expect(pickAutoApprovalDecision(['accept', 'acceptForSession', 'decline'])).toBe('acceptForSession');
        expect(pickAutoApprovalDecision(['accept', 'decline'])).toBe('accept');
        expect(formatDreamSessionName('项目A', 'gitlog', Date.UTC(2026, 10, 29), 'UTC', 'repo-a')).toBe('梦境-项目A-gitlog-2026-11-29-repo-a');
        expect(formatDreamSessionName('项目A', 'observe', Date.UTC(2026, 10, 29), 'UTC')).toBe('梦境-项目A-observe-2026-11-29');
        expect(isDreamSessionName('dream-cx1-auto scan-20261129-233000')).toBe(true);
        expect(isDreamSessionName('梦境-项目A-gitlog-2026-11-29-repo-a')).toBe(true);

        let approved = false;
        const respond = vi.fn(async () => {approved = true;});
        const rename = vi.fn(async () => ({session: {id: 'hs-2'}}));
        const close = vi.fn(async () => {});
        const client = {
            create: vi.fn(async () => ({session: {id: 'hs-2'}})),
            rename,
            turn: vi.fn(async () => ({turnId: 'turn-2'})),
            eventSnapshot: vi.fn(async () => ({
                epoch: 'ep-1', cursor: 1, gap: false, events: [],
                requests: approved ? [] : [{
                    id: 'req-1',
                    method: 'item/commandExecution/requestApproval',
                    params: {threadId: 'hs-2', toolName: 'Bash', availableDecisions: ['accept', 'decline', 'cancel', 'allowAllForSession']},
                }],
            })),
            respond,
            inspect: vi.fn(async () => ({session: {id: 'hs-2', status: approved ? 'idle' : 'running', activeTurnId: approved ? null : 'turn-2'}})),
            read: vi.fn(async () => ({items: approved ? [{role: 'assistant', text: '{"observations":[]}'}] : []})),
            close,
        };
        const remote = {
            list: () => [{at: '/', serverProjectId: 'ws-1', connectionId: 'c1'}],
            projectHarness: vi.fn(async () => client),
        } as unknown as ProjectRemoteMountService;

        const result = await runDreamHarnessPrompt(remote, 'cx1', {profileId: 'claude'}, 'observe prompt', {stage: 'observe', trigger: 'auto'});
        expect(client.create).toHaveBeenCalledWith('claude', 'ws-1', {approvalPolicy: 'allowAllForSession'});
        expect(rename).toHaveBeenCalledOnce();
        expect(rename).toHaveBeenCalledWith('claude', 'hs-2', expect.stringMatching(/^梦境-cx1-observe-\d{4}-\d{2}-\d{2}$/));
        expect(respond).toHaveBeenCalledOnce();
        expect(respond).toHaveBeenCalledWith('claude', 'req-1', {decision: 'allowAllForSession'});
        expect(result.text).toBe('{"observations":[]}');
        expect(close).toHaveBeenCalledOnce();
    });
});
