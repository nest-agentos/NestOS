// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { t } from '@nestos/common';
import type { ApplicationBackend } from '@nestos/app-contracts/services';
import type { PendingConfirmationRecord, SuperadminOverview, SuperadminPort, SuperadminSessionSummary } from '@nestos/app-contracts/superadmin';
import { SuperadminWorkspace } from '../src/superadmin/SuperadminWorkspace';
import {SuperadminNavigation} from '../src/superadmin/navigation';
import {WorkbenchWindows} from '../src/workbench/windows';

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

function fakeManagementSession(manifest: {id: string; title: string; currentBranch: string}, confirmations: PendingConfirmationRecord[] = []) {
    const context = {fs: {capabilities: {readonly: false}, driver: {}, meta: {}, capabilitiesAt: async () => ({readonly: false})}};
    return {view: {manifest, context, dispose: async () => {}}, initial: {sessionId: manifest.id, manifest}, confirmations};
}

it('signals committed history once for each newer response in the active management Session', async () => {
    const row = {sessionId: 'sa-1', ownerId: 'admin', title: 'First Session', createdAt: 10, updatedAt: 20, lastResponseAt: 20};
    const capabilities = {canView: true, canOperate: true, isAdmin: true, authorizationRevision: 1};
    let listener: Parameters<SuperadminPort['onChange']>[0] | undefined;
    const superadmin = {overview: async () => ({capabilities, health: {version: 'test'}, sessions: [{...row}], pendingConfirmations: []}),
        listSessions: vi.fn(async () => [{...row}]), onChange: (next: typeof listener) => {listener = next; return () => {listener = undefined;};}};
    const manifest = {id: row.sessionId, title: row.title, currentBranch: 'main', lastResponseAt: 20};
    const backend = {openManagementSession: vi.fn(async () => fakeManagementSession(manifest))};
    const refreshCommittedResponse = vi.fn(async () => {});
    const createChatEditor = vi.fn(async () => ({destroy: async () => {}, commands: {refreshCommittedResponse}} as never));
    workspace = new SuperadminWorkspace({...createContainers(), superadmin: superadmin as unknown as SuperadminPort,
        backend: backend as unknown as ApplicationBackend, createChatEditor});
    await workspace.start(row.sessionId);
    expect(refreshCommittedResponse).not.toHaveBeenCalled();
    row.lastResponseAt = 30;
    listener?.({kind: 'session', resourceId: row.sessionId, revision: 1});
    await vi.waitFor(() => expect(refreshCommittedResponse).toHaveBeenCalledExactlyOnceWith(30));
    listener?.({kind: 'session', resourceId: row.sessionId, revision: 2});
    await vi.waitFor(() => expect(superadmin.listSessions).toHaveBeenCalledTimes(2));
    expect(refreshCommittedResponse).toHaveBeenCalledOnce();
    expect(createChatEditor).toHaveBeenCalledOnce();
    expect(backend.openManagementSession).toHaveBeenCalledOnce();
});

function makeConfirmation(status: PendingConfirmationRecord['status'] = 'pending'): PendingConfirmationRecord {
    return {
        requestId: 'req-1',
        operationId: 'op-1',
        action: 'schedule.pause',
        initiatorId: 'admin',
        sessionId: 'sa-1',
        summary: 'Pause API analysis',
        impact: 'Pause schedule sched-1',
        digest: 'sha256',
        authorizationRevision: 1,
        isBatch: false,
        items: [{
            operationId: 'op-1',
            target: { kind: 'schedule', scope: 'user:admin', id: 'sched-1' },
            expectedRevisions: { controlRevision: 1, authorizationRevision: 1 },
            status: status === 'confirmed' ? 'succeeded' : 'pending',
            ...(status === 'confirmed' ? {targetSessionUrl: '#/workbench/target'} : {}),
        }],
        params: {},
        status,
        createdAt: 1000,
        expiresAt: Date.now() + 60_000,
    };
}

