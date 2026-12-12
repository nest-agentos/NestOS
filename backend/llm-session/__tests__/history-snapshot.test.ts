import { SessionRegistry } from '../src/session/session-registry';
import { BranchService } from '../src/session/branch-service';
import { afterEach, expect, it, vi } from 'vitest';
import { createVFS, MemoryBackend, SEQ_FIELD_PREFIX } from '@nestos/vfs-core';
import { SessionRepository } from '../src/persistence/session-repository';
import { NAVIGATION_PATH } from '../src/persistence/session-navigation-index';
import { sessionStorageRoot } from '../src/persistence/session-storage-layout';
import {RoundLog} from '../src/persistence/round-log';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

const field = (key: string) => SEQ_FIELD_PREFIX + key;
const locationRead = (id: string) => ['getRecordFields', NAVIGATION_PATH, [field(`moving/${id}`), field(`storage/${id}`)]];

type RecordCall = [method: PropertyKey, path: unknown, fields: unknown];

// MemoryBackend provides a separate record handle for each transaction.
function observeSnapshots(backend: MemoryBackend) {
    const records = backend.records!;
    const snapshots: RecordCall[][] = [];
    for (const port of ['transaction', 'readTransaction'] as const) {
        const run = records[port]!.bind(records);
        vi.spyOn(records, port).mockImplementation(work => run(tx => {
            const calls: RecordCall[] = [];
            snapshots.push(calls);
            return work(new Proxy(tx, {get(target, key) {
                const method = Reflect.get(target, key);
                if (typeof method !== 'function') return method;
                return (...args: unknown[]) => {
                    const [path, fields] = args;
                    calls.push([key, path, key === 'setRecordFields' ? Object.keys(fields as object) : fields]);
                    return method.apply(target, args);
                };
            }}));
        }));
    }
    return snapshots;
}

function historyReads(id: string, chain: string[]) {
    const root = sessionStorageRoot(id);
    return [
        locationRead(id),
        ['getRecordField', `${root}/session.seq`, field('session')],
        ['getRecordField', `${root}/history.seq`, field('index')],
        ['getRecordFields', `${root}/history.seq`, [...chain].reverse().map(round => field(`document/round-${round}.json`))],
    ];
}

function draftReads(id: string, changed: boolean) {
    const index = (key: string) => ['getRecordField', NAVIGATION_PATH, field(key)];
    const reads = [index(`deleting/${id}`), locationRead(id),
        ['getRecordField', `${sessionStorageRoot(id)}/session.seq`, field('session')]];
    if (changed) reads.push(index(`deleting/${id}`), index(`session-child-parent/${id}`), index('navigation-version'));
    return reads;
}

async function fixture() {
    const backend = new MemoryBackend();
    const { manager } = await createVFS({ rootBackend: backend });
    cleanup.push(() => manager.dispose());
    const fs = await manager.openFileSystem('/');
    const repository = new SessionRepository(fs);
    await repository.init();
    const id = await repository.createSession('History');
    const write = (round: string, parent?: string) => repository.writeDocument(id, `round-${round}.json`,
        JSON.stringify({ id: round, historyParentIds: parent ? [parent] : [] }));
    await write('r0'); await write('r1', 'r0'); await write('other');
    await repository.updateManifest(id, { rootRoundId: 'r0', currentHead: 'r1', branches: { main: 'r1', other: 'other' } });
    return { repository, id, write, backend, seq: fs.meta.seq! };
}

it('loads branch-owned payloads through indexed and fallback snapshots without changing logical IDs', async () => {
    const {repository, id, backend} = await fixture();
    const log = new RoundLog(repository, id);
    const round = await log.append('main', {id: 'r2', sessionId: id, historyParentIds: ['r1'],
        input: [{role: 'user', content: 'Question'}], output: [{role: 'assistant', content: 'Original'}],
        executions: [], status: 'completed', createdAt: 1, origin: 'user'});
    await log.branchAfterRound(round, 'alternative'); await log.clearAssistantInRound(round);
    const transaction = vi.spyOn(backend.records!, 'transaction');
    expect((await repository.loadView(id)).chain.rounds.at(-1)).toMatchObject({id: round, output: []});
    expect(transaction).toHaveBeenCalledTimes(1);
    await repository.updateManifest(id, {children: {}});
    expect((await repository.readHistoryChain(id)).rounds.at(-1)).toMatchObject({id: round, output: []});
    await repository.updateManifest(id, {currentBranch: 'main', currentHead: round});
    expect((await repository.loadView(id)).chain.rounds.at(-1)).toMatchObject({id: round, output: [{content: 'Original'}]});
});

