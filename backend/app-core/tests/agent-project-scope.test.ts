import {getLogger, sha256HexSync} from '@nestos/common';
import {it, expect, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {agentProjectScopes, validateAgentProjectScope} from '../src/configuration/agent-project-scope';

it('defaults old Agents to all projects and rejects empty or malformed selected scopes', () => {
    expect(validateAgentProjectScope({kind: 'all'})).toEqual({kind: 'all'});
    for (const value of [{kind: 'selected', projectIds: []}, {kind: 'selected', projectIds: ['']}, {kind: 'unknown'}, null])
        expect(() => validateAgentProjectScope(value)).toThrow();
});
it('persists immutable project identities, retains history access and rechecks revoked execution', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    let name = 'Before';
    const projects = {get: vi.fn(async (id: string) => ({name, project: {id}}))};
    const scopes = agentProjectScopes(manager, projects as never);
    try {
        expect(await scopes.read(['old'])).toEqual({old: {kind: 'all'}});
        await expect(scopes.assert('old', 'a')).resolves.toBeUndefined();
        await scopes.save('agent', {kind: 'selected', projectIds: ['a', 'a']}); name = 'Renamed';
        expect(await scopes.read(['agent'])).toEqual({agent: {kind: 'selected', projectIds: ['a']}});
        await expect(scopes.assert('agent', 'a')).resolves.toBeUndefined();
        await expect(scopes.assert('agent', 'b')).rejects.toMatchObject({code: 'AGENT_PROJECT_SCOPE_DENIED'});
        await expect(scopes.assert('agent')).rejects.toMatchObject({code: 'AGENT_PROJECT_SCOPE_DENIED'});
        await scopes.save('agent', {kind: 'selected', projectIds: ['b']});
        await expect(scopes.assert('agent', 'a')).rejects.toMatchObject({code: 'AGENT_PROJECT_SCOPE_DENIED'});
        expect(await scopes.read(['agent'])).toHaveProperty('agent');
        await scopes.save('agent', {kind: 'all'}); await expect(scopes.assert('agent', 'a')).resolves.toBeUndefined();
    } finally {await manager.dispose();}
});
it('fails closed on unreadable policy and never accepts an unknown project', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const store = agentProjectScopes(manager, {get: async () => {throw Object.assign(new Error('Unavailable'), {code: 'ENOENT'});}});
    try {
        await expect(store.save('agent', {kind: 'selected', projectIds: ['missing']})).rejects.toMatchObject({code: 'ENOENT'});
        expect(await store.read(['agent'])).toEqual({agent: {kind: 'all'}});
    } finally {await manager.dispose();}
});

it('publishes changes only after persistence and reports classified denial without content', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const scopes = agentProjectScopes(manager, {get: async () => ({})} as never), changed = vi.fn();
    const stop = scopes.subscribe(changed);
    try {
        await scopes.save('a', {kind: 'all'}); expect(changed).toHaveBeenCalledOnce();
        const fs = await manager.openFileSystem('/etc');
        await fs.driver.writeContent(`/agent-project-scopes/${sha256HexSync('a')}.json`, 'PRIVATE-CORRUPT-BODY');
        await expect(scopes.assert('a', 'p', 'session-correlation')).rejects.toThrow();
        const logs = getLogger().query({modules: ['agent-project-scope']}), serialized = JSON.stringify(logs);
        expect(serialized).toContain('AGENT_PROJECT_SCOPE_READ_FAILED');
        expect(serialized).toContain('session-correlation'); expect(serialized).toContain('durationMs');
        expect(serialized).not.toContain('PRIVATE-CORRUPT-BODY');
    } finally {stop(); await manager.dispose(); getLogger().clear();}
});

it('waits for prior changes to the same Agent without blocking other reads, writes or admission', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    let resume!: () => void;
    const gate = new Promise<void>(resolve => {resume = resolve;});
    const get = vi.fn(async (id: string) => {if (id === 'slow') await gate; return {};});
    const scopes = agentProjectScopes(manager, {get} as never);
    const first = scopes.save('a', {kind: 'selected', projectIds: ['slow']});
    const second = scopes.save('a', {kind: 'selected', projectIds: ['final']});
    const read = scopes.read(['a', 'a']), seen = vi.fn();
    void read.then(seen);
    try {
        await scopes.save('b', {kind: 'selected', projectIds: ['quick', 'quick']});
        await scopes.assert('b', 'quick');
        await expect(scopes.assert('b', 'slow')).rejects.toMatchObject({code: 'AGENT_PROJECT_SCOPE_DENIED'});
        expect(seen).not.toHaveBeenCalled();
        expect(get.mock.calls.map(([id]) => id)).toEqual(['slow', 'quick']);
        resume();
        await Promise.all([first, second]);
        expect(await read).toEqual({a: {kind: 'selected', projectIds: ['final']}});
        await expect(scopes.assert('a', 'slow')).rejects.toMatchObject({code: 'AGENT_PROJECT_SCOPE_DENIED'});
    } finally {resume(); await Promise.allSettled([first, second, read]); await manager.dispose();}
});

it('shares the first directory creation across 100 Agents and reads each distinct policy once', async () => {
    const backend = new MemoryBackend(), {manager} = await createVFS({rootBackend: backend});
    const mkdir = vi.spyOn(backend, 'mkdir');
    const scopes = agentProjectScopes(manager, {get: async () => ({})} as never);
    const ids = Array.from({length: 100}, (_, i) => 'agent-' + i);
    try {
        await Promise.all(ids.map(id => scopes.save(id, {kind: 'selected', projectIds: [id]})));
        expect(mkdir.mock.calls.filter(([path]) => path.endsWith('/agent-project-scopes'))).toHaveLength(1);
        const read = vi.spyOn(backend, 'read');
        const result = await scopes.read([...ids, ...ids]);
        expect(read).toHaveBeenCalledTimes(ids.length);
        for (const id of ids) expect(result[id]).toEqual({kind: 'selected', projectIds: [id]});
    } finally {await manager.dispose();}
});

it('retains the last persisted restriction on failed updates and accepts later writes on the same key', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const get = vi.fn(async (id: string) => {
        if (id === 'missing') throw Object.assign(new Error('Unavailable'), {code: 'ENOENT'});
        return {};
    });
    const scopes = agentProjectScopes(manager, {get} as never), changed = vi.fn(), stop = scopes.subscribe(changed);
    try {
        await scopes.save('a', {kind: 'selected', projectIds: ['allowed']});
        const rejected = scopes.save('a', {kind: 'selected', projectIds: ['missing']});
        const decision = scopes.assert('a', 'missing');
        await expect(rejected).rejects.toMatchObject({code: 'ENOENT'});
        await expect(decision).rejects.toMatchObject({code: 'AGENT_PROJECT_SCOPE_DENIED'});
        expect(changed).toHaveBeenCalledOnce();
        await scopes.save('a', {kind: 'all'});
        await scopes.assert('a', 'another');
        expect(changed).toHaveBeenCalledTimes(2);
    } finally {stop(); await manager.dispose();}
});
