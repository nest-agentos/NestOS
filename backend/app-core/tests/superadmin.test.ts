import {mailLifecycle} from '../src/mail/lifecycle';
import {remoteSessionPath} from '@nestos/app-contracts/routing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatDefaultFileTitle, sha256HexSync } from '@nestos/common';
import { createVFS, FSError, MemoryBackend } from '@nestos/vfs-core';
import { RoundLog, SessionRepository } from '@nestos/llm-session';
import {
    createSuperadminTools,
    SuperadminService,
    type SuperadminHostPort,
} from '../src/superadmin';
import { superadminInitialTitle } from '../src/superadmin/session-context';
import {authorizeManagementSessionAccess, protectManagementRepository} from '../src/superadmin/session-access';
import {SuperadminStore} from '../src/superadmin/store';
import { UserEventService } from '../src/events/service';
import type { ProjectFolder, ProjectService } from '../src/projects/project-service';
import type { ResourceRef } from '@nestos/app-contracts/superadmin';
import {createKanbanModule, SeqKanbanStore} from '@nestos/kanban';
import type {KanbanClient} from '@nestos/kanban/contracts';
import {KernelErrorCode, type EffectExecutionContext} from '@nestos/durable-kernel';

const cleanups: Array<() => Promise<void>> = [];
function mailToolInvoker(tools: ReturnType<typeof createSuperadminTools>, sessionId: string) {
    let effect = 0, version = 0, value: unknown;
    const sessionState = {
        async get() {return version ? {value: structuredClone(value), version} : undefined;},
        async set(_key: string, next: unknown, expected: number | null) {
            if (expected !== (version || null)) throw Object.assign(new Error('conflict'), {code: KernelErrorCode.CONFLICT});
            value = structuredClone(next);
            return {value: structuredClone(value), version: ++version};
        },
    } as NonNullable<EffectExecutionContext['sessionState']>;
    return async (id: string, args: Record<string, unknown>) => JSON.parse(await tools.find(tool => tool.meta.id === id)!.invoke(args, {
        sessionId, taskId: 'mail-task', effectId: 'effect-' + ++effect, abortSignal: new AbortController().signal, sessionState, grants: [],
    }));
}

afterEach(async () => {
    while (cleanups.length) {
        const close = cleanups.pop()!;
        await close().catch(() => {});
    }
});

async function setupFixture(options: {
    actorId?: string;
    isAdmin?: boolean;
    canView?: boolean;
    canOperate?: boolean;
    limits?: SuperadminHostPort['limits'];
    remoteOffline?: boolean;
    remoteMountRevision?: number;
    remoteProfileFails?: boolean;
    nativeSessions?: Array<{id: string; title: string; createdAt: number; updatedAt: number}>;
    localDraftFileContent?: string;
    toolAllowed?: (toolId: string) => boolean;
    kanban?: KanbanClient;
} = {}) {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    cleanups.push(() => manager.dispose());
    const systemFS = await manager.openFileSystem('/');
    const repository = new SessionRepository(systemFS, undefined, undefined, superadminInitialTitle);
    await repository.init();
    cleanups.push(() => repository.dispose());
    const events = await UserEventService.open(systemFS);

    const localProjectDir = await manager.openFileSystem('/home/admin/projects/local-proj');
    await localProjectDir.driver.createFile({
        parentPath: '/',
        name: 'README.md',
        content: options.localDraftFileContent ?? '# Local Project API\nHello Superadmin',
        recursive: true,
    });
    await localProjectDir.driver.createFile({
        parentPath: '/.nestos/private',
        name: 'token.txt',
        content: 'TOP_SECRET_TOKEN',
        recursive: true,
    });
    await localProjectDir.driver.createFile({
        parentPath: '/',
        name: '.env',
        content: 'API_KEY=SECRET',
        recursive: true,
    });

    let mountRevision = options.remoteMountRevision ?? 1;
    let canView = options.canView ?? true;
    let canOperate = options.canOperate ?? true;
    let authRevision = 1;
    const permListeners = new Set<() => void>();

    const localProject: ProjectFolder = {
        protected: true,
        path: '/local-proj',
        name: 'local-proj',
        displayName: 'local-proj',
        parentPath: null,
        updatedAt: 1000,
        project: { id: 'local', directory: '/home/admin/projects/local-proj', source: { kind: 'local' } },
    };
    const cellsProject: ProjectFolder = {
        protected: false,
        path: '/x1',
        name: 'x1',
        displayName: 'cell-node:x1',
        parentPath: null,
        updatedAt: 2000,
        project: { id: 'x1', directory: '/home/admin/projects/x1', source: { kind: 'remote' } },
    };

    const harnessOps = new Map<string, { outcome: 'committed' | 'not-committed' | 'unknown'; status: string }>();
    let interruptCalled = 0;
    let nativeState: {status: string; activeTurnId?: string; lastTurnId?: string; lastTurnResult?: string; writerLock?: {status: string}} = {status: 'idle'};

    const remoteMounts = {
        connections: () => [{ id: 'conn-1', name: 'cell-node', protocol: 'cells', endpoint: 'https://cells.local', serverId: 'srv-1' }],
        connectionStatus: () => (options.remoteOffline ? 'offline' : 'online'),
        projectOffline: (id: string) => id === 'x1' && Boolean(options.remoteOffline),
        degraded: () => false,
        list: (id: string) => id === 'x1'
            ? [{ mountId: 'mnt-1', connectionId: 'conn-1', at: '/', serverId: 'srv-1', serverProjectId: 'srv-x1', serverProjectRevision: mountRevision, access: 'rw' }]
            : [],
        projectHarness: vi.fn(async () => ({
            profiles: async () => {
                if (options.remoteProfileFails) throw new FSError('ETIMEDOUT', 'Cells profile timeout');
                return {
                    epoch: '1',
                    profiles: [{id: 'dsh', kind: 'dsh', projectRuntime: true, workspaces: [{id: 'ws-1'}],
                        capabilities: {create: true, history: options.nativeSessions !== undefined}}],
                };
            },
            create: vi.fn(async () => ({ session: { id: 'native-sess-1', status: 'running' } })),
            list: vi.fn(async () => ({sessions: options.nativeSessions ?? [], nextCursor: undefined})),
            turn: vi.fn(async (_profileId: string, _sessionId: string, _prompt: string, opts?: { requestId?: string }) => {
                if (opts?.requestId) harnessOps.set(opts.requestId, { outcome: 'committed', status: 'idle' });
                nativeState = {status: 'running', activeTurnId: 'turn-1'};
                return { turnId: 'turn-1' };
            }),
            operation: vi.fn(async (_profileId: string, reqId: string) => {
                const entry = harnessOps.get(reqId);
                return { requestId: reqId, outcome: entry?.outcome ?? 'unknown' };
            }),
            inspect: vi.fn(async () => ({ session: { id: 'native-sess-1', ...nativeState } })),
            interrupt: vi.fn(async (_profile: string, _session: string, turn: string) => {
                expect(turn).toBe('turn-1');
                interruptCalled++;
                nativeState = {status: 'idle', lastTurnId: turn, lastTurnResult: 'cancelled', writerLock: {status: 'not-held'}};
            }),
            close: vi.fn(async () => {}),
        })),
    };

    const projects = {
        list: vi.fn(async () => [localProject, cellsProject]),
        get: vi.fn(async (id: string) => (id === 'x1' ? cellsProject : localProject)),
        forFolder: vi.fn(async (folder: string | null) => {
            if (!folder) return undefined;
            if (folder.startsWith('/local-proj')) return localProject;
            if (folder.startsWith('/x1')) return cellsProject;
            return undefined;
        }),
        personal: vi.fn(async () => localProject),
        sessionFolder: vi.fn(async (proj: ProjectFolder) => {
            const p = proj.path + '/@sessions';
            await repository.createFolder(p).catch(() => {});
            return p;
        }),
        fileSource: (proj: ProjectFolder) => ({ kind: proj.project.source.kind === 'remote' ? 'remote' : 'local' }),
        openFiles: vi.fn(async (folder: string) => {
            if (folder !== '/local-proj') throw new FSError('ENOENT', 'Project files unavailable');
            const fs = await manager.openFileSystem('/home/admin/projects/local-proj');
            return { fs, dispose: async () => {} };
        }),
        remoteMounts,
    } as unknown as ProjectService;

    const agentService = {
        getConnections: vi.fn(async () => [{ id: 'conn-default', name: 'Default Model', providerId: 'openai', model: 'gpt-4o', enabled: true }]),
        getAgents: vi.fn(async () => [{ id: 'default', name: 'Default Agent', description: 'Assistant' }]),
    };

    const sessionTasks = new Map<string, Array<{ id: string; status: string; program: { kind: string }; input?: unknown }>>();
    const shared = new Map<string, {value: unknown}>();
    const sharedState = (sessionId: string) => ({
        getShared: async (key: string) => shared.get(sessionId + '/' + key),
        setShared: async (key: string, value: unknown) => {
            const full = sessionId + '/' + key;
            if (shared.has(full)) throw new FSError('ECONFLICT', 'Already registered');
            shared.set(full, {value});
        },
    });
    const kernel = {
        inspectSession: vi.fn(async (id: string) => sharedState(id)),
        listSessionTasks: vi.fn(async (sid: string) => sessionTasks.get(sid) ?? []),
        cancel: vi.fn(async (sid: string, tid: string) => {
            const rows = sessionTasks.get(sid) ?? [];
            for (const r of rows) if (r.id === tid) r.status = 'cancelled';
        }),
        openSession: vi.fn(async (id: string) => ({
            ...sharedState(id),
            submit: vi.fn(async () => ({
                id: 'task-1',
                status: async () => ({ task: { status: 'created' } }),
                start: async () => {},
            })),
        })),
    };

    const commandBus = {
        execute: vi.fn(async (cmd: string, req: { expectedSessionId?: string; submission?: { id: string } }) => {
            if (cmd === 'session.submission.inspect') {
                return { operationId: req?.submission?.id ?? 'op', status: 'accepted', evidence: 'queue' };
            }
            return {};
        }),
    };

    const hostPort: SuperadminHostPort = {
        actorId: options.actorId ?? 'admin',
        isAdmin: options.isAdmin ?? (options.actorId ?? 'admin') === 'admin',
        multiUser: true,
        limits: options.limits,
        health: async () => ({ ready: true, mode: 'multi-user', version: 'test-1.0', uptimeMs: 1234 }),
        authorizationRevision: () => authRevision,
        allows: action => (action === 'superadmin.view' ? canView : canOperate),
        subscribePermissions: listener => {
            permListeners.add(listener);
            return () => { permListeners.delete(listener); };
        },
        listAccounts: async () => [
            { userId: 'admin', active: true, certificateCount: 1, superadminView: true, superadminOperate: true, revision: 1 },
            { userId: 'alice', active: true, certificateCount: 1, superadminView: false, superadminOperate: false, revision: 1 },
        ],
    };

    const service = new SuperadminService({
        systemFS,
        notesFiles: await manager.openFileSystem('/home/admin/notes'),
        projects,
        sessionRepository: repository,
        agentService: agentService as never,
        kernel: kernel as never,
        events,
        hostPort,
        moduleAuthorization: (action, resourceId) => {
            if (action === 'tools.use' && resourceId && options.toolAllowed && !options.toolAllowed(resourceId)) {
                throw new FSError('EACCES', 'Tool denied');
            }
        },
        localServices: () => ({
            commandBus,
            vfs: manager,
            sessionRepository: repository,
            kanban: options.kanban,
            acquireConversation: async () => ({ commandBus, dispose: async () => {} }),
        } as never),
    });

    const tools = createSuperadminTools(() => service);

    return {
        service,
        tools,
        vfs: manager,
        commandBus,
        repository,
        projects,
        events,
        remoteMounts,
        harnessOps,
        sessionTasks,
        kernel,
        getInterruptCount: () => interruptCalled,
        setNativeState: (state: typeof nativeState) => {nativeState = state;},
        bumpMountRevision: () => { mountRevision++; },
        setPermissions: (nextView: boolean, nextOperate: boolean) => {
            canView = nextView;
            canOperate = nextOperate;
            authRevision++;
            for (const listener of permListeners) listener();
        },
    };
}

