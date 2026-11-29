// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import type {DreamService, ProjectService} from '@nestos/app-contracts/services';
import {t} from '@nestos/common';
import {DreamPage} from '../src/dream/page';

afterEach(() => {vi.restoreAllMocks(); document.body.replaceChildren();});
const find = (label: string) => [...document.querySelectorAll('button')].find(item => item.textContent === label);

it('renders active memory first with provenance names, previews source removal (keep/forget), and supports rollback', async () => {
    const target = {kind: 'flow', id: 'flow', version: '1', digest: 'digest'};
    const config = {
        revision: 2,
        config: {
            name: 'Project Dream', enabled: true,
            files: [{id: 'src-file', projectId: 'owner', connectionId: 'dream-local', capability: 'fileRead', path: '/README.md', planId: 'p', planRevision: '1', twinSourceId: 'ts'}],
            tombstones: [{id: 'src-old', kind: 'git', projectId: 'owner', connectionId: 'dream-local', label: '/legacy', state: 'detached', removedAt: 100}],
            consolidation: {target},
        },
    };
    const readMemory = vi.fn(async () => ({
        version: 'v2', total: 2, filteredCount: 1,
        items: [
            {id: 'c1', kind: 'constraint', title: 'UUID Rule', content: 'Always use randomUUID from common', priority: 10, sources: ['src-file']},
            {id: 't1', kind: 'topic', title: 'Legacy Git', content: 'Old architecture note', sources: ['src-old']},
        ],
    }));
    const previewSourceRemoval = vi.fn(async () => ({
        sourceId: 'src-file', retireTopicCount: 1, rewriteTopicCount: 0, observationCount: 3, snapshotBytes: 512,
    }));
    const removeSource = vi.fn(async () => ({config, retiredCount: 1, rewriteCount: 0, purgedSnapshots: 3}));
    const rollbackConsolidation = vi.fn(async () => ({commitId: 'c-rb', version: 'v3', requiredScopes: ['src-file']}));
    const service = {
        list: async () => ({items: [{id: 'dream', name: 'Project Dream', enabled: true, revision: 2}], primaryId: 'dream', scanned: 1, truncated: false}),
        openView: async () => ({config, history: {items: [{operationId: 'op-cost', startedAt: Date.now(), state: 'settled', settledAt: Date.now(), usage: {inputTokens: 4200, outputTokens: 800, costUsd: 0.03}}], scanned: 1}, targets: [{name: 'Flow', target}], models: [{id: 'm1', name: 'Model'}], scheduleStatus: null}),
        readMemory, previewSourceRemoval, removeSource, rollbackConsolidation,
        listDownstream: async () => ({items: [{commitId: 'c1', version: 'v1', requiredScopes: ['src-file'], changes: [{id: 'c1', action: 'add', content: 'Prior rule', evidenceIds: ['e1']}]}], scanned: 1}),
        readCommittedVersion: async () => ({event: {commitId: 'c1', version: 'v1', requiredScopes: ['src-file']}, candidate: {version: 'v1', parentVersion: null, requiredScopes: ['src-file'], topics: [{id: 'c1', content: 'Prior rule'}]}}),
    } as unknown as DreamService;
    const projects = {list: async () => [{project: {id: 'owner'}, name: 'Owner'}]} as unknown as ProjectService;
    const page = new DreamPage(service, projects, vi.fn(), vi.fn(), vi.fn(), {project: {id: 'owner'}, name: 'Owner'} as never);
    try {
        await page.mount(document.body);
        await vi.waitFor(() => expect(document.body.textContent).toContain('Always use randomUUID from common'));
        expect(document.body.textContent).toContain('Owner: /README.md');
        expect(document.body.textContent).toContain('/legacy');
        expect(document.body.textContent).toContain(t('dream.memoryFiltered', {count: 1}));
        expect(document.body.textContent).toContain('$0.03');
        expect(document.body.textContent).toContain('↑4.2k ↓800');

        // Preview & forget source
        find(t('dream.remove'))!.click();
        await vi.waitFor(() => expect(document.querySelector('[data-dream-remove-dialog]')).not.toBeNull());
        expect(previewSourceRemoval).toHaveBeenCalledWith('owner', 'dream', 'src-file');
        find(t('dream.removeForget'))!.click();
        await vi.waitFor(() => expect(removeSource).toHaveBeenCalledWith('owner', 'dream', expect.any(String), 2, 'src-file', 'forget'));

        // Rollback from committed version
        find(t('dream.downstreamDaily'))!.click();
        await vi.waitFor(() => expect(find(t('dream.viewVersion'))).toBeTruthy());
        find(t('dream.viewVersion'))!.click();
        await vi.waitFor(() => expect(find(t('dream.rollback'))).toBeTruthy());
        find(t('dream.rollback'))!.click();
        await vi.waitFor(() => expect(rollbackConsolidation).toHaveBeenCalledWith('owner', 'dream', expect.any(String), 'c1', 'v2'));
    } finally {page.destroy();}
});

