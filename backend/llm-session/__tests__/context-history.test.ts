import {afterEach, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {snapshotDirectAgentPolicy} from '../src/contracts/direct-agent-policy';
import {readBranchHistory} from '../src/persistence/branch-history-reader';
import {RoundLog} from '../src/persistence/round-log';
import {SessionRepository} from '../src/persistence/session-repository';
import {sessionStorageRoot} from '../src/persistence/session-storage-layout';
import {ConversationContextBuilder, type ConversationContextInput} from '../src/session/conversation-context';
import {contextHistory} from '../src/session/context-history';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close();});

function round(id: string, parent?: string) {
    return JSON.stringify({id, historyParentIds: parent ? [parent] : [], status: 'completed', executions: [],
        input: [{role: 'user', content: 'ask-' + id}], output: [{role: 'assistant', content: 'answer-' + id}]});
}

async function fixture(count = 3) {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    cleanup.push(() => manager.dispose());
    const fs = await manager.openFileSystem('/');
    const engine = new SessionRepository(fs);
    cleanup.push(() => engine.dispose());
    await engine.init();
    const id = await engine.createSession('Context'), head = 'r' + (count - 1);
    const documents: Record<string, string> = {}, children: Record<string, string[]> = {};
    for (let i = 0; i < count; i++) {
        const parent = i ? 'r' + (i - 1) : undefined;
        if (parent) children[parent] = ['r' + i];
        documents['document/round-r' + i + '.json'] = round('r' + i, parent);
    }
    await fs.meta.seq!.setEntries(sessionStorageRoot(id) + '/history.seq', documents);
    await engine.updateManifest(id, {currentHead: head, rootRoundId: 'r0', children, branches: {main: head}});
    const log = new RoundLog(engine, id);
    const builder = new ConversationContextBuilder({engine, loadArtifact: async () => null}, snapshotDirectAgentPolicy());
    const assemble = (branchRef = 'main', branchHead: string | null = head, includeConversationHistory = true) => builder.assemble({
        task: {id: 'run', sessionId: id, input: {text: 'pending', overrides: {includeConversationHistory}}},
        config: {id: 'agent'}, roundId: 'new', contextFiles: [], log,
    } as ConversationContextInput, {branchRef, branchHead});
    return {id, engine, log, head, assemble, batch: vi.spyOn(engine, readBranchHistory), single: vi.spyOn(engine, 'readDocument')};
}

it('assembles a long conversation in one branch snapshot with the same messages and digest as individual reads', async () => {
    const {assemble, engine, id, head, batch, single} = await fixture(513);
    const manifest = vi.spyOn(engine, 'getManifest');
    const actual = await assemble();
    expect(manifest).toHaveBeenCalledOnce();
    expect(batch.mock.calls).toEqual([[id, 'main', head, expect.any(Number)]]);
    expect(single).not.toHaveBeenCalled();
    expect(actual.canonicalMessages).toHaveLength(1027);
    batch.mockResolvedValueOnce(undefined);
    const original = await assemble();
    expect(single).toHaveBeenCalledTimes(513);
    expect(actual.canonicalMessages).toEqual(original.canonicalMessages);
    expect(actual.digest).toEqual(original.digest);
});

it('skips history for one-shot requests and frozen empty branches', async () => {
    const {assemble, batch, single, head} = await fixture();
    for (const snapshot of [await assemble('main', head, false), await assemble('main', null)]) {
        expect(snapshot.canonicalMessages.map(message => message.content)).toEqual(['pending']);
    }
    expect(batch).not.toHaveBeenCalled();
    expect(single).not.toHaveBeenCalled();
});

it('retains the admitted head if the branch has since advanced', async () => {
    const {assemble, batch, single} = await fixture();
    const snapshot = await assemble('main', 'r0');
    expect(snapshot.canonicalMessages.map(message => message.content)).toEqual(['ask-r0', 'answer-r0', 'pending']);
    expect(batch).not.toHaveBeenCalled();
    expect(single).toHaveBeenCalledOnce();
});

it.each([['missing', /round not found: missing/], ['r2', /lineage cycle at r2/]])('rejects a bad ancestor %s inside a snapshot', async (parent, error) => {
    const {assemble, id, engine, batch, single} = await fixture();
    await engine.writeDocument(id, 'round-r0.json', round('r0', String(parent)));
    await expect(assemble()).rejects.toThrow(error);
    expect(batch).toHaveBeenCalledOnce();
    expect(single).not.toHaveBeenCalled();
});

it('keeps concurrent assemblers on their own branch payload and preserves logical IDs', async () => {
    const {assemble, id, engine, batch, single, head} = await fixture();
    await engine.writeDocument(id, 'round-owned.json', round('owned', 'r0'));
    await engine.updateManifest(id, {branches: {main: head, alternate: head}, branchMeta: {alternate: {
        createdAt: 1, createdFrom: 'edit', forkedFromBranch: 'main', branchRootRoundId: head, roundOverrides: {r1: 'owned'},
    }}});
    const [main, alternate] = await Promise.all([assemble(), assemble('alternate')]);
    expect(main.canonicalMessages[2].content).toBe('ask-r1');
    expect(alternate.canonicalMessages[2].content).toBe('ask-owned');
    expect(batch).toHaveBeenCalledTimes(2);
    expect(single).not.toHaveBeenCalled();
    expect(main.digest).not.toEqual(alternate.digest);
});

it('reads explicit off-branch inputs individually and propagates storage errors without fallback', async () => {
    const {engine, id, log, head, assemble, batch, single} = await fixture();
    await engine.writeDocument(id, 'round-explicit.json', round('explicit'));
    const history = await contextHistory(engine, id, log);
    const read = history.reader('main', head);
    await read(head);
    expect(await read('explicit')).toMatchObject({input: [{content: 'ask-explicit'}]});
    expect(single.mock.calls).toEqual([[id, 'round-explicit.json']]);
    batch.mockRejectedValueOnce(Object.assign(new Error('Storage denied'), {code: 'EACCES'}));
    await expect(assemble()).rejects.toMatchObject({code: 'EACCES'});
    expect(single).toHaveBeenCalledOnce();
});