describe('SuperadminService core workflows & security boundaries', () => {
    it('reads a single binding per gate and reuses only the opening manifest', async () => {
        const {service, repository} = await setupFixture();
        const {sessionId} = await service.createSessionDraft();
        const metadata = vi.spyOn(repository, 'getManifest'), binding = vi.spyOn(service.store, 'getSession');
        const pending = vi.spyOn(repository, 'isSessionDeletionPending'), list = vi.spyOn(service.store, 'listSessions');
        const summary = vi.spyOn(service, 'openSession');
        const manifest = await repository.getManifest(sessionId);
        await authorizeManagementSessionAccess(service, sessionId, manifest);
        expect(metadata).toHaveBeenCalledOnce();
        expect(binding).toHaveBeenCalledOnce();
        await authorizeManagementSessionAccess(service, sessionId);
        expect(metadata).toHaveBeenCalledTimes(2);
        expect(binding).toHaveBeenCalledTimes(2);
        expect(pending).toHaveBeenCalledTimes(2);
        await expect(protectManagementRepository(repository, service).getManifest(sessionId)).resolves.toEqual(manifest);
        expect(metadata).toHaveBeenCalledTimes(3);
        expect(binding).toHaveBeenCalledTimes(3);
        expect(summary).not.toHaveBeenCalled();
        expect(list).not.toHaveBeenCalled();
    });

    it('rejects changed identity, relocation, missing manifest and pending deletion on reauthorization', async () => {
        const {service, repository} = await setupFixture();
        const {sessionId} = await service.createSessionDraft();
        const manifest = await repository.getManifest(sessionId);
        const check = () => authorizeManagementSessionAccess(service, sessionId);
        await expect(authorizeManagementSessionAccess(service, sessionId, {...manifest, id: 'other'})).rejects.toMatchObject({code: 'ENOENT'});
        const read = vi.spyOn(repository, 'getManifest');
        read.mockResolvedValueOnce({...manifest, folder: '/other/@sessions'});
        await expect(check()).rejects.toMatchObject({code: 'ENOENT'});
        read.mockRejectedValueOnce(new FSError('ENOENT', 'Session not found'));
        await expect(check()).rejects.toMatchObject({code: 'ENOENT'});
        vi.spyOn(repository, 'isSessionDeletionPending').mockResolvedValueOnce(true);
        await expect(check()).rejects.toMatchObject({code: 'ENOENT'});
        const binding = (await service.store.getSession(sessionId))!;
        vi.spyOn(service.store, 'getSession').mockResolvedValueOnce({...binding, ownerId: 'other'})
            .mockResolvedValueOnce({...binding, sessionId: 'other'});
        await expect(check()).rejects.toMatchObject({remoteCode: 'SUPERADMIN_SESSION_REQUIRED'});
        await expect(check()).rejects.toMatchObject({remoteCode: 'SUPERADMIN_SESSION_REQUIRED'});
    });

    it('rejects permission revocation during an open and gates later activation before metadata reads', async () => {
        const {service, repository, setPermissions} = await setupFixture();
        const {sessionId} = await service.createSessionDraft();
        const manifest = await repository.getManifest(sessionId), read = vi.spyOn(repository, 'getManifest');
        vi.spyOn(repository, 'isSessionDeletionPending').mockImplementationOnce(async () => {
            setPermissions(false, false);
            return false;
        });
        await expect(authorizeManagementSessionAccess(service, sessionId, manifest)).rejects.toMatchObject({code: 'EACCES'});
        await expect(authorizeManagementSessionAccess(service, sessionId)).rejects.toMatchObject({remoteCode: 'SUPERADMIN_PERMISSION_DENIED'});
        expect(read).not.toHaveBeenCalled();
    });

    it('queries the operator mail archive with a time window and no body or read-state changes', async () => {
        const f = await setupFixture();
        const session = await f.service.createSessionDraft({title: 'Mail'});
        const files = await f.vfs.openFileSystem('/home/admin/emails');
        const write = (parentPath: string, name: string, subject: string, date: number) => files.driver.createFile({
            parentPath, name, recursive: true, content: `Subject: ${subject}\nDate: ${new Date(date).toUTCString()}\n\nPRIVATE_BODY`,
        });
        await write('/first', 'now.email', 'Current report', Date.now() - 60_000);
        await write('/second', 'old.email', 'Older report', Date.now() - 8 * 86_400_000);
        const tool = f.tools.find(row => row.meta.id === 'superadmin_query_mail')!;
        const invoke = (args: Record<string, unknown>) => tool.invoke(args, {sessionId: session.sessionId, abortSignal: new AbortController().signal} as never);
        const output = await invoke({days: 7, search: 'report'});
        expect(output).not.toContain('PRIVATE_BODY');
        expect(JSON.parse(output as string)).toMatchObject({scope: 'emails', complete: true, totalThreads: 1, matchingMessages: 1,
            items: [{subject: 'Current report', unread: true, url: expect.stringMatching(/^#\/emails\//)}]});
        await write('/first', 'followup.email', 'Followup report', Date.now() - 30_000);
        const summary = JSON.parse(await invoke({days: 7, mode: 'summary'}) as string);
        expect(summary).toMatchObject({totalThreads: 2, matchingMessages: 2, complete: true});
        expect(summary).not.toHaveProperty('items');
        const first = await invoke({days: 7, limit: 1, maxBytes: 1024}) as string;
        const next = JSON.parse(first).nextCursor;
        const second = await invoke({days: 7, limit: 1, cursor: next, maxBytes: 1024}) as string;
        expect(Buffer.byteLength(first)).toBeLessThanOrEqual(1024);
        expect(Buffer.byteLength(second)).toBeLessThanOrEqual(1024);
        expect(JSON.parse(first).items[0].subject).toBe('Followup report');
        expect(JSON.parse(second).items[0].subject).toBe('Current report');
        expect(JSON.parse(second)).not.toHaveProperty('nextCursor');
        await expect(invoke({days: 6, cursor: next})).rejects.toThrow('Mail cursor filters changed');
        await write('/first', 'long.email', 'oversized ' + '邮件'.repeat(100), Date.now() - 10_000);
        const stale = JSON.parse(await invoke({days: 7, cursor: next}) as string);
        expect(stale).toMatchObject({status: 'stale', code: 'MAIL_QUERY_STALE'});
        const tooLarge = await invoke({days: 7, search: 'oversized', maxBytes: 1024}) as string;
        expect(Buffer.byteLength(tooLarge)).toBeLessThanOrEqual(1024);
        expect(JSON.parse(tooLarge)).toMatchObject({status: 'item_too_large', code: 'MAIL_ITEM_EXCEEDS_MAX_BYTES'});
        const retry = JSON.parse(await invoke({days: 7, search: 'oversized', cursor: JSON.parse(tooLarge).nextCursor, maxBytes: 8192}) as string);
        expect(retry.items).toHaveLength(1);
        expect(JSON.parse(await invoke({sourceId: '/missing'}) as string)).toMatchObject({status: 'source_not_found', complete: false});
        f.setPermissions(false, false);
        expect(JSON.parse(await invoke({days: 7}) as string)).toMatchObject({status: 'unavailable', code: 'SUPERADMIN_PERMISSION_DENIED'});
    });

    it('pins a clipped read window across pages and gives guidance for invalid archive windows', async () => {
        const f = await setupFixture(), session = await f.service.createSessionDraft({title: 'Mail windows'});
        const files = await f.vfs.openFileSystem('/home/admin/emails'), now = Date.now();
        for (const i of [1, 2]) await files.driver.createFile({parentPath: '/source', name: i + '.email', recursive: true,
            content: `Subject: Report ${i}\nDate: ${new Date(now - i * 60_000).toUTCString()}\n\nBody`});
        const tool = f.tools.find(row => row.meta.id === 'superadmin_query_mail')!;
        const signal = new AbortController().signal;
        const invoke = async (args: Record<string, unknown>) => JSON.parse(await tool.invoke(args, {sessionId: session.sessionId, abortSignal: signal} as never) as string);
        const window = {startUtc: new Date(now - 3_600_000).toISOString(), endUtc: new Date(now + 3_600_000).toISOString()};
        const first = await invoke({...window, limit: 1});
        expect(first).toMatchObject({status: 'ok', windowEndClamped: true, matchingMessages: 2});
        expect(Date.parse(first.timeWindow.toUtc)).toBeLessThan(Date.parse(window.endUtc));
        const second = await invoke({...window, limit: 1, cursor: first.nextCursor});
        expect(second).toMatchObject({status: 'ok', timeWindow: first.timeWindow, items: [{subject: 'Report 2'}]});
        expect(await invoke({...window, mode: 'summary', keywords: ['Report']})).toMatchObject({matchingMessages: 2, windowEndClamped: true});
        expect(await invoke({...window, mode: 'messages'})).toMatchObject({status: 'invalid_query', code: 'MAIL_WINDOW_FUTURE'});
        expect(await invoke({mode: 'summary', endUtc: '2026-02-30T00:00:00Z'})).toMatchObject({status: 'invalid_query', code: 'MAIL_WINDOW_INVALID'});
        expect(await invoke({mode: 'summary', startUtc: '2020-01-01T00:00:00Z', endUtc: '2030-01-01T00:00:00Z'}))
            .toMatchObject({status: 'invalid_query', code: 'MAIL_WINDOW_TOO_WIDE', guidance: expect.stringContaining('entire archive')});
        expect(await invoke({mode: 'summary'})).toMatchObject({status: 'ok', matchingMessages: 2});
    });

    it('previews ten lines, pages complete mail by exact revision, and scopes body output to its task', async () => {
        const f = await setupFixture(), {sessionId} = await f.service.createSessionDraft();
        f.setPermissions(true, false);
        const archive = await f.vfs.openFileSystem('/home/admin/emails');
        const body = Array.from({length: 10}, (_, index) => `Line ${index + 1}\r\n`).join('') + '正文🙂'.repeat(2200);
        const raw = 'Subject: Body test\r\n\r\n' + body;
        await archive.driver.createFile({parentPath: '/mail', name: 'read.email', recursive: true, content: raw});
        await archive.driver.createFile({parentPath: '/mail', name: 'other.email', content: 'Subject: Body test\n\nOther message'});
        const invoke = mailToolInvoker(f.tools, sessionId);
        const query = await invoke('superadmin_query_mail', {mode: 'messages'});
        const {ref} = query.items.find((item: {ref: ResourceRef}) => item.ref.id === sha256HexSync('/mail/read.email'));
        expect(JSON.stringify(query)).not.toContain('正文🙂');
        const preview = await invoke('superadmin_read_mail_body', {ref});
        expect(preview).toMatchObject({mode: 'preview', lineLimit: 10, hasMore: true, body: body.slice(0, body.indexOf('正文🙂'))});
        expect(preview.nextCursor).toBeUndefined();
        const first = await invoke('superadmin_read_mail_body', {ref, mode: 'full'});
        const second = await invoke('superadmin_read_mail_body', {ref, mode: 'full', cursor: first.nextCursor});
        expect(first.body + second.body).toBe(body);
        expect(second.hasMore).toBe(false);
        const message = {role: 'tool' as const, content: JSON.stringify(first)};
        const source = await invoke('superadmin_read_mail_body', {ref, mode: 'source'});
        expect(source.body).toMatch(/^Subject: Body test\r\n\r\nLine 1/);
        expect(await invoke('superadmin_read_mail_body', {ref, mode: 'source', cursor: first.nextCursor}))
            .toMatchObject({status: 'invalid_query', code: 'MAIL_BODY_CURSOR_INVALID'});
        await expect(f.service.authorizeModelMessages(sessionId, [message], first.taskId)).resolves.toBeUndefined();
        await expect(f.service.authorizeModelMessages(sessionId, [message], 'new-task')).rejects.toMatchObject({remoteCode: 'MAIL_BODY_TASK_SCOPE_DENIED'});
        await archive.driver.writeContent('/mail/read.email', raw + ' revised');
        expect(await invoke('superadmin_read_mail_body', {ref, mode: 'full', cursor: first.nextCursor}))
            .toMatchObject({status: 'stale', code: 'MAIL_MESSAGE_CHANGED'});
    });

    it('limits mail body access to authorized management sessions and enforces a shared preview budget', async () => {
        let allowed = true;
        const toolId = 'superadmin_read_mail_body', f = await setupFixture({toolAllowed: id => allowed || id !== toolId});
        const {sessionId} = await f.service.createSessionDraft(), ordinary = await f.repository.createSession('Ordinary');
        const files = await f.vfs.openFileSystem('/home/admin/emails');
        await files.driver.createFile({parentPath: '/mail', name: 'read.email', recursive: true, content: 'Subject: Budget\n\n' + 'x'.repeat(3000)});
        const invoke = mailToolInvoker(f.tools, sessionId);
        const {items: [{ref}]} = await invoke('superadmin_query_mail', {mode: 'messages'});
        expect(await f.service.allowedToolIdsForSession(ordinary)).not.toContain(toolId);
        await expect(mailToolInvoker(f.tools, ordinary)(toolId, {ref})).rejects.toMatchObject({remoteCode: 'SUPERADMIN_SESSION_REQUIRED'});
        expect(await invoke(toolId, {ref: {...ref, scope: 'user:other'}})).toMatchObject({status: 'unavailable', code: 'EACCES'});
        expect(await invoke(toolId, {ref, cursor: 'fake'})).toMatchObject({status: 'invalid_query', code: 'MAIL_BODY_QUERY_INVALID'});
        const pages = await Promise.all(Array.from({length: 8}, () => invoke(toolId, {ref})));
        pages.push(...await Promise.all(Array.from({length: 8}, () => invoke(toolId, {ref}))));
        expect(pages.map(page => page.bytes)).toEqual(Array(16).fill(2048));
        expect(await invoke(toolId, {ref})).toMatchObject({status: 'budget_exceeded', code: 'MAIL_BODY_BUDGET_EXCEEDED'});
        allowed = false;
        expect(await f.service.allowedToolIdsForSession(sessionId)).not.toContain(toolId);
        expect(await invoke(toolId, {ref})).toMatchObject({status: 'unavailable', code: 'EACCES'});
    });

    it('reads more than five small messages and stops at the distinct message limit', async () => {
        const f = await setupFixture(), {sessionId} = await f.service.createSessionDraft();
        const files = await f.vfs.openFileSystem('/home/admin/emails'), date = new Date().toUTCString();
        for (let index = 0; index < 33; index++) {
            await files.driver.createFile({parentPath: '/mail', name: index + '.email', recursive: true,
                content: `Subject: Budget ${index}\nDate: ${date}\n\nShort message`});
        }
        const invoke = mailToolInvoker(f.tools, sessionId), query = {mode: 'messages', limit: 20};
        const first = await invoke('superadmin_query_mail', query);
        const second = await invoke('superadmin_query_mail', {...query, cursor: first.nextCursor});
        const refs = [...first.items, ...second.items].map(item => item.ref);
        expect(refs).toHaveLength(33);
        for (const ref of refs.slice(0, 32)) {
            expect(await invoke('superadmin_read_mail_body', {ref})).toMatchObject({status: 'ok', bytes: 13});
        }
        expect(await invoke('superadmin_read_mail_body', {ref: refs[32]}))
            .toMatchObject({status: 'budget_exceeded', code: 'MAIL_BODY_BUDGET_EXCEEDED'});
    });

    it('confirms exact local mail refs, suppresses collection writes and retains only suppression after three months', async () => {
        const f = await setupFixture(), session = await f.service.createSessionDraft({title: 'Mail'});
        const archive = await f.vfs.openFileSystem('/home/admin/emails');
        const start = Date.now();
        const header = (subject: string) => 'Subject: ' + subject + '\nDate: ' + new Date(start - 60_000).toUTCString() + '\n\nPRIVATE';
        await archive.driver.createFile({parentPath: '/mailbox', name: 'first.email', recursive: true, content: header('Fujitsu PHOTON')});
        await archive.driver.createFile({parentPath: '/mailbox', name: 'second.email', content: header('Keep')});
        const invoke = async (id: string, args: Record<string, unknown>) => JSON.parse(await f.tools.find(row => row.meta.id === id)!
            .invoke(args, {sessionId: session.sessionId, abortSignal: new AbortController().signal} as never) as string);
        const selected = await invoke('superadmin_query_mail', {days: 7, mode: 'messages', subjectPattern: 'Qwen4|Fujitsu\\s+PHOTON'});
        expect(selected).toMatchObject({matchingMessages: 1, items: [{subject: 'Fujitsu PHOTON', ref: {kind: 'mail-message'}}]});
        const counts = await invoke('superadmin_query_mail', {days: 7, mode: 'summary', subjectPattern: 'Qwen4|Fujitsu\\s+PHOTON'});
        expect(counts).toMatchObject({status: 'ok', totalThreads: 1, matchingMessages: 1});
        expect(counts).not.toHaveProperty('items');
        expect(await invoke('superadmin_query_mail', {mode: 'items', subjectPattern: 'Qwen4'}))
            .toMatchObject({status: 'invalid_query', code: 'MAIL_QUERY_INVALID'});
        expect(JSON.stringify(selected)).not.toContain('PRIVATE');
        const request = {action: 'mail.delete' as const, target: selected.items[0].ref};
        await expect(f.service.proposeAction({...request, sessionId: session.sessionId})).rejects.toMatchObject({code: 'EACCES'});
        expect(await invoke('superadmin_propose_action', request)).toMatchObject({status: 'needs_clarification', code: 'MAIL_MATCH_REQUIRED'});
        const scoped = vi.fn(), other = vi.fn(), general = vi.fn();
        const subscriptions = [f.service.onChange(scoped, undefined, session.sessionId),
            f.service.onChange(other, undefined, 'other'), f.service.onChange(general)];
        const proposal = await invoke('superadmin_propose_batch_action', {action: 'mail.delete', mailMatch: {field: 'subject', term: 'Fujitsu PHOTON'}});
        subscriptions.forEach(stop => stop());
        expect(scoped).toHaveBeenCalledWith(expect.objectContaining({kind:'confirmation',publishedAt:expect.any(Number),
            proposal:expect.objectContaining({requestId:proposal.requestId,sessionId:session.sessionId})}));
        expect(other.mock.calls.some(([e])=>e.kind==='confirmation')).toBe(false);
        expect(general.mock.calls.some(([e])=>e.proposal)).toBe(false);
        const confirmation = (await f.service.getConfirmation(proposal.requestId))!;
        expect(confirmation.items[0].targetTitle).toContain('Fujitsu PHOTON');
        expect(await archive.driver.exists('/mailbox/first.email')).toBe(true);
        const approved = {requestId: confirmation.requestId, expectedDigest: confirmation.digest};
        const receipt = await f.service.confirmAction(approved);
        expect(receipt.status).toBe('succeeded');
        await expect(f.service.confirmAction(approved)).resolves.toEqual(receipt);
        expect(await archive.driver.exists('/mailbox/first.email')).toBe(false);
        expect(await archive.driver.exists('/mailbox/second.email')).toBe(true);
        const lifecycle = await mailLifecycle(f.vfs), write = vi.fn(async () => {});
        await expect(lifecycle.publish('/mailbox/first.email', write)).resolves.toBe('suppressed');
        expect(write).not.toHaveBeenCalled();
        vi.spyOn(Date, 'now').mockReturnValue(start + 95 * 86_400_000);
        try {
            const store = new SuperadminStore(await f.vfs.openFileSystem('/'));
            await lifecycle.maintain(async () => {}, row => store.retireMailOperation(row.confirmationId, row.operationId));
        }
        finally {vi.restoreAllMocks();}
        await expect(lifecycle.readOperation(receipt.operationId)).resolves.toBeUndefined();
        await expect(f.service.getConfirmation(confirmation.requestId)).resolves.toBeUndefined();
        await expect(lifecycle.publish('/mailbox/first.email', write)).resolves.toBe('suppressed');
    });

    it('requires an explicit mail field and freezes an entire matched set in one confirmation', async () => {
        const f = await setupFixture(), session = await f.service.createSessionDraft({title: 'Mail selection scope'});
        const archive = await f.vfs.openFileSystem('/home/admin/emails');
        for (let i = 0; i < 53; i++) await archive.driver.createFile({parentPath: '/source', name: i + '.email', recursive: true,
            content: `Subject: Qwen4 ${i}\nFrom: Example <safe@example.test>\n\nText`});
        await archive.driver.createFile({parentPath: '/source', name: 'sender.email', content: 'Subject: Keep\nFrom: qwen4@example.test\n\nText'});
        await archive.driver.createFile({parentPath: '/source', name: 'body.email', content: 'Subject: Keep\nFrom: safe@example.test\n\nqwen4'});
        const invoke = async (args: Record<string, unknown>) => JSON.parse(await f.tools.find(tool => tool.meta.id === 'superadmin_propose_batch_action')!
            .invoke({action: 'mail.delete', ...args}, {sessionId: session.sessionId, abortSignal: new AbortController().signal} as never) as string);
        expect(await invoke({})).toMatchObject({status: 'needs_clarification', code: 'MAIL_MATCH_REQUIRED'});
        expect(await f.service.listConfirmations({sessionId: session.sessionId})).toEqual([]);
        const request = {mailMatch: {field: 'subject', term: 'qwen4'}};
        const [subject, replay] = await Promise.all([invoke(request), invoke(request)]);
        expect(subject).toMatchObject({status: 'pending_confirmation', matched: 53});
        expect(replay.requestId).toBe(subject.requestId);
        const card = (await f.service.getConfirmation(subject.requestId))!;
        expect(card.params).toEqual({matchField: 'subject', matchTerm: 'qwen4'});
        expect(card.items).toHaveLength(53);
        for (const field of ['sender', 'body']) {
            const preview = await invoke({mailMatch: {field, term: 'qwen4'}});
            expect(preview).toMatchObject({status: 'pending_confirmation', matched: 1});
            expect((await f.service.getConfirmation(preview.requestId))?.items[0]?.targetTitle).toContain('Keep');
        }
        expect(await archive.driver.exists('/source/0.email')).toBe(true);
    });

    it('resumes an admitted mail cleanup after losing the in-memory confirmation job', async () => {
        const f = await setupFixture(), session = await f.service.createSessionDraft({title: 'Resume cleanup'});
        const archive = await f.vfs.openFileSystem('/home/admin/emails');
        await archive.driver.createFile({parentPath: '/source', name: 'resume.email', recursive: true, content: 'Subject: Resume\n\nBody'});
        const signal = new AbortController().signal;
        const page = await f.service.readMailArchive({mode: 'messages', subjectPattern: 'Resume'}, signal, session.sessionId);
        if (!('items' in page) || !Array.isArray(page.items)) throw new Error('Missing mail evidence');
        const target = page.items[0].ref;
        const card = await f.service.proposeToolBatchAction({action: 'mail.delete', targets: [target], sessionId: session.sessionId});
        const store = new SuperadminStore(await f.vfs.openFileSystem('/'));
        const row = await store.updateConfirmation(card.requestId, current => ({
            ...current!, status: 'confirmed', background: true, confirmedBy: card.initiatorId, confirmedAt: Date.now(),
        }));
        const mail = await mailLifecycle(f.vfs);
        await mail.admitBatch([{path: '/source/resume.email', sessionId: session.sessionId, batch: true,
            revision: String(row.items[0].expectedRevisions.controlRevision), confirmationId: row.requestId,
            operationId: row.items[0].operationId}], row.operationId, async () => {});
        await expect(archive.driver.exists('/source/resume.email')).resolves.toBe(true);
        await f.service.confirmation.recover();
        const receipt = await f.service.confirmAction({requestId: row.requestId, expectedDigest: row.digest});
        expect(receipt).toMatchObject({operationId: row.operationId, status: 'succeeded', items: [{status: 'succeeded'}]});
        await expect(archive.driver.exists('/source/resume.email')).resolves.toBe(false);
    });

    it('publishes mail material files without exposing headers and scopes a reference to its parent Session', async () => {
        const f = await setupFixture();
        const parent = await f.service.createSessionDraft({title: 'Mail materials'});
        const other = await f.service.createSessionDraft({title: 'Other'});
        const archive = await f.vfs.openFileSystem('/home/admin/emails');
        const window = {startUtc: '2026-12-04T00:00:00Z', endUtc: '2026-12-05T00:00:00Z'};
        await archive.driver.createFile({parentPath: '/source', name: 'one.email', recursive: true,
            content: 'Subject: PRIVATE_HEADER\nDate: Fri, 04 Dec 2026 08:00:00 GMT\n\nPRIVATE_BODY'});
        await archive.driver.createFile({parentPath: '/source', name: 'undated.email', content: 'Subject: UNDATED_HEADER\n\nUndated'});
        const signal = new AbortController().signal;
        const execution = {sessionId: parent.sessionId, taskId: 'task', effectId: 'export'};
        const result = await f.service.exportMailMaterials(window, signal, execution);
        expect(result).toMatchObject({status: 'ok', fileCount: 1, exportedThreads: 1, evidenceFields: ['subject', 'sender'],
            timeWindowAppliedBy: 'mail-archive-date-index', warnings: ['MAIL_MESSAGE_DATE_MISSING']});
        expect(JSON.stringify(result)).not.toContain('PRIVATE_HEADER');
        if (result.status !== 'ok') throw new Error('Material not published');
        const manifestBlob = await f.repository.readSessionAsset(parent.sessionId, result.manifestUrl);
        const manifest = JSON.parse(await manifestBlob!.text());
        const input = await (await f.repository.readSessionAsset(parent.sessionId, manifest.files[0].name))!.text();
        expect(input).toContain('PRIVATE_HEADER');
        expect(input).not.toContain('PRIVATE_BODY');
        expect(input).not.toContain('UNDATED_HEADER');
        const evidence = await f.service.readMailArchive({mode: 'messages', materialId: result.materialId, keywords: ['PRIVATE_HEADER']}, signal, parent.sessionId);
        expect(evidence).toMatchObject({matchingMessages: 1, items: [{ref: {kind: 'mail-message'}, subject: 'PRIVATE_HEADER'}]});
        const evidenceCount = await f.service.readMailArchive({mode: 'summary', materialId: result.materialId, keywords: ['PRIVATE_HEADER']}, signal, parent.sessionId);
        expect(evidenceCount).toMatchObject({matchingMessages: 1, totalThreads: 1});
        expect(evidenceCount).not.toHaveProperty('items');
        await expect(f.service.readMailArchive({mode: 'messages', materialId: result.materialId}, signal, other.sessionId))
            .rejects.toThrow('unavailable in the requesting Session');
        expect(await f.service.exportMailMaterials(window, signal, execution)).toEqual(result);
        await expect(f.service.exportMailMaterials({...window, search: 'other'}, signal, execution)).rejects.toThrow('identity was reused');
        await expect(f.service.summarizeMaterials({materialId: result.materialId, task: 'Summarize'}, signal,
            {...execution, sessionId: other.sessionId, effectId: 'report'})).rejects.toThrow('unavailable in the requesting Session');
    });

    it('continues mail exports in the same Session with the frozen source and three-day window', async () => {
        const f = await setupFixture(), {sessionId} = await f.service.createSessionDraft({title: 'Mail pagination'});
        const other = await f.service.createSessionDraft({title: 'Other'});
        const archive = await f.vfs.openFileSystem('/home/admin/emails'), signal = new AbortController().signal;
        const date = new Date(Date.now() - 60_000).toUTCString();
        for (let i = 0; i < 202; i++) await archive.driver.createFile({parentPath: '/source', name: i + '.email', recursive: true,
            content: 'Subject: Digest ' + i + '\nDate: ' + date + '\n\nBody'});
        const queryTool = f.tools.find(row => row.meta.id === 'superadmin_query_mail')!;
        const sample = JSON.parse(await queryTool.invoke({limit: 1}, {sessionId, abortSignal: signal} as never) as string);
        const filters = {days: 3, sourceId: sample.items[0].sourceId as string, search: 'Digest'};
        const run = (query: Parameters<typeof f.service.exportMailMaterials>[0], effectId: string, owner = sessionId) =>
            f.service.exportMailMaterials(query, signal, {sessionId: owner, taskId: 'pagination', effectId});
        const first = await run(filters, 'first');
        if (first.status !== 'ok') throw new Error('First mail export unavailable');
        expect(first).toMatchObject({status: 'ok', exportedThreads: 200, nextCursor: first.materialId});
        const second = await run({cursor: first.materialId}, 'second');
        expect(second).toMatchObject({status: 'ok', exportedThreads: 2, timeWindow: first.timeWindow});
        expect(second).not.toHaveProperty('nextCursor');
        expect(await run({cursor: first.materialId, days: 4}, 'changed')).toMatchObject({code: 'MAIL_CURSOR_FILTERS_CHANGED'});
        await expect(run({cursor: first.materialId}, 'other', other.sessionId)).rejects.toMatchObject({code: 'ENOENT'});
        const blob = await f.repository.readSessionAsset(sessionId, first.manifestUrl);
        const legacy = JSON.parse(await blob!.text()).continuation.cursor as string;
        expect(await run({cursor: legacy}, 'legacy-missing-filters')).toMatchObject({code: 'MAIL_CURSOR_FILTERS_CHANGED'});
        expect(await run({...filters, cursor: legacy}, 'legacy-same-filters')).toMatchObject({status: 'ok', exportedThreads: 2});
    }, 20000);

    it('keeps a report child visible while denying inherited management tools and instructions', async () => {
        const f = await setupFixture();
        const parent = await f.service.createSessionDraft({title: 'Parent'});
        const child = await f.service.createSessionDraft({title: 'Report child'});
        const store = new SuperadminStore(await f.vfs.openFileSystem('/'));
        await store.updateSession(child.sessionId, 'admin', saved => ({...saved, analysisOnly: true}));
        expect(await f.service.openSession(child.sessionId)).toBeDefined();
        expect((await f.service.conversationContext(child.sessionId))?.managedToolIds).toEqual([]);
        expect((await f.service.conversationContext(child.sessionId))?.hostInstructions).not.toContain('superadmin_query_mail');
        await expect(f.service.authorizeToolRequest('superadmin_query_mail', child.sessionId))
            .rejects.toMatchObject({remoteCode: 'SUPERADMIN_REPORT_TOOLS_DENIED'});
        await expect(f.service.authorizeToolRequest('superadmin_read_mail_body', child.sessionId))
            .rejects.toMatchObject({remoteCode: 'SUPERADMIN_REPORT_TOOLS_DENIED'});
        await expect(f.service.authorizeToolRequest('WebSearch', child.sessionId))
            .rejects.toMatchObject({remoteCode: 'SUPERADMIN_REPORT_TOOLS_DENIED'});
        expect(await f.service.allowedToolIdsForSession(parent.sessionId)).toContain('superadmin_export_mail_materials');
    });

    it('isolates superadmin tools to bound superadmin sessions and respects view/operate/tool-whitelist intersection', async () => {
        const f = await setupFixture({
            toolAllowed: id => id !== 'superadmin_read_project_file',
        });
        const ordinarySession = await f.repository.createSession('Ordinary Project Chat');
        const saSession = await f.service.createSessionDraft({ title: 'SA Ops' });

        expect(await f.service.isSuperadminSession(ordinarySession)).toBe(false);
        expect(await f.service.isSuperadminSession(saSession.sessionId)).toBe(true);

        // Ordinary session cannot obtain or run superadmin tools
        expect(await f.service.allowedToolIdsForSession(ordinarySession)).toEqual([]);
        await expect(f.service.authorizeToolRequest('superadmin_list_resources', ordinarySession)).rejects.toMatchObject({
            remoteCode: 'SUPERADMIN_SESSION_REQUIRED',
        });
        const listTool = f.tools.find(t => t.meta.id === 'superadmin_list_resources')!;
        await expect(listTool.invoke({}, { sessionId: ordinarySession, taskId: 't1', abortSignal: new AbortController().signal } as never))
            .rejects.toMatchObject({ remoteCode: 'SUPERADMIN_SESSION_REQUIRED' });

        // Superadmin session gets intersection with tool whitelist (excludes superadmin_read_project_file)
        const allowed = await f.service.allowedToolIdsForSession(saSession.sessionId);
        expect(allowed).toContain('superadmin_list_resources');
        expect(allowed).toContain('superadmin_kanban_activity');
        expect(allowed).toContain('superadmin_propose_action');
        expect(allowed).not.toContain('superadmin_read_project_file');

        // Ordinary dangerous tools like Bash are denied inside superadmin sessions
        await expect(f.service.authorizeToolRequest('Bash', saSession.sessionId)).rejects.toMatchObject({
            remoteCode: 'SUPERADMIN_TOOL_RESTRICTED',
        });

        // Proposal tool only creates pending_confirmation and executes inside superadmin session
        const proposeTool = f.tools.find(t => t.meta.id === 'superadmin_propose_action')!;
        const rawOut = await proposeTool.invoke({
            action: 'session.create',
            target: { kind: 'project', scope: 'local:admin', id: 'local' },
            params: { prompt: 'Check status' },
        }, { sessionId: saSession.sessionId, taskId: 't2', abortSignal: new AbortController().signal } as never);
        const parsed = JSON.parse(rawOut as string) as { status: string; confirmation: { requestId: string } };
        expect(parsed.status).toBe('pending_confirmation');
        expect(await f.service.listConfirmations({ status: 'pending' })).toHaveLength(1);
    });

    it('projects the initial user prompt and actual response time from the owned Session', async () => {
        const f = await setupFixture();
        const draft = await f.service.createSessionDraft();
        f.setPermissions(true, false);
        const changes = vi.fn();
        const unsubscribe = f.service.onChange(changes);
        const policy = await f.service.conversationContext(draft.sessionId);
        expect(policy?.hostInstructions).toContain('read that session once');
        expect(policy?.hostInstructions).not.toContain('superadmin_propose_swarm');
        expect(policy?.hostInstructions).not.toContain('NebulaAI');
        expect(policy?.managedToolIds).toContain('superadmin_list_resources');
        expect(policy?.managedToolIds).not.toContain('superadmin_propose_action');

        const responseAt = Date.now(), log = new RoundLog(f.repository, draft.sessionId);
        await log.append('main', {id: 'first', sessionId: draft.sessionId, historyParentIds: [], executions: [],
            input: [{role: 'user', content: '  当前工作台状态如何\n  给一个摘要  '}],
            output: [{role: 'assistant', content: 'Summary'}], createdAt: responseAt, completedAt: responseAt,
            status: 'completed', origin: 'user'});
        expect(await f.service.listSessions()).toEqual([expect.objectContaining({sessionId: draft.sessionId,
            title: '当前工作台状态如何 给一个摘要', lastResponseAt: responseAt, isDraft: false})]);
        expect(changes).toHaveBeenCalledWith(expect.objectContaining({kind: 'session', resourceId: draft.sessionId}));
        f.setPermissions(true, true);
        await f.service.renameSession(draft.sessionId, 'Operations');
        expect(await f.service.openSession(draft.sessionId)).toMatchObject({title: 'Operations', lastResponseAt: responseAt});
        f.setPermissions(false, false);
        await expect(f.service.conversationContext(draft.sessionId)).rejects.toMatchObject({code: 'EACCES'});
        unsubscribe();
    });

    it('replaces a provisional date title on the first user turn and preserves the same title when explicitly supplied', async () => {
        const {service, repository} = await setupFixture();
        const draft = await service.createSessionDraft();
        expect(draft.title).toBe(formatDefaultFileTitle(new Date(draft.createdAt)));
        const custom = await service.createSessionDraft({title: draft.title});
        const text = '测试状态'.repeat(10);
        for (const {sessionId} of [draft, custom]) {
            await new RoundLog(repository, sessionId).append('main', {id: 'first', sessionId, historyParentIds: [], executions: [],
                input: [{role: 'user', content: text}], output: [], createdAt: Date.now(), status: 'running', origin: 'user'});
        }
        expect(await service.openSession(draft.sessionId)).toMatchObject({title: text.slice(0, 32) + '…'});
        expect(await service.openSession(custom.sessionId)).toMatchObject({title: custom.title});
    });

    it('resumes a saved composer and leaves accepted or running conversations alone', async () => {
        const {service, repository, kernel} = await setupFixture();
        const saved = await service.createSessionDraft();
        await service.renameSession(saved.sessionId, 'Saved draft');
        await repository.updateUIState(saved.sessionId, {branchDrafts: {main: {inputText: 'Unsent prompt'}}});
        const empty = await service.createSessionDraft();
        const open = (sessionId?: string, preferredSessionId?: string) =>
            service.createSessionDraft({sessionId, preferredSessionId, reuseUnsent: true});
        expect((await open()).sessionId).toBe(saved.sessionId);
        expect((await open(undefined, empty.sessionId)).sessionId).toBe(empty.sessionId);

        const queue = await kernel.openSession(saved.sessionId);
        await queue.setShared('conversation/instructions', {schemaVersion: 1, sessionId: saved.sessionId,
            paused: false, items: [], accepted: [{id: 'sent', digest: 'a'.repeat(64)}]});
        expect((await open(undefined, saved.sessionId)).sessionId).toBe(empty.sessionId);

        await new RoundLog(repository, empty.sessionId).append('main', {id: 'first', sessionId: empty.sessionId,
            historyParentIds: [], executions: [], input: [{role: 'user', content: 'Sent'}], output: [],
            createdAt: Date.now(), status: 'running', origin: 'user'});
        const [first, second] = await Promise.all([open('composer-a', empty.sessionId), open('composer-b', empty.sessionId)]);
        expect(first.sessionId).toBe(second.sessionId);
        expect([saved.sessionId, empty.sessionId]).not.toContain(first.sessionId);
        expect(await service.listSessions()).toHaveLength(3);
        expect((await open(first.sessionId)).sessionId).toBe(first.sessionId);
    });

    it('omits a dangling management binding from the session directory', async () => {
        const {service} = await setupFixture();
        await service.store.saveSession({sessionId: 'missing', ownerId: 'admin', title: 'Orphaned',
            createdAt: 100, updatedAt: 100, isDraft: true});
        expect(await service.listSessions()).toEqual([]);
    });

    it('reads project documents read-only and blocks traversal, credential paths, and post-revocation reads', async () => {
        const f = await setupFixture();
        const projectRef: ResourceRef = { kind: 'project', scope: 'local:admin', id: 'local' };

        const ok = await f.service.readProjectFile({ projectRef, path: 'README.md', maxBytes: 12 });
        expect(ok.content).toBe('# Local Proj');
        expect(ok.truncated).toBe(true);
        expect(ok.source).toBe('local');

        await expect(f.service.readProjectFile({ projectRef, path: '../secret.txt' })).rejects.toThrow();
        await expect(f.service.readProjectFile({ projectRef, path: '.nestos/private/token.txt' })).rejects.toThrow();
        await expect(f.service.readProjectFile({ projectRef, path: '.env' })).rejects.toThrow();
        await expect(f.service.readProjectFile({ projectRef, path: 'certs/server.key' })).rejects.toThrow();

        // Revoke permissions -> immediate denial
        f.setPermissions(false, false);
        await expect(f.service.readProjectFile({ projectRef, path: 'README.md' })).rejects.toMatchObject({
            remoteCode: 'SUPERADMIN_PERMISSION_DENIED',
        });
    });

    it('refuses to attach a superadmin binding to an existing project session', async () => {
        const f = await setupFixture();
        const ordinary = await f.repository.createSession('Existing ordinary session');
        await expect(f.service.createSessionDraft({sessionId: ordinary})).rejects.toMatchObject({code: 'EEXIST'});
        expect(await f.service.isSuperadminSession(ordinary)).toBe(false);
        expect((await f.repository.getManifest(ordinary)).title).toBe('Existing ordinary session');
    });

    it('supports structured filtering, bounded 500-item scan reporting, cursor invalidation on revocation, and Cells degradation', async () => {
        const f = await setupFixture({ remoteOffline: true, remoteProfileFails: true });
        // Seed 505 runs in store
        for (let i = 0; i < 505; i++) {
            await f.service.store.saveRun({
                runId: `run-${i}`,
                ownerId: 'admin',
                operationId: `op-${i}`,
                scheduledAt: 1_700_000_000_000 + i * 1000,
                createdAt: 1_700_000_000_000 + i * 1000,
                updatedAt: 1_700_000_000_000 + i * 1000,
                target: { kind: 'project', scope: 'local:admin', id: i % 2 === 0 ? 'local' : 'x1' },
                profileId: i % 2 === 0 ? undefined : 'dsh',
                stage: i % 3 === 0 ? 'failed' : 'succeeded',
                errorCode: i % 3 === 0 ? 'ERR_TIMEOUT' : undefined,
                slotHeld: false,
            });
        }

        // Projects list degrades gracefully when x1 is offline
        const projPage = await f.service.listResources({ kind: 'project' });
        expect(projPage.items.some(item => item.ref.id === 'local')).toBe(true);
        expect(projPage.degradedSources?.length).toBeGreaterThan(0);

        // Unfiltered runs scan caps at 500 and marks incomplete
        const allRuns = await f.service.listResources({ kind: 'run', limit: 20 });
        expect(allRuns.complete).toBe(false);
        expect(allRuns.countExact).toBe(false);
        expect(allRuns.scanned).toBe(505);
        expect(allRuns.nextCursor).toBeTruthy();

        // Filtered runs count accurately
        const filteredRuns = await f.service.listResources({
            kind: 'run',
            projectId: 'x1',
            profile: 'dsh',
            status: 'failed',
            errorCode: 'ERR_TIMEOUT',
        });
        expect(filteredRuns.complete).toBe(true);
        expect(filteredRuns.countExact).toBe(true);
        expect(filteredRuns.items.every(i => i.projectId === 'x1' && i.status === 'failed')).toBe(true);

        // Permission revision change invalidates old pagination cursor
        f.setPermissions(true, true);
        await new Promise(resolve => setTimeout(resolve, 10));
        await expect(f.service.listResources({ kind: 'run', limit: 20, cursor: allRuns.nextCursor })).rejects.toThrow('permissions changed');
    });

    it('handles single & batch confirmations, idempotency, forbidden params, conflict detection, and revocation invalidation', async () => {
        const f = await setupFixture();
        // Forbidden parameter keys rejected
        await expect(f.service.proposeAction({
            action: 'session.create',
            target: { kind: 'project', scope: 'local:admin', id: 'local' },
            params: { shell: 'rm -rf /' },
        })).rejects.toThrow('Forbidden parameter');

        // Incomplete query batch rejected
        await expect(f.service.proposeBatchAction({
            action: 'schedule.pause',
            targets: [{ kind: 'schedule', scope: 'user:admin', id: 's1' }],
            queryComplete: false,
        })).rejects.toMatchObject({ remoteCode: 'BATCH_QUERY_INCOMPLETE' });

        // Create two active schedules
        const s1 = await f.service.scheduler.createFromProposal({
            title: 'S1',
            targetProjectRef: { kind: 'project', scope: 'local:admin', id: 'local' },
            trigger: { kind: 'once', runAtUtc: new Date(Date.now() + 600_000).toISOString() },
        }, 1);
        const s2 = await f.service.scheduler.createFromProposal({
            title: 'S2',
            targetProjectRef: { kind: 'project', scope: 'local:admin', id: 'local' },
            trigger: { kind: 'once', runAtUtc: new Date(Date.now() + 600_000).toISOString() },
        }, 1);

        // Session A proposes batch pause for S1 & S2
        const batch = await f.service.proposeBatchAction({
            action: 'schedule.pause',
            targets: [
                { kind: 'schedule', scope: 'user:admin', id: s1.scheduleId },
                { kind: 'schedule', scope: 'user:admin', id: s2.scheduleId },
            ],
        });
        expect(batch.isBatch).toBe(true);
        expect(batch.items).toHaveLength(2);

        await f.service.scheduler.pause(s2.scheduleId);
        await expect(f.service.confirmAction({requestId: batch.requestId, expectedDigest:'wrong'})).rejects.toMatchObject({code:'ECONFLICT'});
        const batchRequest = {requestId: batch.requestId, expectedDigest: batch.digest};
        const receipt = await f.service.confirmAction(batchRequest);
        expect(receipt.status).toBe('partial');
        expect(receipt.items.map(item => item.status)).toEqual(['succeeded', 'conflict']);
        expect(await f.service.confirmAction(batchRequest)).toEqual(receipt);
        expect((await f.service.getSchedule(s1.scheduleId))?.status).toBe('paused');

        // Revocation invalidates pending confirmation & active schedules
        const s3 = await f.service.scheduler.createFromProposal({
            title: 'S3',
            targetProjectRef: { kind: 'project', scope: 'local:admin', id: 'local' },
            trigger: { kind: 'once', runAtUtc: new Date(Date.now() + 600_000).toISOString() },
        }, 1);
        const pending = await f.service.proposeAction({
            action: 'schedule.pause',
            target: { kind: 'schedule', scope: 'user:admin', id: s3.scheduleId },
        });
        f.setPermissions(true, false);
        await vi.waitFor(async () => {
            expect((await f.service.getConfirmation(pending.requestId))?.status).toBe('invalidated');
        });
        expect((await f.service.getSchedule(s3.scheduleId))?.status).toBe('needs_reconfirmation');
    });

    it('recovers approved items without replaying an operation whose submission already began', async () => {
        const f = await setupFixture();
        const schedule = await f.service.scheduler.createFromProposal({
            title: 'Recovery fixture',
            targetProjectRef: {kind: 'project', scope: 'local:admin', id: 'local'},
            trigger: {kind: 'once', runAtUtc: new Date(Date.now() + 600_000).toISOString()},
        }, 1);
        const proposal = await f.service.proposeAction({action: 'schedule.pause', target: {
            kind: 'schedule', scope: 'user:admin', id: schedule.scheduleId,
        }});
        await f.service.store.updateConfirmation(proposal.requestId, () => ({
            ...proposal, status: 'confirmed', confirmedAt: Date.now(), confirmedBy: 'admin',
            items: proposal.items.map(item => ({...item, dispatchStarted: true})),
        }));
        await f.service.confirmation.recover();
        expect((await f.service.getConfirmation(proposal.requestId))?.receipt?.items[0]).toMatchObject({
            operationId: proposal.items[0].operationId, status: 'unknown',
        });
        expect((await f.service.getSchedule(schedule.scheduleId))?.status).toBe('active');
    });

    it('enforces DSH readonly isolation, reconciles unknown outcomes, cancels with slot release, abandons safely, and prunes history', async () => {
        const f = await setupFixture({ limits: { maxActiveSchedulesPerUser: 2, minIntervalMs: 60_000 } });

        // Unattended DSH schedule without readonlyIsolated is rejected
        await expect(f.service.scheduler.createFromProposal({
            title: 'Unsafe DSH',
            targetProjectRef: { kind: 'project', scope: 'cells:srv-1', id: 'x1' },
            trigger: { kind: 'once', runAtUtc: new Date(Date.now() + 60_000).toISOString() },
            profileId: 'dsh',
            unattended: true,
            readonlyIsolated: false,
        }, 1)).rejects.toMatchObject({ remoteCode: 'DSH_READONLY_ISOLATION_REQUIRED' });

        await expect(f.service.scheduler.createFromProposal({
            title: 'Unverified DSH',
            targetProjectRef: {kind:'project', scope:'cells:srv-1', id:'x1'},
            trigger: {kind:'interval', intervalMs:60_000},
            profileId: 'dsh',
            readonlyIsolated: true,
        }, 1)).rejects.toMatchObject({remoteCode:'DSH_READONLY_ISOLATION_REQUIRED'});
        const parameters = {operationId:'manual-remote-test', target:{kind:'project', scope:'cells:srv-1', id:'x1'} as const, profileId:'dsh', prompt:'Inspect project'};
        const run1 = await f.service.dispatcher.dispatchSession(parameters);
        expect(run1.stage).toBe('accepted');
        expect(run1.targetSessionUrl).toBe('#/workbench/x1/session/harness/dsh/native-sess-1');
        expect((await f.service.dispatcher.dispatchSession(parameters)).runId).toBe(run1.runId);

        f.setNativeState({status:'idle'});
        expect(await f.service.reconcileRun(run1.runId)).toMatchObject({stage:'unknown', slotHeld:true});
        f.setNativeState({status:'idle',lastTurnId:'turn-1',lastTurnResult:'completed',writerLock:{status:'not-held'}});
        expect(await f.service.reconcileRun(run1.runId)).toMatchObject({stage:'succeeded', slotHeld:false});

        // Cancel a held remote run
        const activeRun = await f.service.dispatcher.dispatchSession({
            operationId: 'op-cancel-test',
            target: { kind: 'project', scope: 'cells:srv-1', id: 'x1' },
            profileId: 'dsh',
            prompt: 'Long running',
        });
        const cancelled = await f.service.dispatcher.cancelRun(activeRun.runId);
        expect(f.getInterruptCount()).toBe(1);
        expect(cancelled.stage).toBe('cancelled');
        expect(cancelled.slotHeld).toBe(false);

        // Abandon an unknown run -> keeps unknown & slotHeld: true
        const unknownRun = await f.service.store.saveRun({
            runId: 'run-unknown-1',
            ownerId: 'admin',
            operationId: 'op-unknown-1',
            scheduledAt: Date.now(),
            createdAt: Date.now(),
            updatedAt: Date.now(),
            target: { kind: 'project', scope: 'cells:srv-1', id: 'x1' },
            stage: 'unknown',
            slotHeld: true,
        }).then(() => f.service.dispatcher.abandonRun('run-unknown-1', 'Cells node offline > 24h'));
        expect(unknownRun.stage).toBe('unknown');
        expect(unknownRun.slotHeld).toBe(true);
        expect(unknownRun.abandonedReason).toBe('Cells node offline > 24h');

        // 90-day pruning trims settled old runs while preserving held runs
        await f.service.store.saveRun({
            runId: 'run-old-settled',
            ownerId: 'admin',
            operationId: 'op-old-settled',
            scheduledAt: Date.now() - 100 * 86400_000,
            createdAt: Date.now() - 100 * 86400_000,
            updatedAt: Date.now() - 100 * 86400_000,
            target: { kind: 'project', scope: 'local:admin', id: 'local' },
            prompt: undefined,
            errorMessage: 'old details',
            stage: 'failed',
            slotHeld: false,
        } as never);
        const prunedCount = await f.service.store.pruneHistory(Date.now(), 90);
        expect(prunedCount).toBeGreaterThanOrEqual(1);
        const oldRun = await f.service.getRun('run-old-settled');
        expect(oldRun?.pruned).toBe(true);
        expect(oldRun?.operationId).toBe('op-old-settled');
        expect(oldRun?.errorMessage).toBeUndefined();
        expect((await f.service.getRun('run-unknown-1'))?.pruned).toBeUndefined();
    });
});

it('runs the Kanban report as a read-only tool in a bound view-only superadmin session', async () => {
    const {service, tools, setPermissions, repository} = await setupFixture({kanban: {
        catalog: vi.fn(async () => []),
    } as unknown as KanbanClient});
    const {sessionId} = await service.createSessionDraft();
    const ordinary = await repository.createSession('Ordinary conversation');
    const tool = tools.find(candidate => candidate.meta.id === 'superadmin_kanban_activity')!;
    const run = (id: string) => tool.invoke({days: 7}, {sessionId: id, taskId: 'kanban-report', abortSignal: new AbortController().signal} as never);
    setPermissions(true, false);
    const allowed = await service.allowedToolIdsForSession(sessionId);
    expect(allowed).toContain(tool.meta.id);
    expect(allowed).not.toContain('superadmin_propose_action');
    await expect(run(ordinary)).rejects.toMatchObject({remoteCode: 'SUPERADMIN_SESSION_REQUIRED'});
    expect(JSON.parse(await run(sessionId) as string)).toMatchObject({complete: true, boardCount: 0});
    setPermissions(false, false);
    await expect(run(sessionId)).rejects.toMatchObject({code: 'EACCES'});
});

it('reports notes from the Notes navigation with independent creation and edit dates', async () => {
    const {service, tools, vfs, repository, setPermissions} = await setupFixture();
    const {sessionId} = await service.createSessionDraft();
    const ordinary = await repository.createSession('Ordinary conversation');
    const files = await vfs.openFileSystem('/home/admin/notes');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-01T03:00:00Z'));
    try {
        await files.driver.createFile({parentPath: '/weekly', name: '已有.md', content: 'Older note body', recursive: true});
        await files.driver.createFile({parentPath: '/', name: '未改.md', content: 'Inactive note body'});
        clock.mockReturnValue(Date.parse('2026-12-03T02:00:00Z'));
        await files.driver.writeContent('/weekly/已有.md', 'Edited note body');
        await files.driver.createFile({parentPath: '/weekly', name: '新建.md', content: 'New note body', metadata: {title: '每周整理'}});
        await files.driver.createFile({parentPath: '/weekly', name: '受保护.md', content: 'Protected note body', metadata: {isProtected: true}});
        await files.driver.createFile({parentPath: '/.nestos', name: '内部.md', content: 'Internal note body', recursive: true});
        const privateFiles = await vfs.openFileSystem('/home/admin/private');
        await privateFiles.driver.createFile({parentPath: '/', name: '私密.md', content: 'Private nav body', recursive: true});
        clock.mockReturnValue(Date.parse('2026-12-03T03:00:00Z'));
        setPermissions(true, false);
        const tool = tools.find(candidate => candidate.meta.id === 'superadmin_note_activity')!;
        const run = (id: string) => tool.invoke({}, {sessionId: id, taskId: 'note-report', abortSignal: new AbortController().signal} as never);
        expect((await service.conversationContext(sessionId))?.hostInstructions).toContain(tool.meta.id);
        expect(await service.allowedToolIdsForSession(sessionId)).toContain(tool.meta.id);
        await expect(run(ordinary)).rejects.toMatchObject({remoteCode: 'SUPERADMIN_SESSION_REQUIRED'});
        const report = await run(sessionId) as string;
        expect(report).not.toContain('note body');
        expect(JSON.parse(report)).toMatchObject({navigation: 'notes', count: 2, created: 1, updated: 1, complete: true,
            items: [{title: '已有.md', createdInWindow: false, updatedInWindow: true},
                {title: '每周整理', url: '#/notes/%2Fweekly%2F%E6%96%B0%E5%BB%BA.md', createdInWindow: true, updatedInWindow: false}]});
        setPermissions(false, false);
        expect(JSON.parse(await run(sessionId) as string)).toMatchObject({status: 'unavailable'});
    } finally {clock.mockRestore();}
});

it('recovers a cross-board follow-up and sends the resolved ID for a named decision query', async () => {
    const headers = [{id: 'development', title: '开发'}, {id: 'same-1', title: '同名'}, {id: 'same-2', title: '同名'}];
    const snapshot = vi.fn(async () => ({page: {items: [], total: 0}}));
    const {service, tools} = await setupFixture({kanban: {boardHeaders: async () => headers, decisionSnapshot: snapshot,
        records: async () => ({items: [], total: 0, revision: 1}), query: async () => ({items: [], total: 0, revision: 1})} as unknown as KanbanClient});
    const {sessionId} = await service.createSessionDraft();
    const context = {sessionId, abortSignal: AbortSignal.timeout(5000)} as never;
    const list = tools.find(tool => tool.meta.id === 'superadmin_list_resources')!;
    const report = tools.find(tool => tool.meta.id === 'superadmin_kanban_activity')!;
    const recovery = JSON.parse(await list.invoke({kind: 'kanban-decision', status: 'pending'}, context));
    expect(recovery).toMatchObject({status: 'needs_board_selection', code: 'KANBAN_BOARD_REQUIRED', verificationQuery: {input: {focus: 'verification'}}});
    expect(snapshot).not.toHaveBeenCalled();
    const ambiguous = JSON.parse(await list.invoke({kind: 'kanban-decision', boardName: '同名'}, context));
    expect(ambiguous).toMatchObject({code: 'KANBAN_BOARD_AMBIGUOUS', boards: headers.slice(1)});
    expect(snapshot).not.toHaveBeenCalled();
    expect(JSON.parse(await list.invoke({kind: 'kanban-decision', boardName: '开发', status: 'pending'}, context))).toMatchObject({code: 'KANBAN_DECISION_STATE_INVALID'});
    expect(JSON.parse(await list.invoke({kind: 'kanban-decision', boardName: '开发', status: 'waiting-verification'}, context))).toMatchObject({items: []});
    expect(snapshot).toHaveBeenCalledExactlyOnceWith('development', expect.objectContaining({states: ['waiting-verification']}));
    const focused = JSON.parse(await report.invoke({focus: 'verification'}, context));
    expect(focused).toMatchObject({boardCount: 3, verification: {decisionCount: 0, taskCount: 0, items: []}});
    expect(focused).not.toHaveProperty('decisionHighlights');
});

it('filters scoped confirmation history before limiting it and preserves confirmed notification evidence', async () => {
    const {service, events} = await setupFixture();
    await events.journal.append('notice-1', {type: 'test.completed', notification: 'info'});
    const session = await service.createSessionDraft();
    const [item] = (await service.listResources({kind: 'notification', status: 'unread'})).items;
    const proposal = await service.proposeAction({action: 'notification.mark_read', target: item.ref, sessionId: session.sessionId});
    await service.proposeAction({action: 'notification.mark_read', target: item.ref});
    expect(await events.getNotification('notice-1')).toMatchObject({read: false});
    const receipt = await service.confirmAction({requestId: proposal.requestId, expectedDigest: proposal.digest});
    expect(receipt).toMatchObject({status: 'succeeded', items: [{resultRef: {id: 'notice-1', revision: 'true'}}]});
    expect(await service.listConfirmations({sessionId: session.sessionId, limit: 1})).toEqual([
        expect.objectContaining({requestId: proposal.requestId, status: 'confirmed', receipt}),
    ]);
    expect(await service.listConfirmations({sessionId: null})).toHaveLength(1);
    expect(await events.getNotification('notice-1')).toMatchObject({read: true});
    expect(await service.confirmAction({requestId: proposal.requestId, expectedDigest: proposal.digest})).toEqual(receipt);
    await expect(service.proposeAction({action: 'notification.mark_unread', target: {...item.ref, scope: 'user:other'}})).rejects.toMatchObject({code: 'EACCES'});
});

it('routes Kanban decision and task changes through the authorized board with stable operation IDs', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    cleanups.push(() => manager.dispose());
    const actor = {kind: 'human', id: 'admin'} as const;
    const kanban = createKanbanModule({store: await SeqKanbanStore.open(await manager.openFileSystem('/')), actor, authorize: async () => {}});
    cleanups.push(() => kanban.dispose());
    const created = await kanban.create({id: 'board-1', title: 'Acceptance board', scope: {kind: 'system'},
        members: [{...actor, responsibility: 'Acceptance test', roles: ['coordinator', 'reviewer', 'worker']}]});
    const parent = await kanban.execute(created.id, {operationId: 'seed-parent', expectedRevision: created.revision,
        command: {type: 'create-item', item: {id: 'root-task', title: 'Coordinate', responsibility: 'Check', acceptance: 'Recorded'}}});
    await kanban.execute(created.id, {operationId: 'seed-task', expectedRevision: parent.revision,
        command: {type: 'create-item', item: {id: 'task-1', taskType: 'execution', title: 'Acceptance task', responsibility: 'Check', acceptance: 'Recorded'},
            planning: {kind: 'task', parentId: 'root-task', execution: 'direct', priority: 2, dependencies: [], references: []}, launch: {mode: 'manual'}}});
    const {service} = await setupFixture({kanban});
    const board = {kind: 'kanban-board', id: 'board-1', scope: 'user:admin'} as const;
    const params = {title: 'Draft', content: 'Review before starting'};
    await expect(service.proposeAction({action: 'kanban.decision.create', target: board, params})).rejects.toMatchObject({code: 'EINVAL'});
    const proposal = await service.proposeAction({action: 'kanban.decision.create', target: board,
        params: {...params, rationale: 'Verify the review flow', manualStart: true}});
    await expect(kanban.record(board.id, proposal.operationId)).rejects.toBeDefined();
    const result = await service.confirmAction({requestId: proposal.requestId, expectedDigest: proposal.digest});
    expect(result.items[0].resultUrl).toContain('/kanban/');
    expect(await kanban.record(board.id, proposal.operationId)).toMatchObject({manualStart: true, status: 'draft'});
    const reviewTarget = result.items[0].resultRef!;
    const review = await service.proposeAction({action: 'kanban.decision.review', target: reviewTarget, params: {accept: true}});
    expect(review.items[0].decisionReview).toEqual({...params, rationale: 'Verify the review flow', revision: 1});
    expect(await kanban.record(board.id, proposal.operationId)).toMatchObject({status: 'draft'});
    const beforeEdit = await kanban.read(board.id);
    await kanban.execute(board.id, {operationId: 'edit-review-target', expectedRevision: beforeEdit.revision,
        command: {type: 'revise-record', recordId: proposal.operationId, title: params.title, content: 'Revised decision', rationale: 'Updated rationale'}});
    await expect(service.confirmAction({requestId: review.requestId, expectedDigest: review.digest})).rejects.toMatchObject({code: 'ECONFLICT'});
    const revisedReview = await service.proposeAction({action: 'kanban.decision.review', target: reviewTarget, params: {accept: true}});
    expect(revisedReview.items[0].decisionReview).toMatchObject({content: 'Revised decision', rationale: 'Updated rationale', revision: 2});
    expect((await service.confirmAction({requestId: revisedReview.requestId, expectedDigest: revisedReview.digest})).status).toBe('succeeded');
    expect(await kanban.record(board.id, proposal.operationId)).toMatchObject({status: 'confirmed', manualStart: true});
    const task = await service.proposeAction({action: 'kanban.task.run', target: {kind: 'kanban-task', id: 'task-1', parentId: board.id, scope: board.scope}});
    const receipt = await service.confirmAction({requestId: task.requestId, expectedDigest: task.digest});
    expect(receipt.status).toBe('succeeded');
    expect((await kanban.events(board.id)).some(event => event.operationId === task.operationId)).toBe(true);
    expect((await kanban.item(board.id, 'task-1')).item.launch?.requestedAt).toBeGreaterThan(0);

});

it('hands an approved request off to a real Kanban decision Session with the same operation identity', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    cleanups.push(() => manager.dispose());
    const actor = {kind: 'human', id: 'admin'} as const;
    const kanban = createKanbanModule({store: await SeqKanbanStore.open(await manager.openFileSystem('/')), actor, authorize: async () => {}});
    cleanups.push(() => kanban.dispose());
    const {id} = await kanban.create({id: 'board-handoff', title: 'Handoff', scope: {kind: 'system'},
        members: [{...actor, responsibility: 'Review', roles: ['coordinator', 'reviewer']}]});
    const reference = {system: 'nestos-remote-project', id: 'x1'};
    const resourceId = remoteSessionPath('/p/x1', 'codex', 'native-decision');
    const startRecordConversation = vi.fn<NonNullable<KanbanClient['startRecordConversation']>>(async (boardId, request) =>
        ({id: request.operationId, boardId, sessionId: 'native-decision', resourceId, state: 'clarifying', createdAt: 1}));
    const {service} = await setupFixture({kanban: Object.assign(kanban, {startRecordConversation,
        recordResources: async () => [{reference, label: 'x1'}]})});
    const board = {kind: 'kanban-board', id, scope: 'user:admin'} as const;
    const params = {projectId: 'x1', title: 'Tag groups', content: 'Discuss the grouping options', moduleId: 'software-development'};
    const proposal = await service.proposeAction({action: 'kanban.decision.discuss', target: board, params});
    expect(startRecordConversation).not.toHaveBeenCalled();
    const confirm = () => service.confirmAction({requestId: proposal.requestId, expectedDigest: proposal.digest});
    const receipt = await confirm();
    expect(receipt).toMatchObject({status: 'succeeded', items: [{targetSessionId: 'native-decision',
        targetSessionUrl: '#/workbench/x1/session/harness/codex/native-decision'}]});
    expect(await confirm()).toEqual(receipt);
    expect(startRecordConversation).toHaveBeenCalledExactlyOnceWith(id, {operationId: proposal.operationId, resources: [reference],
        primaryResource: reference, initialContext: 'Tag groups\n\nDiscuss the grouping options', moduleIds: ['software-development']});
    await expect(kanban.record(id, proposal.operationId)).rejects.toBeDefined();
});

it.each(['running', 'blocked', 'error', 'rejected'] as const)('only starts a default decision after its final approval (%s)', async outcome => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    cleanups.push(() => manager.dispose());
    const actor = {kind: 'human', id: 'admin'} as const;
    const kanban = createKanbanModule({store: await SeqKanbanStore.open(await manager.openFileSystem('/')), actor, authorize: async () => {}});
    cleanups.push(() => kanban.dispose());
    const {id} = await kanban.create({id: 'board-auto', title: 'Automatic decisions', scope: {kind: 'system'},
        members: [{...actor, responsibility: 'Review', roles: ['coordinator', 'reviewer']}]});
    const runRecord = vi.fn<NonNullable<KanbanClient['runRecord']>>(async (boardId, request) => {
        expect(await kanban.record(boardId, request.recordId)).toMatchObject({status: 'confirmed', revision: request.expectedRevision});
        if (outcome === 'error') throw Object.assign(new Error('Missing binding'), {code: 'AUTOMATION_BINDING_REQUIRED'});
        return {id: 'run', boardId, recordId: request.recordId, recordRevision: request.expectedRevision, createdAt: 1, updatedAt: 1,
            state: outcome === 'blocked' ? 'blocked' : 'running', ...(outcome === 'blocked' ? {code: 'DECISION_DEPENDENCY_WAITING'} : {})};
    });
    const {service} = await setupFixture({kanban: Object.assign(kanban, {runRecord})});
    const board = {kind: 'kanban-board', id, scope: 'user:admin'} as const;
    const creation = await service.proposeAction({action: 'kanban.decision.create', target: board,
        params: {title: 'Draft', content: 'Review changes', rationale: 'Before running'}});
    const saved = await service.confirmAction({requestId: creation.requestId, expectedDigest: creation.digest});
    expect(await kanban.record(id, creation.operationId)).toMatchObject({status: 'draft', itemIds: []});
    expect(await kanban.record(id, creation.operationId)).not.toHaveProperty('manualStart');
    expect(runRecord).not.toHaveBeenCalled();
    const review = await service.proposeAction({action: 'kanban.decision.review', target: saved.items[0].resultRef!,
        params: {accept: outcome !== 'rejected'}});
    expect(review.items[0].decisionReview).toMatchObject({startAfterConfirmation: true});
    expect(runRecord).not.toHaveBeenCalled();
    const confirm = () => service.confirmAction({requestId: review.requestId, expectedDigest: review.digest});
    const receipt = await confirm();
    expect(await confirm()).toEqual(receipt);
    if (outcome === 'rejected') {
        expect(await kanban.record(id, creation.operationId)).toMatchObject({status: 'rejected'});
        expect(runRecord).not.toHaveBeenCalled();
        return;
    }
    expect(runRecord).toHaveBeenCalledExactlyOnceWith(id, {operationId: 'decision-review-' + review.operationId,
        recordId: creation.operationId, expectedRevision: 2});
    expect(receipt).toMatchObject({status: outcome === 'running' ? 'succeeded' : 'failed'});
    expect(receipt.items[0].resultUrl).toContain(creation.operationId);
});

it('returns project-owned local session links when filtering by project', async () => {
    const {service, repository} = await setupFixture();
    await repository.createFolder('/local-proj');
    await repository.createFolder('/local-proj/@sessions');
    const id = await repository.createSession('Project acceptance', '/local-proj/@sessions');
    await service.createSessionDraft();
    const page = await service.listResources({kind: 'session', projectId: 'local'});
    expect(page.items.map(row => row.ref.id)).toEqual([id]);
    expect(page.items[0]).toMatchObject({projectId: 'local', url: expect.stringContaining(id)});
});

it('submits the first project turn as composer input and receipts the allocated Session', async () => {
    const {service, repository, commandBus} = await setupFixture();
    await repository.createFolder('/local-proj');
    const target = {kind: 'project', id: 'local', scope: 'local:admin'} as const;
    const proposal = await service.proposeAction({action: 'session.create', target, params: {prompt: 'Confirm the project session'}});
    const receipt = await service.confirmAction({requestId: proposal.requestId, expectedDigest: proposal.digest});
    expect(receipt.status).toBe('succeeded');
    const item = receipt.items[0];
    const request = commandBus.execute.mock.calls.find(([command]) => command === 'session.submit')?.[1];
    expect(request).toMatchObject({expectedSessionId: item.targetSessionId, source: {kind: 'composer', text: 'Confirm the project session'},
        submission: {id: item.operationId}});
    expect(request).not.toHaveProperty('presentation');
    expect(item.targetSessionUrl).toContain(item.targetSessionId);
});

it('revalidates subscriptions after revocation and reserves session changes for operators', async () => {
    const f = await setupFixture();
    const {sessionId} = await f.service.createSessionDraft();
    f.setPermissions(true, false);
    await expect(f.service.openSession(sessionId)).resolves.toMatchObject({sessionId});
    await expect(f.service.createSessionDraft()).rejects.toMatchObject({code: 'EACCES'});
    await expect(f.service.renameSession(sessionId, 'Read-only')).rejects.toMatchObject({code: 'EACCES'});
    await expect(f.service.setSessionsArchived({operationId: 'denied', sessionIds: [sessionId], archived: true})).rejects.toMatchObject({code: 'EACCES'});
    await expect(f.service.deleteSession(sessionId)).rejects.toMatchObject({code: 'EACCES'});
    const changed = vi.fn();
    const stop = f.service.onChange(changed);
    f.setPermissions(false, false);
    await f.repository.updateManifest(sessionId, {title: 'Host update'});
    expect(changed.mock.calls.map(([event]) => event.kind)).toEqual(['permissions']);
    expect(changed.mock.calls[0][0].resourceId).toBeUndefined();
    stop();
});

it('archives and restores bound sessions while retaining session identity and reporting partial authorization failure', async () => {
    const {service, repository} = await setupFixture();
    const {sessionId} = await service.createSessionDraft({title: 'Keep history'});
    const {updatedAt} = await repository.getManifest(sessionId);
    const input = {operationId: 'archive-test', sessionIds: [sessionId, 'unbound', sessionId], archived: true};
    const receipt = await service.setSessionsArchived(input);
    expect(receipt).toMatchObject({operationId: input.operationId, items: [
        {sessionId, status: 'succeeded', archivedAt: expect.any(Number)}, {sessionId: 'unbound', status: 'failed', code: 'SUPERADMIN_SESSION_REQUIRED'},
    ]});
    expect(await service.setSessionsArchived(input)).toEqual(receipt);
    expect(await service.listSessions()).toMatchObject([{sessionId, archivedAt: expect.any(Number)}]);
    expect((await repository.getManifest(sessionId)).updatedAt).toBe(updatedAt);
    await service.renameSession(sessionId, 'Renamed archived session');
    expect(await service.openSession(sessionId)).toMatchObject({title: 'Renamed archived session', archivedAt: expect.any(Number)});
    await service.setSessionsArchived({operationId: 'restore-test', sessionIds: [sessionId], archived: false});
    expect((await service.openSession(sessionId)).archivedAt).toBeUndefined();
});

it('keeps project body in the browser and blocks legacy file outputs from another model call', async () => {
    const f = await setupFixture();
    const {sessionId} = await f.service.createSessionDraft();
    const context = {sessionId, abortSignal: new AbortController().signal} as never;
    const tool = f.tools.find(row => row.meta.id === 'superadmin_read_project_file')!;
    const request = {projectRef: {kind: 'project', scope: 'local:admin', id: 'local'} as const, path: 'README.md'};
    const body = await f.service.readProjectFile(request);
    const result = JSON.parse(await tool.invoke(request, context));
    expect(body.content).toContain('Local Project API');
    expect(result).toMatchObject({path: '/README.md', contentAccess: 'browser'});
    expect(result).not.toHaveProperty('content');
    await expect(f.service.authorizeModelMessages(sessionId, [{role: 'tool', content: JSON.stringify(body)}]))
        .rejects.toMatchObject({code: 'SUPERADMIN_PROJECT_CONTENT_EGRESS_DENIED'});
    await expect(f.service.authorizeModelMessages(sessionId, [{role: 'tool', content: JSON.stringify(result)}])).resolves.toBeUndefined();
});

it('lists local and Cells activity in one host-clock window and anchors continuation pages', async () => {
    const hour = 3_600_000, now = Date.UTC(2026, 11, 3, 1);
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(now - 25 * hour);
    try {
        const native = {id: 'native-recent', title: 'Cells activity', createdAt: now - 3 * hour, updatedAt: now - hour / 2};
        const f = await setupFixture({nativeSessions: [native]});
        await f.repository.createFolder('/local-proj').catch(() => {});
        await f.repository.createSession('Outside the window', '/local-proj');
        vi.setSystemTime(now - 2 * hour);
        const localId = await f.repository.createSession('Local activity', '/local-proj');
        vi.setSystemTime(now);
        const {sessionId} = await f.service.createSessionDraft({title: 'Current query session'});
        const query = {kind: 'session', activeWithinHours: 24, limit: 1} as const;
        const context = {sessionId, abortSignal: new AbortController().signal} as never;
        const tool = f.tools.find(row => row.meta.id === 'superadmin_list_resources')!;
        const first = JSON.parse(await tool.invoke(query, context));
        expect(first).toMatchObject({countExact: true, totalCount: 2, scanned: 4,
            timeWindow: {fromUtc: '2026-12-02T01:00:00.000Z', toUtc: '2026-12-03T01:00:00.000Z'},
            items: [{title: 'Cells activity', project: 'cell-node:x1', activityAt: '2026-12-03T00:30:00.000Z', source: 'cells'}]});
        expect(first.items[0].url).toBe('#/workbench/x1/session/harness/dsh/native-recent');
        expect(first.items[0]).not.toHaveProperty('metadata');
        expect(first.items[0].ref).toMatchObject({kind: 'session', scope: 'cells:srv-1', id: 'native-recent', parentId: 'x1'});
        vi.setSystemTime(now + 25 * hour);
        native.updatedAt = now + hour;
        const next = JSON.parse(await tool.invoke({...query, cursor: first.nextCursor}, context));
        expect(next).toMatchObject({timeWindow: first.timeWindow, items: [{title: 'Local activity', project: 'local-proj'}]});
        expect(next.items[0].url).toContain(localId);
        expect(next.nextCursor).toBeUndefined();
        const empty = await f.service.listResources({kind: 'session', projectId: 'local', activeWithinHours: 24});
        expect(empty).toMatchObject({items: [], totalCount: 0, complete: true});
    } finally {vi.useRealTimers();}
});

it('filters and pages new sessions by creation even when old sessions were recently active', async () => {
    const hour = 3_600_000, now = Date.UTC(2026, 11, 3, 1);
    vi.useFakeTimers({toFake: ['Date']});
    try {
        vi.setSystemTime(now - 26 * hour);
        const f = await setupFixture({nativeSessions: [
            {id: 'remote-old', title: 'Old Cells', createdAt: now - 40 * hour, updatedAt: now - hour},
            {id: 'remote-new', title: 'New Cells', createdAt: now - 2 * hour, updatedAt: now - 2 * hour},
        ]});
        const old = await f.service.createSessionDraft({title: 'Old total'});
        vi.setSystemTime(now - hour);
        const recent = await f.service.createSessionDraft({title: 'New total'});
        vi.setSystemTime(now);
        await f.service.renameSession(old.sessionId, 'Old but updated now');
        const requester = await f.service.createSessionDraft({title: 'Query'});
        const list = f.tools.find(row => row.meta.id === 'superadmin_list_resources')!;
        const context = {sessionId: requester.sessionId, abortSignal: AbortSignal.timeout(5000)} as never;
        const query = {kind: 'session', createdWithinHours: 24, limit: 1} as const;
        const first = JSON.parse(await list.invoke(query, context));
        expect(first).toMatchObject({timeBasis: 'creation', totalCount: 2, items: [{title: 'New total', ref: {kind: 'session', scope: 'user:admin', id: recent.sessionId}}]});
        const second = JSON.parse(await list.invoke({...query, cursor: first.nextCursor}, context));
        expect(second.items).toEqual([expect.objectContaining({title: 'New Cells', createdAt: new Date(now - 2 * hour).toISOString()})]);
        const active = JSON.parse(await list.invoke({kind: 'session', activeWithinHours: 24}, context));
        expect(active.items.map((row: {title: string}) => row.title)).toContain('Old but updated now');
        await expect(f.service.listResources({...query, activeWithinHours: 24})).rejects.toMatchObject({code: 'EINVAL'});
    } finally {vi.useRealTimers();}
});

it('reads only bounded visible text from an owned conversation and keeps missing references recoverable', async () => {
    const f = await setupFixture();
    const target = await f.service.createSessionDraft({title: 'Earlier conversation'});
    const requester = await f.service.createSessionDraft({title: 'Summarize earlier work'});
    const context = {sessionId: requester.sessionId, abortSignal: AbortSignal.timeout(5000)} as never;
    const log = new RoundLog(f.repository, target.sessionId);
    const times = {createdAt: Date.now(), completedAt: Date.now(), status: 'completed' as const, origin: 'user' as const, executions: []};
    await log.append('main', {...times, id: 'first', sessionId: target.sessionId, historyParentIds: [],
        input: [{role: 'user', content: 'Earlier request'}], output: []});
    await log.append('main', {...times, id: 'second', sessionId: target.sessionId, historyParentIds: ['first'],
        input: [{role: 'user', content: 'What was implemented?'}], output: [{role: 'assistant', content: 'Added a feature.'},
            {role: 'tool', toolCallId: 'tool', content: 'PRIVATE_TOOL_OUTPUT'}]});
    const read = f.tools.find(row => row.meta.id === 'superadmin_read_session_history')!;
    const inspect = f.tools.find(row => row.meta.id === 'superadmin_inspect_resource')!;
    const raw = await read.invoke({sessionId: target.sessionId, limit: 1}, context);
    expect(raw).not.toContain('PRIVATE_TOOL_OUTPUT');
    expect(raw).not.toContain('Earlier request');
    expect(JSON.parse(raw)).toMatchObject({url: `#/workbench/root/session/${target.sessionId}`, hasMore: true, scanned: 1,
        rounds: [{request: 'What was implemented?', response: 'Added a feature.'}]});
    const ref = {kind: 'session', scope: 'superadmin', id: target.sessionId};
    expect(JSON.parse(await inspect.invoke({ref}, context))).toMatchObject({summary: {ref: {...ref, scope: 'user:admin'}}});
    expect(JSON.parse(await inspect.invoke({ref: {...ref, scope: 'user:another'}}, context))).toMatchObject({status: 'unavailable'});
    expect(JSON.parse(await read.invoke({sessionId: 'missing'}, context))).toMatchObject({status: 'unavailable', code: 'ENOENT'});
    f.setPermissions(false, false);
    expect(JSON.parse(await read.invoke({sessionId: target.sessionId}, context))).toMatchObject({status: 'unavailable'});
});

it('reports an unavailable Cells source and rejects contradictory session activity windows', async () => {
    const f = await setupFixture({remoteProfileFails: true});
    const query = {kind: 'session', activeWithinHours: 24} as const;
    const partial = await f.service.listResources(query);
    expect(partial).toMatchObject({complete: false, countExact: false, degradedSources: [{source: 'cell-node:x1', code: 'ETIMEDOUT'}]});
    expect(partial.totalCount).toBeUndefined();
    await expect(f.service.listResources({...query, fromUtc: '2026-12-02T00:00:00.000Z'})).rejects.toMatchObject({code: 'EINVAL'});
    f.setPermissions(false, false);
    await expect(f.service.listResources(query)).rejects.toMatchObject({code: 'EACCES'});
});
