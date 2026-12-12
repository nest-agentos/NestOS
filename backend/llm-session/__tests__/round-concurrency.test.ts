import {expect, it, vi} from 'vitest';
import {RoundLog} from '../src/persistence/round-log';
import type {ISessionRepository} from '../src/persistence/types';
import type {RoundManifest, PersistedRound} from '../src/persistence/round-types';
import {BranchService} from '../src/session/branch-service';
import type {SessionRegistry} from '../src/session/session-registry';

function round(id: string, historyParentIds: string[] = []): PersistedRound {
    return {id, historyParentIds, sessionId: 's', input: [{role: 'user', content: id}], output: [],
        createdAt: Number(id.slice(1)) || 0, executions: [], status: 'completed', origin: 'user'};
}

function fixture(n = 0) {
    const children = Array.from({length: n}, (_, i) => 'r' + (n - i));
    const docs = new Map<string, string>([['round-base.json', JSON.stringify(round('base'))]]);
    for (const id of children) docs.set('round-' + id + '.json', JSON.stringify(round(id, ['base'])));
    const manifest: RoundManifest = {schemaVersion: 3, rootRoundId: 'base', currentBranch: 'main',
        currentHead: children[0] ?? 'base', branches: {main: children[0] ?? 'base'}, children: {base: children}, branchMeta: {}};
    let live = 0, peak = 0;
    const getManifest = vi.fn(async () => structuredClone(manifest));
    const readDocument = vi.fn(async (_s: string, name: string) => {
        peak = Math.max(++live, peak);
        await Promise.resolve();
        live--;
        return docs.get(name) ?? null;
    });
    const engine = {getManifest, readDocument, updateManifest: async (_s: string, m: RoundManifest) => Object.assign(manifest, structuredClone(m)),
        writeDocument: async (_s: string, name: string, body: string) => docs.set(name, body)} as unknown as ISessionRepository;
    const registry = {engine, ensureBound: () => ({sessionId: 's', state: {findSessionById: () => ({persistedNodeId: 'r1'})}})};
    return {service: new BranchService(registry as unknown as SessionRegistry), manifest, docs, readDocument, getManifest,
        peak: () => peak, open: () => new RoundLog(engine, 's')};
}

it('projects 2000 siblings in chronological order with one manifest and one bounded read per record', async () => {
    const f = fixture(2000);
    const rows = await f.service.getSiblings('r1');
    expect(rows).toHaveLength(2000);
    expect(rows[0]).toMatchObject({content: 'r1', siblingIndex: 0, siblingCount: 2000});
    expect(rows.at(-1)?.content).toBe('r2000');
    expect(f.getManifest).toHaveBeenCalledTimes(1);
    expect(f.readDocument).toHaveBeenCalledTimes(2000);
    expect(f.peak()).toBe(16);
});

it('walks shared branch trees without rereading their common history', async () => {
    const f = fixture(1000);
    for (const id of f.manifest.children.base) f.manifest.branches[id] = id;
    const tree = await f.service.getBranchTree();
    expect(tree.memberOfBranches).toHaveLength(1001);
    expect(tree.children[0]).toMatchObject({isOnActivePath: true, memberOfBranches: ['main', 'r1000']});
    expect(f.getManifest).toHaveBeenCalledTimes(1);
    expect(f.readDocument).toHaveBeenCalledTimes(1001);
    expect(f.peak()).toBe(16);
});

it('serializes competing execution associations and rejects concurrent duplicate assistant output', async () => {
    const f = fixture();
    await Promise.all(Array.from({length: 100}, (_, i) => f.open().attachExecution('base', {role: 'background', taskId: String(i)})));
    const writes = await Promise.allSettled(['first', 'second'].map(content =>
        f.open().setAssistantInRound('base', {assistantMessages: [{role: 'assistant', content}]})));
    expect(writes[0].status).toBe('fulfilled');
    expect(writes[1]).toMatchObject({status: 'rejected', reason: {code: 'ROUND_ALREADY_COMPLETED'}});
    const saved = await f.open().readRound('base');
    expect(saved?.executions).toHaveLength(100);
    expect(saved?.output[0].content).toBe('first');
});

it('retains concurrent branch creation and uses the requested branch for default context modes', async () => {
    const f = fixture();
    await Promise.all(Array.from({length: 64}, (_, i) => f.open().refs().create('b' + i, 'base')));
    expect(Object.keys(f.manifest.branches)).toHaveLength(65);
    f.manifest.branchMeta.b1 = {createdAt: 1, createdFrom: 'manual', forkedFromBranch: 'main', branchRootRoundId: 'base',
        roundOverrides: {base: 'alt'}};
    f.docs.set('round-alt.json', JSON.stringify({...round('alt'), defaultContextMode: 'exclude'}));
    f.getManifest.mockClear();
    expect(await f.open().getRoundContextModes('b1', ['base', 'base'])).toEqual({base: 'exclude'});
    expect(f.getManifest).toHaveBeenCalledTimes(1);
});

it('respects branch-specific soft deletes and reads a shared override once', async () => {
    const f = fixture(1);
    const log = f.open();
    await log.branchAfterRound('r1', 'variant');
    await log.deleteRound('base');
    f.readDocument.mockClear();
    const tree = await f.service.getBranchTree();
    expect(tree.memberOfBranches).toEqual(['main']);
    expect(tree.isOnActivePath).toBe(false);
    expect(tree.children[0].memberOfBranches).toEqual(['main', 'variant']);
    expect(f.readDocument).toHaveBeenCalledTimes(3);
});

it('invalidates cached history after an in-place edit through another RoundLog', async () => {
    const f = fixture();
    const reader = f.open(), writer = f.open();
    await reader.fold('main');
    await reader.fold('main');
    expect(f.readDocument).toHaveBeenCalledTimes(1);
    await writer.setAssistantInRound('base', {assistantMessages: [{role: 'assistant', content: 'fresh'}]});
    expect((await reader.fold('main')).map(message => message.content)).toEqual(['base', 'fresh']);
});
