import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startHost, createCertificates, loadCertificates } from '@nestos/node-host/http';
import { ProjectRemoteMountService } from '@nestos/app-core';
import { openCliApplication } from '../../cli/src/application-host';
import {FlowLibraryCommand} from '@nestos/app-contracts';
import { executeApplicationCommand } from '../../cli/src/application-command';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
async function setup() {
    const root = await mkdtemp(path.join(tmpdir(), 'nestos-cli-http-')); cleanup.push(() => rm(root, {recursive: true, force: true}));
    const identity = path.join(root, 'certs'); await createCertificates(identity, ['127.0.0.1']);
    const local = {profile: path.join(root, 'data'), authDir: path.join(root, 'auth'), auditFile: path.join(root, 'cli-local-audit.jsonl')};
    const start = async () => {
        const host = await startHost({authMode: 'single-user-dev', root: local.profile, sidecar: path.join(local.profile, '_meta'), authDir: local.authDir,
            auditFile: path.join(root, 'httpd-test-audit.jsonl'), certificates: await loadCertificates(identity), staticDir: root, port: 0, host: '127.0.0.1', backlog: 32});
        cleanup.push(() => host.close());
        const port = (host.server.address() as {port: number}).port;
        return {connect: `https://127.0.0.1:${port}`, clientCert: path.join(identity, 'client.crt'), clientKey: path.join(identity, 'client.key'), caCert: path.join(identity, 'ca.crt')};
    };
    return {local, start};
}
it('reads and updates identical persisted application models over direct API and authenticated HTTP', async () => {
    const {local, start} = await setup(), direct = await openCliApplication(local);
    const project = await executeApplicationCommand(direct.client, 'project', ['create', 'Shared project'], local) as {project: {id: string}};
    const id = await executeApplicationCommand(direct.client, 'session', ['create', project.project.id, 'Shared session'], local) as string;
    const before = await executeApplicationCommand(direct.client, 'session', ['show', id], local) as {sessionId: string};
    await direct.close();
    const options = await start(), remote = await openCliApplication(options); cleanup.push(() => remote.close());
    const after = await executeApplicationCommand(remote.client, 'session', ['show', id], options) as {sessionId: string};
    expect(after.sessionId).toBe(before.sessionId);
    expect(await remote.client.services.projects.sessions.get(id)).toMatchObject({id, title: 'Shared session'});
    await remote.client.services.projects.sessions.rename(id, 'Renamed over HTTP');
    expect((await remote.client.services.sessionRepository.getManifest(id)).title).toBe('Renamed over HTTP');
});
it('executes a frozen remote Kanban command through AppBus with one durable result', async () => {
    const {local, start} = await setup(), direct = await openCliApplication(local);
    const kanban = direct.client.services.kanban!;
    const board = await kanban.create({id: 'cli-bus', title: 'CLI board', scope: {kind: 'system'},
        members: [{...await kanban.currentPrincipal(), responsibility: 'Manage', roles: ['worker', 'coordinator', 'reviewer']}]});
    await direct.close();
    const options = await start(), paths: string[] = [];
    const remote = await openCliApplication(options, input => {paths.push(new URL(String(input)).pathname);});
    cleanup.push(() => remote.close());
    const file = path.join(local.profile, 'kanban-operation.json');
    await writeFile(file, JSON.stringify({operationId: 'cli-frozen-write', expectedRevision: board.revision,
        command: {type: 'create-item', item: {id: 'cli-task', title: 'CLI task', responsibility: 'Work', acceptance: 'Verified'}}}));
    paths.length = 0;
    const submit = () => executeApplicationCommand(remote.client, 'kanban', ['execute', board.id], {...options, file});
    const first = await submit();
    expect(first).toMatchObject({revision: board.revision + 1});
    expect(await submit()).toEqual(first);
    expect(paths).toEqual(Array(2).fill('/api/v1/bus/kanban/operations'));
    const current = await remote.client.services.kanban!.read(board.id);
    expect(current.revision).toBe(board.revision + 1);
    expect(current.items.map(item => item.id)).toEqual(['cli-task']);
});
it('prepares and activates the current Session through CLI over HTTPS and observes aggregate configuration changes', async () => {
    const {local, start} = await setup(), direct = await openCliApplication(local);
    const project = await executeApplicationCommand(direct.client, 'project', ['create', 'Cold target'], local) as {project: {id: string}};
    const id = await executeApplicationCommand(direct.client, 'session', ['create', project.project.id, 'Current conversation'], local) as string;
    await direct.close();
    const options = await start(), remote = await openCliApplication(options); cleanup.push(() => remote.close());
    const view = await remote.client.backend.workbenchView({initialSessionId: id, initialNavigation: false, chatControls: true});
    expect(view.initialSession?.manifest.id).toBe(id);
    expect(remote.client.services.sessionManager.getSnapshot().sessionId).not.toBe(id);
    const configuration = view.chat!.configuration!, changed = vi.fn(), stop = configuration.subscribe(changed);
    const service = remote.client.services.agentService, agent = (await service.getAgents())[0];
    expect(configuration.getConfigurationSnapshot().agents.some(item => item.id === agent.id)).toBe(true);
    await service.saveAgent({...agent, name: 'Updated over HTTPS'});
    await vi.waitFor(() => expect(configuration.getConfigurationSnapshot().agents.find(item => item.id === agent.id)?.name).toBe('Updated over HTTPS'));
    expect(changed).toHaveBeenCalled(); stop();
    expect((await view.initialSession!.activate()).snapshot.sessionId).toBe(id);
    expect(remote.client.services.sessionManager.getSnapshot().sessionId).toBe(id);
    const other = await remote.client.services.projects.sessions.create('Other recovery target', null);
    expect(await remote.client.backend.taskAttachment(other, 'ui.privileged.active-task')).toEqual({pendingTaskIds: []});
    expect(remote.client.services.sessionManager.getSnapshot().sessionId).toBe(id);
    await view.initialSession!.dispose(); await view.browser.dispose(); await configuration.dispose();
});
it('opens the current Session and replays changes through the aggregate view using the authenticated CLI client', async () => {
    const {local, start} = await setup(), direct = await openCliApplication(local);
    const id = await direct.client.services.projects.sessions.create('Aggregate CLI target', null); await direct.close();
    const remote = await openCliApplication(await start()); cleanup.push(() => remote.close());
    const view = await remote.client.backend.openView({documents: ['theme'], taskAttachmentKey: 'ui.privileged.active-task',
        workbench: {initialSessionId: id, initialNavigation: false, chatControls: true}});
    expect(view.initial).toMatchObject({sessionId: id, snapshot: {sessionId: id}, taskAttachment: {pendingTaskIds: []}, flowInvocations: [], skills: []});
    expect(remote.client.services.sessionManager.getSnapshot().sessionId).toBe(id);
    await remote.client.services.projects.sessions.rename(id, 'Changed before observation');
    const changed = vi.fn(), stop = await view.observation.observeView(view.cursor, changed);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(expect.objectContaining({topic: 'repository', value: expect.objectContaining({sessionId: id})})));
    stop(); await view.dispose();
});
it.each(['not-committed', 'unknown'] as const)('diagnoses a native send %s through the same remote conversation port without UI or retry', async outcome => {
    const state = {sessionId: 'native', title: 'Native', messages: [], requests: [], canSend: true, canInterrupt: false, canRespond: false, pending: false, disconnected: false, gap: false};
    const failure = Object.assign(new Error('Native writer conflict'), {code: 'HARNESS_SESSION_BUSY', outcome, requestId: 'fixture-request'});
    const controls = {kind: 'codex', snapshot: () => state, read: vi.fn(async () => state), respond: vi.fn(), close: vi.fn(async () => {}),
        send: vi.fn(async () => {state.pending = outcome === 'unknown'; throw failure;})};
    const conversation = vi.spyOn(ProjectRemoteMountService.prototype, 'projectConversation').mockResolvedValue(controls as never);
    const {local, start} = await setup(); const initial = await openCliApplication(local); await initial.close();
    const options = await start(), client = await openCliApplication(options); cleanup.push(() => client.close());
    await expect(executeApplicationCommand(client.client, 'conversation', ['send', 'project', 'codex', 'native', 'fixture prompt'], options))
        .rejects.toMatchObject({code: 'HARNESS_SESSION_BUSY', outcome, requestId: 'fixture-request'});
    expect(conversation).toHaveBeenCalledOnce(); expect(controls.read).toHaveBeenCalledOnce();
    expect(controls.send).toHaveBeenCalledExactlyOnceWith('fixture prompt'); expect(controls.close).toHaveBeenCalledOnce();
});

