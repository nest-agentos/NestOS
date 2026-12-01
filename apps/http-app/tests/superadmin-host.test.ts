import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
    createMultiUserSuperadminHostPort,
    SuperadminScheduleIndex,
} from '../../node-host/src/http/superadmin-host';
import { UserModulePermissions } from '../../node-host/src/storage/user-module-permissions';
import type { AuditEvent } from '../../node-host/src/logging/audit-log';

it('persists private superadmin schedule recovery index and wakes only users with pending work', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'nestos-sa-idx-'));
    try {
        const index = await SuperadminScheduleIndex.open(dir);
        await index.update('alice', 2, 1);
        await index.update('bob', 0, 0);
        await index.update('charlie', 0, 1);
        expect(index.usersToRecover().sort()).toEqual(['alice', 'charlie']);

        const reopened = await SuperadminScheduleIndex.open(dir);
        expect(reopened.usersToRecover().sort()).toEqual(['alice', 'charlie']);
        expect((await stat(path.join(dir, 'superadmin-schedule-index.json'))).mode & 0o777).toBe(0o600);

        await reopened.update('alice', 0, 0);
        expect(reopened.usersToRecover()).toEqual(['charlie']);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

it('isolates multi-user superadmin host port views by role and permission gate', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'nestos-sa-host-'));
    const audit: AuditEvent[] = [];
    try {
        const modules = await UserModulePermissions.open(dir, { write: event => audit.push(event), close: async () => {} });
        const aliceGate = modules.forUser('alice');
        const adminGate = modules.forUser('admin');

        const alicePort = createMultiUserSuperadminHostPort({
            userId: 'alice',
            auditFile: path.join(dir, 'audit.jsonl'),
            enrolledUsers: async () => ['admin', 'alice', 'bob'],
            modules,
            gate: aliceGate,
        });
        const adminPort = createMultiUserSuperadminHostPort({
            userId: 'admin',
            auditFile: path.join(dir, 'audit.jsonl'),
            enrolledUsers: async () => ['admin', 'alice', 'bob'],
            modules,
            gate: adminGate,
        });

        expect(alicePort.allows('superadmin.view')).toBe(false);
        expect(alicePort.allows('superadmin.operate')).toBe(false);
        expect(adminPort.allows('superadmin.view')).toBe(true);
        expect(adminPort.allows('superadmin.operate')).toBe(true);

        // Even if alice is granted view, listAccounts only returns alice (no cross-user leak)
        const alicePolicy = modules.read('alice');
        await modules.save({
            ...alicePolicy,
            expectedRevision: alicePolicy.revision,
            actions: { ...alicePolicy.actions, 'superadmin.view': true },
        }, async () => true);

        expect(alicePort.allows('superadmin.view')).toBe(true);
        expect(alicePort.allows('superadmin.operate')).toBe(false);
        expect((await alicePort.listAccounts!()).map(a => a.userId)).toEqual(['alice']);
        expect((await adminPort.listAccounts!()).map(a => a.userId)).toEqual(['admin', 'alice', 'bob']);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