it('allows configuring Git (with start date), multi-select Sessions (with start date), and Project folders without any file source', async () => {
    const config = {revision: 1, config: {name: 'Fresh Dream', enabled: true, files: []}};
    const configureChangeSources = vi.fn(async () => ({...config, revision: 2}));
    const configureSessionSources = vi.fn(async () => ({...config, revision: 2}));
    const service = {
        list: async () => ({items: [{id: 'dream', name: 'Fresh Dream', enabled: true, revision: 1}], primaryId: 'dream', scanned: 1, truncated: false}),
        openView: async () => ({config, history: {items: [], scanned: 0}, targets: [], models: [], scheduleStatus: null}),
        remoteSessionProfiles: async () => [{id: 'codex', name: 'Codex'}, {id: 'claude', name: 'Claude'}],
        gitRepositories: async () => [{path: '/', name: '/ (root)'}, {path: '/libraries/dream', name: '/libraries/dream'}],
        configureChangeSources, configureSessionSources,
    } as unknown as DreamService;
    const projects = {
        list: async () => [{project: {id: 'owner'}, name: 'Local'}, {project: {id: 'remote', source: {kind: 'remote'}}, name: 'Remote'}],
        remoteMounts: {list: (id: string) => id === 'remote' ? [{at: '/', protocol: 'cells', connectionId: 'conn-1'}] : []},
    } as unknown as ProjectService;
    const page = new DreamPage(service, projects, vi.fn(), vi.fn(), vi.fn());
    try {
        await page.mount(document.body);
        find('Fresh Dream')!.click();
        await vi.waitFor(() => expect(document.querySelector('[data-dream-source-group="git"]')).not.toBeNull());
        const gitGroup = document.querySelector<HTMLElement>('[data-dream-source-group="git"]')!;
        const sessionGroup = document.querySelector<HTMLElement>('[data-dream-source-group="session"]')!;
        const projectGroup = document.querySelector<HTMLElement>('[data-dream-source-group="project"]')!;
        expect(gitGroup).toBeTruthy();
        expect(sessionGroup).toBeTruthy();
        expect(projectGroup).toBeTruthy();

        // Multi-select Git repositories (no exclude input, prominent primary button, optional start date)
        const gitProject = gitGroup.querySelector<HTMLSelectElement>('select')!;
        gitProject.value = 'remote'; gitProject.dispatchEvent(new Event('change'));
        find(t('dream.sources.loadRepos'))!.click();
        await vi.waitFor(() => expect(gitGroup.querySelectorAll('input[type="checkbox"]').length).toBe(2));
        gitGroup.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(box => {box.checked = true;});
        const addGitBtn = find(t('dream.sources.addGit'))!;
        expect(addGitBtn.classList.contains('dream__button--primary')).toBe(true);
        addGitBtn.click();
        await vi.waitFor(() => expect(configureChangeSources).toHaveBeenCalledWith('owner', 'dream', expect.any(String), 1, [
            expect.objectContaining({projectId: 'remote', directory: '/', exclude: [], commits: true}),
            expect.objectContaining({projectId: 'remote', directory: '/libraries/dream', exclude: [], commits: true}),
        ]));

        // Multi-select Harnesses with start date (without any file source!)
        await vi.waitFor(() => expect(document.querySelector('[data-dream-source-group="session"]')).toBeTruthy());
        const currentSessionGroup = document.querySelector<HTMLElement>('[data-dream-source-group="session"]')!;
        const sessionProject = currentSessionGroup.querySelector<HTMLSelectElement>('select')!;
        sessionProject.value = 'remote'; sessionProject.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(currentSessionGroup.querySelectorAll('.dream__dropdown input[type="checkbox"]').length).toBe(2));
        const sessionDate = currentSessionGroup.querySelector<HTMLInputElement>('input[type="date"]')!;
        sessionDate.value = '2026-11-01';
        find(t('dream.addSessionSource'))!.click();
        await vi.waitFor(() => expect(configureSessionSources).toHaveBeenCalledWith('owner', 'dream', expect.any(String), 1, [
            expect.objectContaining({projectId: 'remote', profileId: 'codex', sessionId: '*', title: 'Codex', since: Date.parse('2026-11-01T00:00:00.000Z')}),
            expect.objectContaining({projectId: 'remote', profileId: 'claude', sessionId: '*', title: 'Claude', since: Date.parse('2026-11-01T00:00:00.000Z')}),
        ]));
    } finally {page.destroy();}
});