it('loads overview once, supports multi-session CRUD, view switching, and confirmation cards', async () => {
    const { sidebar, editor } = createContainers();
    const sessions: SuperadminSessionSummary[] = [
        { sessionId: 'sa-1', ownerId: 'admin', title: 'Initial SA', createdAt: 100, updatedAt: 200, lastResponseAt: 200, isDraft: false },
    ];
    let pending = [makeConfirmation('pending')];
    let notice: Parameters<SuperadminPort['onChange']>[0] | undefined;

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
            notice?.({kind: 'session', resourceId: created.sessionId, revision: 1, created: true});
            return created;
        }),
        openSession: vi.fn(),
        renameSession: vi.fn(async (id, title) => {
            const row = sessions.find(s => s.sessionId === id)!;
            row.title = title;
            return row;
        }),
        setSessionsArchived: vi.fn(async input => ({operationId: input.operationId, items: input.sessionIds.map(sessionId => {
            const row = sessions.find(session => session.sessionId === sessionId)!;
            row.archivedAt = input.archived ? Date.now() : undefined;
            return {sessionId, status: 'succeeded' as const, archivedAt: row.archivedAt};
        })})),
        deleteSession: vi.fn(async id => {
            const idx = sessions.findIndex(s => s.sessionId === id);
            if (idx >= 0) sessions.splice(idx, 1);
        }),
        onChange: vi.fn(listener => {notice = listener; return () => {notice = undefined;};}),
    };

    const backend = {
        openManagementSession: vi.fn(async ({sessionId}: {sessionId: string}) => fakeManagementSession(
            {id: sessionId, title: 'Initial SA', currentBranch: 'main'}, pending.filter(record => record.sessionId === sessionId))),
    } as unknown as ApplicationBackend;

    const createChatEditor = vi.fn(async () => ({ destroy: async () => {} } as never));
    workspace = new SuperadminWorkspace({ sidebar, editor, superadmin, backend, createChatEditor });
    await workspace.start('sa-1');

    expect(overview).toHaveBeenCalledTimes(1);
    expect(sidebar.textContent).toContain('Initial SA');
    expect([...sidebar.querySelectorAll('time')].map(time => time.dateTime)).toEqual([
        new Date(100).toISOString(), new Date(200).toISOString(),
    ]);
    expect(sidebar.querySelectorAll('.vfs-node-item__time-details svg')).toHaveLength(2);
    expect(editor.textContent).toContain('Pause API analysis');

    // Confirm pending card
    editor.querySelector<HTMLButtonElement>('[data-confirm-approve="req-1"]')!.click();
    await vi.waitFor(() => expect(superadmin.confirmAction).toHaveBeenCalledWith({requestId: 'req-1', expectedDigest: makeConfirmation('pending').digest, expectedAuthorizationRevision: 1}));
    await vi.waitFor(() => expect(editor.querySelector('[data-request-id="req-1"] a')?.getAttribute('href')).toBe('#/workbench/target'));

    // Create new session with stable ID
    sidebar.querySelector<HTMLButtonElement>('[data-sa-new-session]')!.click();
    await vi.waitFor(() => expect(superadmin.createSessionDraft).toHaveBeenCalled());
    await vi.waitFor(() => expect(editor.querySelector('[data-request-id="req-1"]')).toBeNull());
    expect(sessions.length).toBe(2);
    expect(superadmin.listSessions).not.toHaveBeenCalled();

    // Rename through the shared resource menu, then delete both through the shared bulk bar.
    vi.spyOn(globalThis, 'prompt').mockReturnValue('Renamed SA');
    const created = sessions[0]!.sessionId;
    const row = `[data-item-id="${created}"]`;
    await vi.waitFor(() => expect(sidebar.querySelector(`${row} [data-action="item-menu"]`)).not.toBeNull());
    sidebar.querySelector<HTMLButtonElement>(`${row} [data-action="item-menu"]`)!.click();
    document.querySelector<HTMLButtonElement>('.vfs-context-menu [data-action="rename-session"]')!.click();
    await vi.waitFor(() => expect(superadmin.renameSession).toHaveBeenCalledWith(created, 'Renamed SA'));
    await vi.waitFor(() => expect(sidebar.textContent).toContain('Renamed SA'));
    const confirm = vi.spyOn(globalThis, 'confirm').mockReturnValue(false);
    const selectionToggle = sidebar.querySelector<HTMLButtonElement>('.vfs-node-list__header [data-action="select-items"]')!;
    expect(selectionToggle).not.toBeNull();
    selectionToggle.click();
    sidebar.querySelector<HTMLInputElement>('input[data-action="toggle-select-all"]')!.click();
    const bulk = '.vfs-node-list__footer [data-action="bulk-delete"]';
    const archive = '.vfs-node-list__footer [data-action="bulk-archive"]';
    expect(sidebar.querySelector<HTMLButtonElement>(archive)?.disabled).toBe(false);
    sidebar.querySelector<HTMLButtonElement>(archive)!.click();
    await vi.waitFor(() => expect(sidebar.querySelector(row)).toBeNull());
    expect(superadmin.setSessionsArchived).toHaveBeenLastCalledWith(expect.objectContaining({archived: true, sessionIds: expect.arrayContaining([created, 'sa-1'])}));
    sidebar.querySelector<HTMLButtonElement>('[data-action="show-archived-sessions"]')!.click();
    await vi.waitFor(() => expect(sidebar.querySelector(row)).not.toBeNull());
    sidebar.querySelector<HTMLButtonElement>('[data-action="select-items"]')!.click();
    sidebar.querySelector<HTMLInputElement>('input[data-action="toggle-select-all"]')!.click();
    sidebar.querySelector<HTMLButtonElement>('.vfs-node-list__footer [data-action="bulk-unarchive"]')!.click();
    await vi.waitFor(() => expect(sidebar.querySelector(row)).toBeNull());
    sidebar.querySelector<HTMLButtonElement>('[data-action="show-current-sessions"]')!.click();
    await vi.waitFor(() => expect(sidebar.querySelector(row)).not.toBeNull());
    sidebar.querySelector<HTMLButtonElement>('[data-action="select-items"]')!.click();
    sidebar.querySelector<HTMLInputElement>('input[data-action="toggle-select-all"]')!.click();
    sidebar.querySelector<HTMLButtonElement>(bulk)!.click();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(superadmin.deleteSession).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    vi.mocked(superadmin.deleteSession).mockRejectedValueOnce(Object.assign(new Error('Session is busy'), {code: 'EBUSY'}));
    await vi.waitFor(() => expect(sidebar.querySelector<HTMLButtonElement>(bulk)?.disabled).toBe(false));
    sidebar.querySelector<HTMLButtonElement>(bulk)!.click();
    await vi.waitFor(() => expect(superadmin.deleteSession).toHaveBeenCalledTimes(2));
    expect(sessions.map(session => session.sessionId)).toEqual([created]);
    await vi.waitFor(() => expect(editor.querySelector('[data-superadmin-error]')?.textContent).toContain('Session is busy'));

    // Switch to resources & schedules tabs
    sidebar.querySelector<HTMLButtonElement>('[data-sa-tab="resources"]')!.click();
    await vi.waitFor(() => expect(editor.textContent).toContain('Local'));
    sidebar.querySelector<HTMLButtonElement>('[data-sa-tab="schedules"]')!.click();
    await vi.waitFor(() => expect(editor.textContent).toContain('Daily x1'));
});

