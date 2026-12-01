import {expect, it, vi} from 'vitest';
import {mkdtemp, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {UserModulePermissions} from '../../node-host/src/storage/user-module-permissions';
import {managedUserChannel} from '../../node-host/src/http/channel';
import type {AuditEvent} from '../../node-host/src/logging/audit-log';

it('persists an explicit tool list and rechecks current permissions before dispatch', async () => {
    const f = await fixture();
    try {
        const gate = f.permissions.forUser('alice'), initial = f.permissions.read('alice');
        expect(gate.allows('tools.use', 'example.write')).toBe(true);
        expect(gate.allows('superadmin.view')).toBe(false);
        expect(gate.allows('superadmin.operate')).toBe(false);
        expect(f.permissions.forUser('admin').allows('superadmin.view')).toBe(true);
        expect(f.permissions.forUser('admin').allows('superadmin.operate')).toBe(true);
        await f.permissions.save({...change(initial), allowedToolIds: ['example.read']}, async () => true);
        expect(gate.allows('tools.use', 'example.read')).toBe(true);
        expect(() => gate.require('tools.use', 'example.write')).toThrow('tools.use');
        expect(f.audit).toContainEqual(expect.objectContaining({userId: 'alice', operation: 'tools.use',
            stage: 'authorize', code: 'MODULE_ACCESS_DENIED'}));
        const restarted = await UserModulePermissions.open(f.directory, {write: () => {}, close: async () => {}});
        expect(restarted.read('alice')).toMatchObject({revision: 1, allowedToolIds: ['example.read']});
        expect((await stat(path.join(f.directory, 'user-modules.json'))).mode & 0o777).toBe(0o600);
        const admin = restarted.read('admin');
        await expect(restarted.save({...change(admin), active: false}, async () => true)).rejects.toThrow('remain active');
        await expect(restarted.save({...change(admin), actions: {...admin.actions, 'superadmin.view': false}}, async () => true)).rejects.toThrow('superadmin');
        await expect(restarted.save({...change(admin), actions: {...admin.actions, 'superadmin.operate': false}}, async () => true)).rejects.toThrow('superadmin');
    } finally {await f.close();}
});

it('normalizes legacy user-modules.json files and serializes concurrent changes', async () => {
    const f = await fixture();
    try {
        const legacyFile = path.join(f.directory, 'user-modules.json');
        await writeFile(legacyFile, JSON.stringify({
            version: 1,
            users: [{
                userId: 'alice',
                revision: 2,
                active: true,
                allowedToolIds: null,
                actions: {
                    'agents.execute': true,
                    'flows.execute': true,
                    'models.use': true,
                    'tools.use': true,
                    'dream.execute': true,
                    'channel.use': true,
                    'ssh.view': true,
                    'ssh.configure': true,
                    'ssh.execute': true,
                },
            }],
        }), {mode: 0o600});
        const reopened = await UserModulePermissions.open(f.directory, {write: () => {}, close: async () => {}});
        const alice = reopened.read('alice');
        expect(alice.revision).toBe(2);
        expect(alice.actions['superadmin.view']).toBe(false);
        expect(alice.actions['superadmin.operate']).toBe(false);
        expect(reopened.forUser('alice').revision()).toBe(2);
        const grant = reopened.save({...change(alice), actions: {...alice.actions, 'superadmin.view': true}}, async () => true);
        const stale = reopened.save({...change(alice), actions: {...alice.actions, 'superadmin.operate': true}}, async () => true);
        await expect(grant).resolves.toMatchObject({revision: 3});
        await expect(stale).rejects.toThrow('changed');
    } finally {await f.close();}
});

it('stops an active Channel when permission changes and reopens it only when allowed', async () => {
    const f = await fixture();
    const first = {start: vi.fn(async () => {}), close: vi.fn(async () => {}), handle: vi.fn(async () => {})};
    const next = {start: vi.fn(async () => {}), close: vi.fn(async () => {}), handle: vi.fn(async () => {})};
    const open = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(next);
    const channel = managedUserChannel(open, f.permissions.forUser('alice'), error => {throw error;});
    try {
        await channel.start();
        expect(first.start).toHaveBeenCalledOnce();
        const initial = f.permissions.read('alice');
        await f.permissions.save({...change(initial), actions: {...initial.actions, 'channel.use': false}}, async () => true);
        await channel.start();
        expect(first.close).toHaveBeenCalledOnce();
        expect(open).toHaveBeenCalledOnce();
        await expect(channel.handle({} as never, {} as never)).rejects.toThrow('channel.use');
        await f.permissions.save({...change(f.permissions.read('alice')), actions: initial.actions}, async () => true);
        await channel.start();
        expect(open).toHaveBeenCalledTimes(2);
        expect(next.start).toHaveBeenCalledOnce();
    } finally {await channel.close(); await f.close();}
});

function change(policy: ReturnType<UserModulePermissions['read']>) {
    const {revision, ...values} = policy;
    return {...values, expectedRevision: revision};
}

async function fixture() {
    const directory = await mkdtemp(path.join(tmpdir(), 'nestos-user-modules-')), audit: AuditEvent[] = [];
    const permissions = await UserModulePermissions.open(directory, {write: event => audit.push(event), close: async () => {}});
    return {directory, permissions, audit, close: () => rm(directory, {recursive: true, force: true})};
}
