// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { t } from '@nestos/common';
import type { ApplicationBackend } from '@nestos/app-contracts/services';
import type { PendingConfirmationRecord, SuperadminOverview, SuperadminPort } from '@nestos/app-contracts/superadmin';
import { SuperadminWorkspace } from '../src/superadmin/SuperadminWorkspace';

let workspace: SuperadminWorkspace | undefined;
afterEach(async () => {
    await workspace?.destroy();
    workspace = undefined;
    document.body.replaceChildren();
});

function createContainers() {
    const sidebar = document.createElement('div');
    const editor = document.createElement('div');
    document.body.append(sidebar, editor);
    return { sidebar, editor };
}

function makeConfirmation(status: PendingConfirmationRecord['status'] = 'pending'): PendingConfirmationRecord {
    return {
        requestId: 'req-1',
        operationId: 'op-1',
        action: 'schedule.pause',
        initiatorId: 'admin',
        summary: 'Pause API analysis',
        impact: 'Pause schedule sched-1',
        digest: 'sha256',
        authorizationRevision: 1,
        isBatch: false,
        items: [{
            operationId: 'op-1',
            target: { kind: 'schedule', scope: 'user:admin', id: 'sched-1' },
            expectedRevisions: { controlRevision: 1, authorizationRevision: 1 },
            status: 'pending',
        }],
        params: {},
        status,
        createdAt: 1000,
        expiresAt: Date.now() + 60_000,
    };
}