it('shows clear denied view when user lacks superadmin.view permission', async () => {
    const { sidebar, editor } = createContainers();
    const superadmin = {
        onChange: () => () => {},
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

it('uses the authorized startup overview and shares one observer with navigation', async () => {
    const {sidebar, editor} = createContainers();
    const entry = document.createElement('button'); entry.dataset.superadminNav = ''; entry.hidden = true; document.body.append(entry);
    const seed: SuperadminOverview = {
        eventCursor: {streamId: 'superadmin-stream', sequence: 5},
        capabilities: {canView: true, canOperate: true, isAdmin: true, authorizationRevision: 1},
        health: {ready: true, mode: 'multi-user', uptimeMs: 1},
        sessions: [], resources: {items: [], totalCount: 0, countExact: true, scanned: 0, complete: true, authorizationRevision: 1},
        schedules: [], recentRuns: [], pendingConfirmations: [],
    };
    let notify!: Parameters<SuperadminPort['onChange']>[0];
    const stop = vi.fn(), onChange = vi.fn((listener: typeof notify, _after?: SuperadminOverview['eventCursor']) => {notify = listener; return stop;});
    const overview = vi.fn(async () => ({...seed, capabilities: {...seed.capabilities, canView: false, canOperate: false}}));
    const capabilities = vi.fn(async () => seed.capabilities);
    const port = {onChange, overview, capabilities} as unknown as SuperadminPort;
    const navigation = new SuperadminNavigation(document, port);
    const registry = new WorkbenchWindows();
    try {
        workspace = new SuperadminWorkspace({sidebar, editor, superadmin: port, backend: {} as ApplicationBackend,
            windows: {registry, id: 'superadmin', isActive: () => true, navigate: vi.fn(async () => {})},
            observe: navigation.observe.bind(navigation), setCanView: navigation.setCanView.bind(navigation)});
        await workspace.start(undefined, {value: seed});
        navigation.start();
        expect(sidebar.querySelector('[data-sa-new-session]')).not.toBeNull();
        expect(entry.hidden).toBe(false);
        expect(registry.items().map(item => item.id)).toEqual(['sessions']);
        expect(onChange).toHaveBeenCalledExactlyOnceWith(expect.any(Function), seed.eventCursor);
        expect(capabilities).not.toHaveBeenCalled();
        expect(overview).not.toHaveBeenCalled();
        notify({kind: 'refresh', revision: 6});
        await vi.waitFor(() => expect(entry.hidden).toBe(true));
        await vi.waitFor(() => expect(registry.items()).toHaveLength(0));
        expect(overview).toHaveBeenCalledOnce();
    } finally {navigation.close();}
    expect(stop).toHaveBeenCalledOnce();
});

it.each(['missing from overview', 'deleted after overview', 'deleted before activation'] as const)(
    'returns to the Superadmin home when the session is %s', async scenario => {
        const {sidebar, editor} = createContainers();
        const missing = Object.assign(new Error('Session not found'), {code: 'ENOENT'}), dispose = vi.fn(async () => {});
        const sessions = scenario === 'missing from overview' ? [] : [
            {sessionId: 'gone', title: 'Deleted', ownerId: 'admin', createdAt: 100, updatedAt: 100},
        ];
        const superadmin = {overview: async () => ({
            capabilities: {canView: true, canOperate: true}, health: {mode: 'dev'}, sessions, pendingConfirmations: [],
            resources: {items: []},
        }), onChange: () => () => {}} as unknown as SuperadminPort;
        const openManagementSession = vi.fn(async () => {
            if (scenario === 'deleted before activation') await dispose();
            throw missing;
        });
        const missingSession = vi.fn(), selected = vi.fn();
        workspace = new SuperadminWorkspace({sidebar, editor, superadmin, missingSession, selected,
            backend: {openManagementSession} as unknown as ApplicationBackend, createChatEditor: vi.fn()});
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
        expect(sidebar.querySelector('[data-item-id="gone"]')).toBeNull();
        expect(openManagementSession).toHaveBeenCalledTimes(scenario === 'missing from overview' ? 0 : 1);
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
    const superadmin = {overview, listSessions: vi.fn(async () => [...sessions]), listConfirmations: async () => [],
        onChange: vi.fn(() => () => {})} as unknown as SuperadminPort;
    const backend = {openManagementSession: vi.fn(async ({sessionId}: {sessionId: string}) =>
        fakeManagementSession({id: sessionId, title: 'One', currentBranch: 'main'}))} as unknown as ApplicationBackend;
    const registry = new WorkbenchWindows(), navigate = vi.fn(async () => {});
    const flush = vi.fn(async () => {});
    workspace = new SuperadminWorkspace({sidebar, editor, superadmin, backend,
        windows: {registry, id: 'superadmin', isActive: () => false, navigate},
        createChatEditor: vi.fn(async () => ({destroy: async () => {}, flushPendingSave: flush} as never))});
    await workspace.start('sa-1');
    const panel = editor.querySelector('.workbench-tabs__panel:not([hidden])');
    expect(panel?.querySelector('[data-sa-chat-mount]')).not.toBeNull();
    await workspace.openResource('sa-2');
    expect(registry.items().map(item => item.id)).toEqual(['sessions']);
    expect(editor.querySelector('.workbench-tabs__panel:not([hidden])')).toBe(panel);
    await registry.items()[0]!.activate();
    expect(navigate).toHaveBeenCalledExactlyOnceWith('sa-2');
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
    open.mockRestore();

    flush.mockRejectedValueOnce(new Error('Unable to save'));
    await expect(registry.items()[0]!.close()).rejects.toThrow('Unable to save');
    expect(workspace.getActiveResourceId()).toBe('sa-2');
    expect(editor.querySelector('.workbench-tabs__panel:not([hidden])')).toBe(panel);
    await registry.items()[0]!.close();
    expect(registry.items()).toHaveLength(0);
    expect(workspace.getActiveResourceId()).toBeNull();
    await workspace.openResource('sa-1');
    expect(registry.items().map(item => item.id)).toEqual(['sessions']);
    expect(editor.querySelector('.workbench-tabs__panel:not([hidden])')).not.toBe(panel);
});

it('opens the selected editor before reading a visible sidebar', async () => {
    const {sidebar, editor} = createContainers();
    const selected = {sessionId: 'selected', title: 'Selected', ownerId: 'admin', createdAt: 1, updatedAt: 1};
    const other = {...selected, sessionId: 'other', title: 'Other'};
    const marked = vi.fn();
    let finishEditor!: () => void;
    const editorReady = new Promise<void>(resolve => {finishEditor = resolve;});
    let finishList!: (rows: SuperadminSessionSummary[]) => void;
    const listReady = new Promise<SuperadminSessionSummary[]>(resolve => {finishList = resolve;});
    const listSessions = vi.fn(() => listReady);
    const overview = vi.fn(async () => ({capabilities: {canView: true, canOperate: true}, health: {mode: 'dev'},
        sessions: [selected], sessionListDeferred: true, pendingConfirmations: []}));
    const superadmin = {overview, listSessions, onChange: () => () => {}} as unknown as SuperadminPort;
    const backend = {openManagementSession: vi.fn(async () => fakeManagementSession(
        {id: selected.sessionId, title: selected.title, currentBranch: 'main'}))} as unknown as ApplicationBackend;
    const createChatEditor = vi.fn(async () => {
        await editorReady;
        marked();
        return {destroy: async () => {}} as never;
    });
    workspace = new SuperadminWorkspace({sidebar, editor, superadmin, backend, createChatEditor});
    const opening = workspace.start(selected.sessionId);
    try {
        await vi.waitFor(() => expect(createChatEditor).toHaveBeenCalledOnce());
        expect(overview).toHaveBeenCalledWith({tab: 'sessions', sessionId: selected.sessionId, includeSessionList: false});
        await workspace.setNavigationVisible(true);
        expect(listSessions).not.toHaveBeenCalled();
        finishEditor();
        await opening;
        expect(marked).toHaveBeenCalledBefore(listSessions);
        expect(listSessions).toHaveBeenCalledOnce();
        expect(sidebar.textContent).not.toContain(other.title);
        finishList([selected, other]);
        await vi.waitFor(() => expect(sidebar.querySelector('[data-item-id="other"]')).not.toBeNull());
    } finally {
        finishEditor();
        finishList([selected]);
        await opening;
    }
});

it('opens a different management deep link while the sidebar list is deferred', async () => {
    const {sidebar, editor} = createContainers();
    const selected = {sessionId: 'first', title: 'First', ownerId: 'admin', createdAt: 1, updatedAt: 1};
    const overview = async () => ({capabilities: {canView: true, canOperate: true}, health: {mode: 'dev'},
        sessions: [selected], sessionListDeferred: true, pendingConfirmations: []});
    const listSessions = vi.fn();
    const superadmin = {overview, listSessions, onChange: () => () => {}} as unknown as SuperadminPort;
    const openManagementSession = vi.fn(async ({sessionId}: {sessionId: string}) =>
        fakeManagementSession({id: sessionId, title: sessionId, currentBranch: 'main'}));
    const missingSession = vi.fn();
    const createChatEditor = vi.fn(async () => ({destroy: async () => {}} as never));
    workspace = new SuperadminWorkspace({sidebar, editor, superadmin, missingSession, createChatEditor,
        backend: {openManagementSession} as unknown as ApplicationBackend});

    await workspace.start(selected.sessionId);
    await workspace.openResource('second');

    expect(openManagementSession).toHaveBeenLastCalledWith(expect.objectContaining({sessionId: 'second'}));
    expect(createChatEditor).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
        target: {kind: 'session', sessionId: 'second', branch: 'main'},
    }));
    expect(workspace.getActiveResourceId()).toBe('second');
    expect(missingSession).not.toHaveBeenCalled();
    expect(listSessions).not.toHaveBeenCalled();
});
