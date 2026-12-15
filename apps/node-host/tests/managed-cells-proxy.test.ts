import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {createCellsDriver} from '@nestos/cells-driver';
import type {ApplicationRuntime, ManagedCellsAccess, ProjectRemoteMount} from '@nestos/app-core';
import {ProjectRemoteMountService} from '../../../backend/app-core/src/projects/remote-mounts';
import {managedCellsFixture} from '../../http-app/tests/managed-cells-fixture';
import {CellsIdentities} from '../src/http/cells-identities';
import {ManagedCells} from '../src/http/managed-cells';

const userId = 'alice', serverId = 'managed-node', projectId = 'assigned-alice', serverProjectId = 'alice-native';
const authorized = async () => true;
const cleanup: Array<() => Promise<void>> = [];
let admin: ProjectRemoteMountService, mounts: ProjectRemoteMountService, managed: ManagedCells;
let identities: CellsIdentities, connectionId: string;

async function catalog(access?: ManagedCellsAccess) {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    cleanup.push(() => manager.dispose());
    const driver = createCellsDriver();
    cleanup.push(() => driver.dispose());
    const service = new ProjectRemoteMountService(await manager.openFileSystem('/'), driver,
        async () => {}, async () => {}, undefined, !!access, access);
    cleanup.push(() => service.dispose());
    await service.init();
    return service;
}

async function mapIdentity(mode: 'shared' | 'individual', revision?: string) {
    const expectedRevision = identities.list('admin')[0]?.revision ?? 0;
    await identities.replace({mode, serverId, expectedRevision, users: [{userId, connectionId}]}, new Set([userId]),
        async (id, server) => revision ? {principalId: userId, authorizationRevision: revision}
            : admin.verifyCellsIdentity(id, server), authorized);
}

async function assign(access: 'rw' | 'ro') {
    const projects = {
        remoteMounts: mounts,
        async assignManagedCellsProject(id: string, name: string, roots: ProjectRemoteMount[]) {
            await mounts.bindManagedProject(id, roots);
            return {project: {id}, name};
        },
    } as ApplicationRuntime['projects'];
    await managed.apply({userId, projectId, serverId, serverProjectId, access,
        harnessProfileIds: access === 'rw' ? ['codex'] : []}, async () => projects, authorized);
}

beforeEach(async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nestos-proxy-source-'));
    cleanup.push(() => rm(directory, {recursive: true, force: true}));
    const fixture = await managedCellsFixture(userId);
    cleanup.push(fixture.close);
    admin = await catalog();
    connectionId = await admin.saveConnection({name: 'Managed', endpoint: fixture.endpoint}, 'SHARED_CELLS_TOKEN');
    identities = await CellsIdentities.open(directory);
    await mapIdentity('individual');
    managed = new ManagedCells(identities, async () => [userId], async () => admin);
    mounts = await catalog(managed.forUser(userId, {write() {}, close: async () => {}}));
    await assign('rw');
});
afterEach(async () => {
    vi.restoreAllMocks();
    for (const close of cleanup.splice(0).reverse()) await close();
});

const resolve = () => managed.proxySource(userId, projectId, mounts, 'codex');
const denied = (result: Promise<unknown>) => expect(result).rejects.toMatchObject({code: 'EACCES'});

it('resolves the enrolled dedicated principal and the remote project through the managed root', async () => {
    const source = await resolve();
    expect(source).toMatchObject({serverId, projectId: serverProjectId, revision: 1, principalId: userId,
        authorizationRevision: 'a'.repeat(64), endpoint: admin.connection(connectionId).endpoint});
    await expect(source.verify()).resolves.toBeUndefined();
    await expect(source.credential()).resolves.toEqual('SHARED_CELLS_TOKEN');
});

it('rejects another profile, user or project before remote inspection or credential resolution', async () => {
    const inspect = vi.spyOn(admin, 'readManagedProject'), secret = vi.spyOn(admin, 'managedCredential');
    await denied(managed.proxySource(userId, projectId, mounts, 'claude'));
    await denied(managed.proxySource('bob', projectId, mounts, 'codex'));
    await denied(managed.proxySource(userId, 'other', mounts, 'codex'));
    expect(inspect).not.toHaveBeenCalled();
    expect(secret).not.toHaveBeenCalled();
});

it('rejects a substituted project, principal or changed revision on authoritative read', async () => {
    const actual = await admin.readManagedProject(connectionId, serverId, serverProjectId);
    const read = vi.spyOn(admin, 'readManagedProject');
    for (const changed of [{id: 'bob-native'}, {revision: 2}, {authorization: {...actual.project.authorization!, principalId: 'bob'}},
        {authorization: {...actual.project.authorization!, revision: 'b'.repeat(64)}}]) {
        read.mockResolvedValueOnce({...actual, project: {...actual.project, ...changed}});
        await denied(resolve());
    }
});

it.each(['shared', 'revision'] as const)('invalidates both existing and new sources after %s mapping changes', async change => {
    const source = await resolve();
    const close=vi.fn(),stop=source.watch(close);
    if (change === 'shared') await mapIdentity('shared');
    else await mapIdentity('individual', 'b'.repeat(64));
    await vi.waitFor(()=>expect(close).toHaveBeenCalled());
    stop();
    await denied(source.verify());
    await denied(resolve());
});

it('checks the live mount again when session access shrinks or the project is revoked', async () => {
    const initial = await resolve();
    const close=vi.fn(),stop=initial.watch(close);
    await assign('ro');
    await vi.waitFor(()=>expect(close).toHaveBeenCalled());
    stop();
    await denied(initial.verify());
    await denied(resolve());
    await assign('rw');
    const replacement = await resolve();
    await mounts.revokeManagedProject(projectId);
    await denied(replacement.verify());
    await denied(resolve());
});

it('never revives a revoked binding when the same principal and authorization are re-enrolled', async () => {
    const source = await resolve();
    const original = identities.mapping(userId, serverId);
    await identities.replace({mode: 'individual', serverId, expectedRevision: 1, users: []},
        new Set([userId]), admin.verifyCellsIdentity.bind(admin), authorized);
    await denied(source.verify());
    await mapIdentity('individual');
    expect(identities.mapping(userId, serverId).bindingId).not.toEqual(original.bindingId);
    await denied(source.verify());
    await denied(resolve());
});

it('invalidates an open proxy on credential reference rotation at the same endpoint', async () => {
    const source = await resolve();
    const first = admin.connection(connectionId);
    connectionId = await admin.saveConnection({name: 'Replacement', endpoint: first.endpoint}, 'SHARED_CELLS_TOKEN');
    expect(admin.connection(connectionId).credentialRef).not.toEqual(first.credentialRef);
    await mapIdentity('individual');
    await denied(source.verify());
});

it('requires a dedicated non-anonymous connection even when a native profile is omitted', async () => {
    await assign('ro');
    const connection = admin.connection(connectionId);
    vi.spyOn(admin, 'managedConnection').mockReturnValueOnce({...connection, anonymous: true});
    await denied(managed.proxySource(userId, projectId, mounts));
    await mapIdentity('shared');
    await denied(managed.proxySource(userId, projectId, mounts));
});