it('loads overview once, supports multi-session CRUD, view switching, and confirmation cards', async () => {
    const { sidebar, editor } = createContainers();
    const sessions = [
        { sessionId: 'sa-1', ownerId: 'admin', title: 'Initial SA', createdAt: 100, updatedAt: 200, lastResponseAt: 200, isDraft: false },
    ];
    let pending = [makeConfirmation('pending')];

    const overview: SuperadminPort['overview'] = vi.fn(async (): Promise<SuperadminOverview> => ({
        capabilities: { canView: true, canOperate: true, isAdmin: true, authorizationRevision: 1 },
        health: { ready: true, mode: 'multi-user', version: '20261201-abcd', uptimeMs: 500 },
        sessions: [...sessions],
        resources: {
            items: [{
                ref: { kind: 'project', scope: 'local:admin', id: 'local' },
                title: 'Local',
                source: 'local',
                status: 'ready',
                availableActions: ['session.create', 'schedule.create'],
            }],
            totalCount: 1,
            countExact: true,
            scanned: 1,
            complete: true,
            authorizationRevision: 1,
        },
        schedules: [{
            scheduleId: 'sched-1',
            ownerId: 'admin',
            title: 'Daily x1',
            status: 'active',
            controlRevision: 1,
            authorizationRevision: 1,
            target: { kind: 'project', scope: 'cells:srv', id: 'x1' },
            trigger: { kind: 'once', runAtUtc: new Date(Date.now() + 60_000).toISOString() },
            unattended: true,
            readonlyIsolated: true,
            executionTimeoutMs: 60_000,
            runCount: 0,
            consecutiveSkips: 0,
            createdAt: 100,
            updatedAt: 100,
        }],
        recentRuns: [],
        pendingConfirmations: [...pending],
    }));

    const superadmin: SuperadminPort = {
        capabilities: vi.fn(async () => ({ canView: true, canOperate: true, isAdmin: true, authorizationRevision: 1 })),
        overview,
        listResources: vi.fn(async () => ({ items: [], totalCount: 0, countExact: true, scanned: 0, complete: true, authorizationRevision: 1 })),
        inspectResource: vi.fn(),
        readProjectFile: vi.fn(),
        proposeAction: vi.fn(),
        proposeBatchAction: vi.fn(),
        confirmAction: vi.fn(async () => {
            pending = [makeConfirmation('confirmed')];
            return {
                requestId: 'req-1',
                operationId: 'op-1',
                action: 'schedule.pause',
                status: 'succeeded',
                confirmedBy: 'admin',
                confirmedAt: Date.now(),
                items: [{ ...pending[0].items[0], status: 'succeeded' }],
            };
        }),
        rejectAction: vi.fn(async () => makeConfirmation('rejected')),
        getConfirmation: vi.fn(async () => pending[0]),
        listConfirmations: vi.fn(async () => pending),
        getOperationReceipt: vi.fn(),
        listSchedules: vi.fn(async () => []),
        getSchedule: vi.fn(),
        listRuns: vi.fn(async () => ({ items: [], totalCount: 0, countExact: true, scanned: 0, complete: true, authorizationRevision: 1 })),
        getRun: vi.fn(),
        listSessions: vi.fn(async () => [...sessions]),
        createSessionDraft: vi.fn(async input => {
            const created = { sessionId: input?.sessionId ?? 'sa-new', ownerId: 'admin', title: 'Superadmin', createdAt: 200, updatedAt: 200, isDraft: true };
            sessions.unshift(created);
            return created;
        }),
        openSession: vi.fn(),
        renameSession: vi.fn(async (id, title) => {
            const row = sessions.find(s => s.sessionId === id)!;
            row.title = title;
            return row;
        }),
        deleteSession: vi.fn(async id => {
            const idx = sessions.findIndex(s => s.sessionId === id);
            if (idx >= 0) sessions.splice(idx, 1);
        }),
        onChange: vi.fn(() => () => {}),
    };

    const backend = {
        openSessionView: vi.fn(async () => ({
            manifest: { id: 'sa-1', title: 'Initial SA', currentBranch: 'main' },
            context: { fs: { capabilities: { readonly: false }, driver: {}, meta: {}, capabilitiesAt: async () => ({ readonly: false }) }, cwd: '/', sessionId: 'sa-1' },
            activate: async () => ({}),
            dispose: async () => {},
        })),
    } as unknown as ApplicationBackend;

    const createChatEditor = vi.fn(async () => ({ destroy: async () => {} } as never));
    workspace = new SuperadminWorkspace({ sidebar, editor, superadmin, backend, createChatEditor });
    await workspace.start();

    expect(overview).toHaveBeenCalledTimes(1);
    expect(sidebar.textContent).toContain('Initial SA');
    expect([...sidebar.querySelectorAll('time')].map(time => time.dateTime)).toEqual([
        new Date(200).toISOString(), new Date(100).toISOString(),
    ]);
    expect(editor.textContent).toContain('Pause API analysis');

    // Confirm pending card
    editor.querySelector<HTMLButtonElement>('[data-confirm-approve="req-1"]')!.click();
    await vi.waitFor(() => expect(superadmin.confirmAction).toHaveBeenCalledWith({requestId: 'req-1', expectedDigest: makeConfirmation('pending').digest, expectedAuthorizationRevision: 1}));

    // Create new session with stable ID
    sidebar.querySelector<HTMLButtonElement>('[data-sa-new-session]')!.click();
    await vi.waitFor(() => expect(superadmin.createSessionDraft).toHaveBeenCalled());
    expect(sessions.length).toBe(2);

    // Rename & delete the newly created session
    vi.spyOn(globalThis, 'prompt').mockReturnValue('Renamed SA');
    await vi.waitFor(() => expect(sidebar.querySelector(`[data-sa-rename-session="${sessions[0].sessionId}"]`)).not.toBeNull());
    sidebar.querySelector<HTMLButtonElement>(`[data-sa-rename-session="${sessions[0].sessionId}"]`)!.click();
    await vi.waitFor(() => expect(superadmin.renameSession).toHaveBeenCalledWith(sessions[0].sessionId, 'Renamed SA'));
    await vi.waitFor(() => expect(sidebar.querySelector(`[data-sa-delete-session="${sessions[0].sessionId}"]`)).not.toBeNull());
    sidebar.querySelector<HTMLButtonElement>(`[data-sa-delete-session="${sessions[0].sessionId}"]`)!.click();
    await vi.waitFor(() => expect(superadmin.deleteSession).toHaveBeenCalled());
    expect(sessions.length).toBe(1);

    // Switch to resources & schedules tabs
    sidebar.querySelector<HTMLButtonElement>('[data-sa-tab="resources"]')!.click();
    await vi.waitFor(() => expect(editor.textContent).toContain('Local'));
    sidebar.querySelector<HTMLButtonElement>('[data-sa-tab="schedules"]')!.click();
    await vi.waitFor(() => expect(editor.textContent).toContain('Daily x1'));
});

it('shows clear denied view when user lacks superadmin.view permission', async () => {
    const { sidebar, editor } = createContainers();
    const superadmin = {
        overview: vi.fn(async () => {
            throw Object.assign(new Error('Missing superadmin.view permission'), { remoteCode: 'SUPERADMIN_PERMISSION_DENIED' });
        }),
    } as unknown as SuperadminPort;

    workspace = new SuperadminWorkspace({
        sidebar,
        editor,
        superadmin,
        backend: {} as ApplicationBackend,
    });
    await workspace.start();
    expect(editor.textContent).toContain(t('superadmin.denied'));
});

