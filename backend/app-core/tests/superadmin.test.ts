import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatDefaultFileTitle } from '@nestos/common';
import { createVFS, FSError, MemoryBackend } from '@nestos/vfs-core';
import { RoundLog, SessionRepository } from '@nestos/llm-session';
import {
    createSuperadminTools,
    SuperadminService,
    type SuperadminHostPort,
} from '../src/superadmin';
import { superadminInitialTitle } from '../src/superadmin/session-context';
import { UserEventService } from '../src/events/service';
import type { ProjectFolder, ProjectService } from '../src/projects/project-service';
import type { ResourceRef } from '@nestos/app-contracts/superadmin';

const cleanups: Array<() => Promise<void>> = [];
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
    localDraftFileContent?: string;
    toolAllowed?: (toolId: string) => boolean;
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
                    profiles: [{ id: 'dsh', projectRuntime: true, workspaces: [{ id: 'ws-1' }], capabilities: { create: true } }],
                };
            },
            create: vi.fn(async () => ({ session: { id: 'native-sess-1', status: 'running' } })),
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
    const kernel = {
        listSessionTasks: vi.fn(async (sid: string) => sessionTasks.get(sid) ?? []),
        cancel: vi.fn(async (sid: string, tid: string) => {
            const rows = sessionTasks.get(sid) ?? [];
            for (const r of rows) if (r.id === tid) r.status = 'cancelled';
        }),
        openSession: vi.fn(async () => ({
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
            acquireConversation: async () => ({ commandBus, dispose: async () => {} }),
        } as never),
    });

    const tools = createSuperadminTools(() => service);

    return {
        service,
        tools,
        repository,
        projects,
        events,
        remoteMounts,
        harnessOps,
        sessionTasks,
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
        const f = await setupFixture({canOperate: false});
        const draft = await f.service.createSessionDraft();
        const changes = vi.fn();
        const unsubscribe = f.service.onChange(changes);
        const policy = await f.service.conversationContext(draft.sessionId);
        expect(policy?.hostInstructions).toContain('kind=host');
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
        expect(run1.targetSessionUrl).toContain(encodeURIComponent('/folder:x1/@harness/dsh/native-sess-1'));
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