it.each([false, true])('observes independent CLI calls through the authenticated host projection (input=%s)', async interact => {
    const {local, start} = await setup(), direct = await openCliApplication(local);
    const project = await executeApplicationCommand(direct.client, 'project', ['create', 'Independent calls'], local) as {project: {id: string}};
    const id = await executeApplicationCommand(direct.client, 'session', ['create', project.project.id, 'Caller'], local) as string;
    await direct.close();
    const options = await start(), remote = await openCliApplication(options); cleanup.push(() => remote.close());
    await remote.client.services.commandBus.execute(FlowLibraryCommand.Restore, {templates: [{id: 'http-worker', name: 'HTTP worker', exposure: 'global',
        draftVersion: 1, updatedAt: 0, layout: {}, parameters: [], edges: [], nodes: [{id: 'work', name: 'Work',
            plugin: interact ? 'builtin.human' : 'builtin.transform', pluginVersion: '1.0.0', inputs: {},
            config: interact ? {requestId: 'answer', prompt: 'Fixture input'} : {value: 'done'}}]}]});
    const file = path.join(local.profile, 'independent-call.json');
    await executeApplicationCommand(remote.client, 'session', ['call-prepare', id],
        {...options, flow: 'http-worker', callTitle: 'HTTP call', submissionFile: file});
    const result = await executeApplicationCommand(remote.client, 'session', ['call-submit', id, file], {...options, follow: true});
    expect(result).toMatchObject({status: 'accepted', waitingForInput: interact,
        execution: {status: interact ? 'waiting' : 'completed', waitingForInput: interact}});
}, 15000);