it.each(['missing from overview', 'deleted after overview', 'deleted before activation'] as const)(
    'returns to the Superadmin home when the session is %s', async scenario => {
        const {sidebar, editor} = createContainers();
        const missing = Object.assign(new Error('Session not found'), {code: 'ENOENT'}), dispose = vi.fn(async () => {});
        const sessions = scenario === 'missing from overview' ? [] : [
            {sessionId: 'gone', title: 'Deleted', ownerId: 'admin', createdAt: 100, updatedAt: 100},
        ];
        const superadmin = {overview: async () => ({
            capabilities: {canView: true}, health: {mode: 'dev'}, sessions, pendingConfirmations: [],
            resources: {items: []},
        }), onChange: () => () => {}} as unknown as SuperadminPort;
        const openSessionView = vi.fn(async () => {
            if (scenario !== 'deleted before activation') throw missing;
            return {context: {fs: {capabilities: {}, driver: {}, meta: {}}}, activate: async () => {throw missing;}, dispose};
        });
        const missingSession = vi.fn(), selected = vi.fn();
        workspace = new SuperadminWorkspace({sidebar, editor, superadmin, missingSession, selected,
            backend: {openSessionView} as unknown as ApplicationBackend, createChatEditor: vi.fn()});
        if (scenario === 'deleted after overview') {
            await workspace.start('resources');
            selected.mockClear();
            await workspace.openResource('gone');
        } else await workspace.start('gone');

        expect(workspace.getActiveResourceId()).toBeNull();
        expect(missingSession).toHaveBeenCalledExactlyOnceWith('gone');
        expect(selected).not.toHaveBeenCalled();
        expect(sidebar.querySelector('[role=alert]')?.textContent).toBe(t('superadmin.session.missing'));
        expect(sidebar.querySelector('[data-sa-new-session]')).not.toBeNull();
        expect(sidebar.querySelector('[data-sa-open-session="gone"]')).toBeNull();
        expect(openSessionView).toHaveBeenCalledTimes(scenario === 'missing from overview' ? 0 : 1);
        expect(dispose).toHaveBeenCalledTimes(scenario === 'deleted before activation' ? 1 : 0);
    },
);

it('captures the active superadmin route and restores it during view recovery', async () => {
    const { sidebar, editor } = createContainers();
    const sessions = [
        { sessionId: 'sa-1', ownerId: 'admin', title: 'One', createdAt: 1, updatedAt: 1, lastResponseAt: 1, isDraft: false },
        { sessionId: 'sa-2', ownerId: 'admin', title: 'Two', createdAt: 2, updatedAt: 2, lastResponseAt: 2, isDraft: false },
    ];
    const overview = vi.fn(async (): Promise<SuperadminOverview> => ({
        capabilities: { canView: true, canOperate: true, isAdmin: true, authorizationRevision: 1 },
        health: { ready: true, mode: 'multi-user', version: 'v', uptimeMs: 1 },
        sessions: [...sessions],
        resources: { items: [], totalCount: 0, countExact: true, scanned: 0, complete: true, authorizationRevision: 1 },
        schedules: [], recentRuns: [], pendingConfirmations: [],
    }));
    const superadmin = { overview, listSessions: vi.fn(async () => [...sessions]), onChange: vi.fn(() => () => {}) } as unknown as SuperadminPort;
    const backend = { openSessionView: vi.fn(async () => ({
        manifest: { id: 'sa-1', title: 'One', currentBranch: 'main' },
        context: { fs: { capabilities: { readonly: false }, driver: {}, meta: {}, capabilitiesAt: async () => ({ readonly: false }) }, cwd: '/', sessionId: 'sa-1' },
        activate: async () => ({}), dispose: async () => {},
    })) } as unknown as ApplicationBackend;
    workspace = new SuperadminWorkspace({ sidebar, editor, superadmin, backend, createChatEditor: vi.fn(async () => ({ destroy: async () => {} } as never)) });
    await workspace.start();
    await workspace.openResource('sa-2');
    expect(workspace.captureRecovery()).toEqual({ tab: 'sessions', sessionId: 'sa-2' });

    const open = vi.spyOn(workspace, 'openResource').mockResolvedValue(undefined);
    workspace.restoreRecovery({ tab: 'sessions', sessionId: 'sa-2' });
    expect(open).toHaveBeenCalledWith('sa-2');
    open.mockClear();
    workspace.restoreRecovery({ tab: 'resources', sessionId: 'sa-2' });
    expect(open).toHaveBeenCalledWith('resources');
    open.mockClear();
    workspace.restoreRecovery(undefined);
    expect(open).not.toHaveBeenCalled();
});