it('reads one selected chain without writes, and sees later branch changes on the next snapshot', async () => {
    const { repository, id, backend } = await fixture();
    await repository.updateManifest(id, { children: { r0: ['r1'] } });
    const snapshots = observeSnapshots(backend);
    const changed = vi.fn(); repository.subscribe(changed);
    expect(await repository.readHistoryChain(id)).toMatchObject({ chain: ['r0', 'r1'], rounds: [{ id: 'r0' }, { id: 'r1' }], branch: 'main' });
    expect(snapshots).toEqual([historyReads(id, ['r0', 'r1'])]);
    expect(changed).not.toHaveBeenCalled();
    await repository.updateManifest(id, { currentHead: 'other', currentBranch: 'other' });
    expect(await repository.readHistoryChain(id)).toMatchObject({ chain: ['other'], rounds: [{ id: 'other' }], branch: 'other' });
    await repository.updateManifest(id, { currentHead: null });
    expect(await repository.readHistoryChain(id)).toMatchObject({ chain: [], rounds: [] });
});

it('reads only 256 selected documents in one batch out of 4096 rounds', async () => {
    const {repository, id, backend, seq} = await fixture();
    const rounds = Array.from({length: 4096}, (_, index) => index === 256 ? 'other' : `r${index}`);
    const selected = rounds.slice(0, 256);
    const documents: Record<string, string> = {}, children: Record<string, string[]> = {};
    for (const [index, round] of rounds.entries()) {
        const parent = index === 256 ? undefined : rounds[index - 1];
        if (parent) children[parent] = [round];
        documents[`document/round-${round}.json`] = JSON.stringify({id: round, historyParentIds: parent ? [parent] : []});
    }
    await seq.setEntries(`${sessionStorageRoot(id)}/history.seq`, documents);
    await repository.updateManifest(id, {children, currentHead: selected.at(-1)!, branches: {main: selected.at(-1)!, other: rounds.at(-1)!}});
    const snapshots = observeSnapshots(backend);
    const result = await repository.readHistoryChain(id);
    expect(result.rounds.map(round => round.id)).toEqual(selected);
    expect(snapshots).toEqual([historyReads(id, selected)]);
});

it('bounds cycles and tolerates missing or malformed ancestor documents', async () => {
    const { repository, id, write } = await fixture();
    await write('r0', 'r1');
    expect((await repository.readHistoryChain(id)).chain).toEqual(['r0', 'r1']);
    await write('r0', 'missing');
    expect((await repository.readHistoryChain(id)).rounds.map(round => round.id)).toEqual(['r0', 'r1']);
    await repository.writeDocument(id, 'round-r0.json', 'null');
    expect((await repository.readHistoryChain(id)).rounds.map(round => round.id)).toEqual(['r1']);
});

it('loads manifest, branch drafts and settings in one fresh transaction without caching later loads', async () => {
    const { repository, id, backend } = await fixture();
    await repository.updateUIState(id, { branchDrafts: { other: { inputText: 'review draft' } } });
    await repository.saveSessionSettings(id, { temperature: 0.2 });
    const transaction = vi.spyOn(backend.records!, 'transaction');
    expect(await repository.getLoadState(id)).toMatchObject({
        manifest: { currentBranch: 'main', uiState: { branchDrafts: { other: { inputText: 'review draft' } } } },
        settings: { temperature: 0.2 },
    });
    expect(transaction).toHaveBeenCalledTimes(1);
    await repository.updateManifest(id, { currentBranch: 'other', currentHead: 'other', title: 'Changed' });
    await repository.saveSessionSettings(id, { temperature: 0.8 });
    expect(await repository.getLoadState(id)).toMatchObject({
        manifest: { title: 'Changed', currentBranch: 'other' }, settings: { temperature: 0.8 },
    });
});

it('saves UI state without touching history and suppresses unchanged writes and notifications', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const { repository, id, backend } = await fixture();
    const snapshots = observeSnapshots(backend);
    const session = `${sessionStorageRoot(id)}/session.seq`;
    const changed = vi.fn(); repository.subscribe(changed);
    const state = { branchDrafts: { main: { inputText: 'draft' } } };
    clock.mockReturnValue(2000);
    await repository.updateUIState(id, state);
    expect(snapshots).toHaveLength(1);
    const write = ([method]: RecordCall) => method === 'setRecordField' || method === 'deleteRecordField';
    expect(snapshots[0].filter(call => !write(call))).toEqual(draftReads(id, true));
    const writes = snapshots[0].filter(write);
    expect(writes.filter(([, path]) => path !== NAVIGATION_PATH)).toEqual([['setRecordField', session, field('session')]]);
    expect(changed).toHaveBeenCalledWith({ kind: 'ui-state', sessionId: id });
    const before = await repository.getManifest(id);
    snapshots.length = 0; changed.mockClear();
    await repository.updateUIState(id, state);
    expect(snapshots).toEqual([draftReads(id, false)]);
    expect(changed).not.toHaveBeenCalled();
    expect(await repository.getManifest(id)).toEqual(before);
    await repository.updateUIState(id, { branchDrafts: { main: { inputText: '' } } });
    expect((await repository.getManifest(id)).uiState?.branchDrafts?.main.inputText).toBe('');
    await repository.updateManifest(id, { currentBranch: 'other', currentHead: 'other' });
    expect(await repository.readHistoryChain(id)).toMatchObject({ branch: 'other', chain: ['other'] });
});

it('keeps recent summaries current for draft activity without promoting view-only preferences or exposing drafts', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const {repository, id} = await fixture();
    const recent = async (updatedAt: number) => {
        const page = await repository.listSummaryPage(null, {limit: 2});
        expect(page.items).toEqual([expect.objectContaining({id, updatedAt})]);
        expect(page.items[0]).not.toHaveProperty('uiState');
    };
    await recent(1000);
    clock.mockReturnValue(2000);
    await repository.updateUIState(id, {branchDrafts: {main: {inputText: 'draft'}}});
    await recent(2000);
    clock.mockReturnValue(3000);
    await repository.updateUIState(id, {scrollPosition: 50, historyVisibility: 'hidden'});
    await recent(2000);
    clock.mockReturnValue(4000);
    await repository.updateUIState(id, {branchDrafts: {main: {inputText: ''}}});
    await recent(4000);
});

it('reads a deep indexed history in bounded batches in a single snapshot', async () => {
    const {repository, id, backend, seq} = await fixture();
    const ids = Array.from({length: 1025}, (_, i) => 'r' + i);
    const children: Record<string, string[]> = {}, documents: Record<string, string> = {};
    for (const [i, key] of ids.entries()) {
        if (i) children[ids[i - 1]] = [key];
        documents['document/round-' + key + '.json'] = JSON.stringify({id: key, historyParentIds: i ? [ids[i - 1]] : []});
    }
    await seq.setEntries(sessionStorageRoot(id) + '/history.seq', documents);
    await repository.updateManifest(id, {children, currentHead: ids.at(-1)!, branches: {main: ids.at(-1)!}});
    const snapshots = observeSnapshots(backend);
    expect((await repository.readHistoryChain(id)).rounds.map(round => round.id)).toEqual(ids);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].slice(3).map(call => (call[2] as string[]).length)).toEqual([256, 256, 256, 256, 1]);
});

it('refreshes shared logical rounds when switching between branch-owned assistant results', async () => {
    const {repository} = await fixture();
    const id = await repository.createSession('Branch projections');
    const log = new RoundLog(repository, id);
    const round = await log.append('main', {id: 'r2', sessionId: id, historyParentIds: [],
        input: [{role: 'user', content: 'Question'}], output: [{role: 'assistant', content: 'Original'}],
        executions: [], status: 'completed', createdAt: 1, origin: 'user'});
    await log.branchAfterRound(round, 'alternative');
    await log.clearAssistantInRound(round);
    const registry = new SessionRegistry(repository);
    const branches = new BranchService(registry);
    await registry.bindSession(id);
    const read = () => registry.getSessions().filter(item => item.role === 'assistant').map(item => item.content);
    expect(read()).toEqual([]);
    await branches.switchBranch('main');
    expect(read()).toEqual(['Original']);
    await branches.switchBranch('alternative');
    expect(read()).toEqual([]);
});
