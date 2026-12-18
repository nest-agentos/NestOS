import {SESSION_HANDOFF_TOOL_IDS} from '@nestos/app-contracts';
import * as deployment from '../src/presets/managed-service-deployment';
import {SESSION_ARTIFACT_TOOL_IDS,SESSION_BLACKBOARD_TOOL_IDS} from '@nestos/app-contracts';
import {formatDefaultFileTitle} from '@nestos/common';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryBackend } from '@nestos/vfs-core';
import { RoundLog, SessionCommand, type RegenerateResult, type SessionGroup, type SessionEventEnvelope } from '@nestos/llm-session';
import { createApplicationRuntime, type ApplicationRuntime } from '../src/runtime/create-application-runtime';
import {bindApplicationBackend} from '../src/host/application-client';
import {ToolPermissionCommand, type ToolPermissionRow} from '@nestos/llm-tasks/contracts';

afterEach(() => vi.unstubAllGlobals());

async function configureGrepDefault(runtime: ApplicationRuntime) {
    const toolbox = await bindApplicationBackend(runtime).toolboxView();
    try {
        expect(await toolbox.resources.getToolPermission('builtin:Grep')).toEqual({
            permission: null, access: 'read', accessKnown: true, exempt: false, defaultRevision: 0,
        });
        expect(await toolbox.resources.getToolPermission('builtin:AskUserQuestion')).toMatchObject({
            permission: null, exempt: true,
        });
        await toolbox.resources.saveToolPermission('builtin:Grep', {permission: 'ask', defaultRevision: 0}, 'grep-default');
        expect(await toolbox.resources.getToolPermission('builtin:Grep')).toEqual({
            permission: 'ask', access: 'read', accessKnown: true, exempt: false, defaultRevision: 1,
        });
    } finally {await toolbox.dispose();}
}

async function approveGrep(runtime: ApplicationRuntime, sessionId: string, rememberRead: boolean) {
    const kernel = runtime.kernel.kernel;
    const {task, request} = await vi.waitFor(async () => {
        const tasks = await kernel.listSessionTasks(sessionId);
        const task = tasks.find(item => Object.values(item.interactions).some(request => request.status === 'pending'));
        const request = Object.values(task?.interactions ?? {}).find(item => item.status === 'pending');
        if (!task || !request) throw new Error('Waiting for the tool approval');
        return {task, request};
    });
    expect(request.payload).toMatchObject({toolPermission: {outcome: 'ask', revision: null, defaultRevision: rememberRead ? 1 : 0, access: 'read', accessKnown: true}});
    const handle = await kernel.openTask(task.id);
    await handle.respond({interactionId: request.id, value: rememberRead ? {toolPermission: 'read'} : {approved: true}}, {requestId: `${task.id}-grep-approval`});
    if (rememberRead) await vi.waitFor(async () => {
        const rows = await runtime.commandBus.execute<ToolPermissionRow[]>(ToolPermissionCommand.List, {sessionId});
        expect(rows.some(row => row.id === 'AskUserQuestion')).toBe(false);
        expect(rows.find(row => row.id === 'Grep')).toMatchObject({access: 'read', accessKnown: true, permission: 'ask', override: 'read', revision: 1});
    });
}

async function backend() {
    const backend = new MemoryBackend(); await backend.init();
    for (const path of ['/etc', '/etc/llm', '/etc/llm/.providers', '/etc/llm/.connections', '/home', '/home/admin', '/home/admin/project']) await backend.mkdir(path);
    const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    await backend.write('/etc/llm/.providers/mock.json', encode({ id: 'mock', name: 'Mock', implementation: 'openai-compatible', apiKey: 'test',
        baseURL: 'http://localhost:18449', models: [{ id: 'mock-model', name: 'Mock' }] }));
    await backend.write('/etc/llm/.connections/default.json', encode({ id: 'default', name: 'Default', providerId: 'mock', tiers: { standard: 'mock-model' } }));
    await backend.write('/etc/llm/.connection-settings.json', encode({ defaultConnectionId: 'default' }));
    return backend;
}

it.each([
    { mode: 'agent', shell: false, omitMode: false },
    { mode: 'agent', shell: true, omitMode: false },
    { mode: 'agent', shell: false, omitMode: true },
    { mode: 'chat', shell: true, omitMode: false },
] as const)('runs a workspace search with $mode mode (shell=$shell, omitted mode=$omitMode)', async ({ mode, shell, omitMode }) => {
    const requests: Array<any> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
        requests.push(JSON.parse(options.body));
        const call = mode === 'agent' && requests.length % 2 === 1;
        const message = call ? { role: 'assistant', content: '', tool_calls: [
            { id: 'grep-mdx', type: 'function', function: { name: 'Grep', arguments: JSON.stringify({ pattern: 'mdx', path: '.' }) } },
        ] } : { role: 'assistant', content: '/workspace/found.txt contains mdx' };
        return new Response(JSON.stringify({ id: 'completion', object: 'chat.completion', created: 1, model: 'mock-model',
            choices: [{ index: 0, message, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const exec = vi.fn(async () => ({ stdout: '', stderr: '', code: 0 }));
    let releaseSearch!: () => void;
    const searchGate = new Promise<void>(resolve => { releaseSearch = resolve; });
    const events: SessionEventEnvelope[] = [];
    const runtime = await createApplicationRuntime({ backend: await backend(), ownerKind: 'tauri', digitalTwinAutoStart: false, defaultSessionDirectory: '/home/admin/project',
        kernelPlatform: { configureSession: (_id, { toolDriver }) => {
            const invoke = toolDriver.invoke.bind(toolDriver);
            vi.spyOn(toolDriver, 'invoke').mockImplementation(async request => {
                if (request.toolId === 'Grep') await searchGate;
                return invoke(request);
            });
        }, ...(shell ? { createSessionProcesses: async () => ({
            nativeShell: { capabilities: { ripgrep: true, fd: true }, exec }, release: async () => {},
        }) } : {}) } });
    let unsubscribe = () => {};
    try {
        const source = await runtime.vfs.openFileSystem('/home/admin');
        await source.driver.createFile({ parentPath: '/project', name: 'found.txt', content: 'unique mdx evidence', recursive: true });
        await source.driver.createFile({ parentPath: '/outside', name: 'hidden.txt', content: 'hidden mdx evidence', recursive: true });
        const id = await runtime.sessionRepository.createSession('Harness tools');
        await runtime.commandBus.execute(SessionCommand.Bind, { sessionId: id });
        if (mode === 'agent' && shell) await configureGrepDefault(runtime);
        const agentId = omitMode ? 'existing-tool-agent' : 'default';
        if (omitMode) await runtime.agentService.saveAgent({id: agentId, name: 'Existing tool Agent', type: 'agent', config: {},
            capabilityPolicy: {toolIds: ['Grep'], mcpProfileIds: []}});
        const overrides = {streamMode: false, webSearchEnabled: false, ...(omitMode ? {} : {executionMode: mode})};
        unsubscribe = runtime.sessionManager.onEvent(event => events.push(event));
        await runtime.commandBus.execute(SessionCommand.Send, {text: 'current dir which file include mdx string?', files: [], agentId, overrides,
            sendIntent: {branch: {mode: 'continue'}, retention: {mode: 'persistent'},
                execution: {kind: 'agent', agentId, ...(omitMode ? {} : {mode})}}});
        if (mode === 'agent') {
            await approveGrep(runtime, id, shell);
            await vi.waitFor(() => expect(events.some(event => event.type === 'tool:running')).toBe(true));
            const appended = events.findIndex(event => event.type === 'node:appended' && event.payload.node.executorType === 'tool');
            const running = events.findIndex(event => event.type === 'tool:running');
            expect(appended).toBeGreaterThanOrEqual(0);
            expect(appended).toBeLessThan(running);
            expect(events.some(event => event.type === 'tool:success')).toBe(false);
            expect(requests).toHaveLength(1);
        }
        releaseSearch();
        await vi.waitFor(async () => {
            const [task] = await runtime.kernel.kernel.listSessionTasks(id);
            expect(task?.status).toBe('succeeded');
        }, { timeout: 10_000 });
        const [task] = await runtime.kernel.kernel.listSessionTasks(id);
        const input = task.input as { tools: Array<{ function?: { name: string }; name?: string }>; allowedToolIds: string[] };
        const prompt = JSON.stringify(requests[0].messages);
        expect(prompt.includes('session_blackboard_publish')).toBe(mode === 'agent' && !omitMode);
        if (mode === 'agent') {
            const progress = events.find(event => event.type === 'tool:progress'
                && event.payload.call.progress?.message?.includes('cwd: /workspace'));
            expect(progress).toMatchObject({ payload: { call: { toolId: 'grep-mdx', name: 'Grep',
                input: { pattern: 'mdx', path: '.' }, progress: { message: expect.stringContaining('cwd: /workspace') } } } });
            expect(task.labels?.executionMode).toBe('agent');
            expect(input.allowedToolIds).toEqual(omitMode ? ['Grep'] : ['Read', 'Glob', 'Grep', 'Write', 'Edit', ...(shell ? ['Bash'] : []), ...SESSION_BLACKBOARD_TOOL_IDS,...SESSION_ARTIFACT_TOOL_IDS,...SESSION_HANDOFF_TOOL_IDS]);
            expect(input.tools.map(tool => tool.function?.name ?? tool.name)).toEqual(expect.arrayContaining(input.allowedToolIds));
            expect(requests).toHaveLength(2);
            for (const tool of requests[0].tools) expect(tool).toMatchObject({ type: 'function', function: {
                name: expect.any(String), description: expect.any(String), parameters: { type: 'object' },
            } });
            const projected = requests[0].tools.map((tool: any) => tool.function.name);
            expect(projected).toContain(omitMode ? 'Grep' : 'ToolSearch');
            expect(projected).not.toContain('session_blackboard_publish');
            expect(input.tools.find((tool: any) => tool.function.name === 'Grep')).toMatchObject({
                function: {parameters:{required:expect.arrayContaining(['pattern'])}}});
            const result = requests[1].messages.find((message: any) => message.role === 'tool');
            expect(requests[1].messages.find((message: any) => message.role === 'assistant')).toMatchObject({
                tool_calls: [{ id: 'grep-mdx', type: 'function', function: { name: 'Grep' } }],
            });
            expect(result.content).toContain('/workspace/found.txt');
            expect(result.content).toContain('unique mdx evidence');
            expect(result.content).not.toContain('hidden mdx evidence');
            expect(task.output).toMatchObject({ exchanges: 2 });
        } else {
            expect(input.tools).toEqual([]); expect(requests).toHaveLength(1);
            expect(requests[0].tools ?? []).toEqual([]);
        }
        expect(exec).not.toHaveBeenCalled();
        await vi.waitFor(async () => expect(await runtime.commandBus.execute(SessionCommand.IsGenerating)).toBe(false));
        const sessions = await runtime.commandBus.execute<SessionGroup[]>(SessionCommand.GetSessions);
        const user = sessions.find(message => message.role === 'user')!;
        await source.driver.writeContent('/project/found.txt', 'updated mdx evidence');
        const fromAssistant = mode === 'agent' && !shell;
        const target = fromAssistant ? { assistantId: sessions.find(message => message.role === 'assistant')!.id } : { userMessageId: user.id };
        expect(await runtime.commandBus.execute(SessionCommand.CanRegenerate, {
            messageId: fromAssistant ? target.assistantId : target.userMessageId,
        })).toEqual({ allowed: true });
        const rerun = await runtime.commandBus.execute<RegenerateResult>(fromAssistant ? SessionCommand.Regenerate : SessionCommand.RegenerateFromUser, {
            ...target, options: {overrides},
        });
        expect(rerun.branchCreated).toBe(true);
        if (mode === 'agent' && !shell) await approveGrep(runtime, id, false);
        await vi.waitFor(async () => {
            const tasks = await runtime.kernel.kernel.listSessionTasks(id);
            expect(tasks).toHaveLength(2);
            expect(tasks.every(record => record.status === 'succeeded')).toBe(true);
        }, { timeout: 10_000 });
        if (mode === 'agent' && shell) {
            const input = {sessionId: id, toolId: 'Grep', permission: null, revision: 1, operationId: 'grep-inherit'};
            expect(await runtime.commandBus.execute(ToolPermissionCommand.Set, input)).toEqual({revision: 2});
            expect(await runtime.commandBus.execute(ToolPermissionCommand.Set, input)).toEqual({revision: 2});
        }
        const tasks = await runtime.kernel.kernel.listSessionTasks(id);
        const retry = tasks.find(record => record.id !== task.id)!;
        expect(retry.program).toEqual(task.program);
        expect(retry.input).toMatchObject({ allowedToolIds: input.allowedToolIds });
        expect(tasks.find(record => record.id === task.id)).toEqual(task);
        expect(requests).toHaveLength(mode === 'agent' ? 4 : 2);
        if (mode === 'agent') {
            expect(requests[2].messages.some((message: any) => message.role === 'assistant')).toBe(false);
            const repeatedSearch = requests[3].messages.find((message: any) => message.role === 'tool');
            expect(repeatedSearch.content).toContain('updated mdx evidence');
            expect(repeatedSearch.content).not.toContain('unique mdx evidence');
        }
    } finally { releaseSearch(); unsubscribe(); await runtime.dispose(); }
});

it('retains the accepted queue mode when a project conversation is switched again', async () => {
    const catalogs: string[][] = [];
    let releaseFirst!: () => void;
    const first = new Promise<void>(resolve => {releaseFirst = resolve;});
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
        const request = JSON.parse(options.body);
        catalogs.push((request.tools ?? []).map((tool: {function: {name: string}}) => tool.function.name));
        if (catalogs.length === 1) await first;
        return Response.json({id: 'completion', object: 'chat.completion', model: 'mock-model',
            choices: [{index: 0, message: {role: 'assistant', content: 'Done'}, finish_reason: 'stop'}]});
    }));
    const runtime = await createApplicationRuntime({backend: await backend(), ownerKind: 'tauri', digitalTwinAutoStart: false,
        defaultSessionDirectory: '/home/admin/project'});
    try {
        const id = await runtime.sessionRepository.createSession('Switch tool permission');
        await runtime.commandBus.execute(SessionCommand.Bind, {sessionId: id});
        const settings = (executionMode: 'chat' | 'agent') => runtime.sessionRepository.saveSessionSettings(id, {executionMode});
        const send = (text: string) => runtime.commandBus.execute(SessionCommand.Send, {text, files: [], agentId: 'default',
            overrides: {streamMode: false}});
        await settings('chat'); await send('First');
        await vi.waitFor(() => expect(catalogs).toHaveLength(1));
        await settings('agent'); await send('Queued with tools');
        await settings('chat'); await send('Queued without tools');
        releaseFirst();
        await vi.waitFor(async () => {
            const tasks = await runtime.kernel.kernel.listSessionTasks(id);
            expect(tasks).toHaveLength(3);
            expect(tasks.every(task => task.status === 'succeeded')).toBe(true);
        }, {timeout: 10_000});
        expect(catalogs).toEqual([[], expect.arrayContaining(['ToolSearch']), []]);
        const tasks = await runtime.kernel.kernel.listSessionTasks(id);
        expect(tasks.find(t => t.labels?.executionMode === 'agent')?.input).toMatchObject({
            allowedToolIds:expect.arrayContaining(['Write','session_blackboard_publish'])});
        expect(await runtime.sessionRepository.getSessionSettings(id)).toMatchObject({executionMode: 'chat'});
    } finally {releaseFirst(); await runtime.dispose();}
});

it('answers host status and a follow-up about an older conversation through a chat-mode Superadmin Session', async () => {
    const requests: Array<{tools?: Array<{function: {name: string}}>; messages: Array<{role: string; content: string}>}> = [];
    let earlierSessionId: string;
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
        requests.push(JSON.parse(options.body));
        const query = requests.length === 1 ? {name: 'superadmin_list_resources', parameters: {kind: 'host'}}
            : requests.length === 3 ? {name: 'superadmin_read_session_history', parameters: {sessionId: earlierSessionId}} : undefined;
        const message = query ? {role: 'assistant', content: '', tool_calls: [{
            id: 'read-' + requests.length, type: 'function',
            function: {name: query.name, arguments: JSON.stringify(query.parameters)},
        }]} : {role: 'assistant', content: 'NestOS is ready'};
        return Response.json({id: 'completion', object: 'chat.completion', created: 1, model: 'mock-model',
            choices: [{index: 0, message, finish_reason: query ? 'tool_calls' : 'stop'}]});
    }));
    const runtime = await createApplicationRuntime({backend: await backend(), ownerKind: 'tauri', digitalTwinAutoStart: false});
    try {
        const service = runtime.superadmin!;
        const earlier = await service.createSessionDraft({title: 'Earlier work'});
        earlierSessionId = earlier.sessionId;
        await new RoundLog(runtime.sessionRepository, earlierSessionId).append('main', {
            id: 'earlier-work', sessionId: earlierSessionId, historyParentIds: [], executions: [], origin: 'user',
            input: [{role: 'user', content: '修复归档入口'}], output: [{role: 'assistant', content: '已统一归档入口'}],
            status: 'completed', createdAt: Date.now(), completedAt: Date.now(),
        });
        const {sessionId, title} = await service.createSessionDraft();
        expect(title).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}Z$/);
        await runtime.sessionRepository.saveSessionSettings(sessionId, {executionMode: 'chat', executionModeLocked: true});
        await runtime.commandBus.execute(SessionCommand.Bind, {sessionId});
        const text = '当前工作台状态如何';
        await runtime.commandBus.execute(SessionCommand.Send, {text, files: [], agentId: 'default',
            overrides: {executionMode: 'chat', streamMode: false}});
        await vi.waitFor(async () => expect(await service.openSession(sessionId)).toMatchObject({
            title: text, lastResponseAt: expect.any(Number),
        }), {timeout: 10_000});
        expect(requests).toHaveLength(2);
        expect(requests[0].messages).toContainEqual(expect.objectContaining({role: 'system',
            content: expect.stringContaining('signed-in NestOS operator')}));
        expect(requests[0].tools?.map(tool => tool.function.name)).toContain('ToolSearch');
        const policy = await service.conversationContext(sessionId);
        expect(policy?.managedToolIds).toEqual(expect.arrayContaining(['superadmin_list_resources', 'superadmin_read_session_history']));
        expect(JSON.stringify(requests[0].messages).match(/session_blackboard_publish/g)).toHaveLength(1);
        expect(requests[1].messages).toContainEqual(expect.objectContaining({role: 'tool',
            content: expect.stringContaining('"status":"ready"')}));
        await vi.waitFor(async () => expect(await runtime.commandBus.execute(SessionCommand.IsGenerating)).toBe(false));
        await runtime.commandBus.execute(SessionCommand.Send, {text: '列出上面会话内容要点和改动', files: [], agentId: 'default',
            overrides: {executionMode: 'chat', streamMode: false}});
        await vi.waitFor(async () => {
            const tasks = await runtime.kernel.kernel.listSessionTasks(sessionId);
            expect(tasks).toHaveLength(2);
            expect(tasks.every(task => task.status === 'succeeded')).toBe(true);
        }, {timeout: 10_000});
        expect(requests[3].messages).toContainEqual(expect.objectContaining({role: 'tool',
            content: expect.stringContaining('已统一归档入口')}));
    } finally {await runtime.dispose();}
}, 18_000);

it('recovers the title and removes the inherited project workspace of a legacy superadmin Session', async () => {
    const runtime = await createApplicationRuntime({backend: await backend(), ownerKind: 'tauri', startupMode: 'server', digitalTwinAutoStart: false});
    try {
        const service = runtime.superadmin!, project = await runtime.projects.personal();
        const parent = `${await runtime.projects.sessionFolder(project)}/@superadmin`, folder = `${parent}/@sessions`;
        const repository = runtime.sessionRepository;
        for (const path of [parent, folder, '/@superadmin', '/@superadmin/@sessions']) await repository.createFolder(path);
        const sessionId = 'legacy-superadmin', createdAt = Date.now();
        await repository.createSessionWithId(sessionId, 'Superadmin', 'web', folder);
        await service.store.saveSession({sessionId, title: 'Superadmin', ownerId: 'admin', createdAt, updatedAt: createdAt, isDraft: true});
        await runtime.directoryMounts.setWorkspace(sessionId, project.project.directory);
        await new RoundLog(runtime.sessionRepository, sessionId).append('main', {
            id: 'legacy-first', sessionId, historyParentIds: [], executions: [], origin: 'user',
            input: [{role: 'user', content: 'Original status question'}],
            output: [{role: 'assistant', content: 'Status'}], status: 'completed', createdAt: Date.now(), completedAt: Date.now(),
        });
        expect(await service.openSession(sessionId)).toMatchObject({title: 'Superadmin'});
        const emptyId = 'legacy-empty';
        await repository.createSessionWithId(emptyId, 'Superadmin', 'web', '/@superadmin/@sessions');
        await service.store.saveSession({sessionId: emptyId, title: 'Superadmin', ownerId: 'admin', createdAt, updatedAt: createdAt, isDraft: true});
        await service.start();
        expect(await repository.getManifest(emptyId)).toMatchObject({title: formatDefaultFileTitle(new Date(createdAt)), initialTitlePending: true});
        expect(await runtime.sessionRepository.getManifest(sessionId)).toMatchObject({folder: '/@superadmin/@sessions', title: 'Original status question'});
        expect((await runtime.sessionFiles.inspect(sessionId))?.mounts.some(mount => mount.at === '/workspace')).toBe(false);
        expect(await service.listSessions()).toContainEqual(expect.objectContaining({sessionId, title: 'Original status question'}));
    } finally {await runtime.dispose();}
}, 18_000);

it('discovers the blackboard on demand and publishes only after write approval', async () => {
    const publish = 'session_blackboard_publish';
    const requests: Array<{tools:{function:{name:string}}[];messages:unknown[]}> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
        requests.push(JSON.parse(options.body));
        const action = requests.length === 1 ? {name:'ToolSearch', args:{query:'select:'+publish}}
            : requests.length === 2 ? {name:publish, args:{mode:'document',title:'Plan',markdown:'- [ ] Ship'}} : undefined;
        const message = action ? {role:'assistant',content:'',tool_calls:[{id:'call-'+requests.length,type:'function',
            function:{name:action.name,arguments:JSON.stringify(action.args)}}]} : {role:'assistant',content:'Published'};
        return Response.json({id:'completion',object:'chat.completion',model:'mock-model',
            choices:[{index:0,message,finish_reason:action?'tool_calls':'stop'}]});
    }));
    const runtime = await createApplicationRuntime({backend:await backend(),ownerKind:'tauri',digitalTwinAutoStart:false});
    try {
        const sessionId = await runtime.sessionRepository.createSession('Notes');
        await runtime.commandBus.execute(SessionCommand.Bind,{sessionId});
        await runtime.commandBus.execute(SessionCommand.Send,{text:'Pin the plan',files:[],agentId:'default',
            overrides:{executionMode:'agent',streamMode:false}});
        const kernel = runtime.kernel.kernel;
        const board = bindApplicationBackend(runtime).blackboard!;
        const {task,request} = await vi.waitFor(async () => {
            const [task] = await kernel.listSessionTasks(sessionId);
            const request = Object.values(task?.interactions ?? {}).find(r=>r.status==='pending');
            if (!request) throw new Error('Expected a pending publish');
            return {task,request};
        },{timeout:6000});
        expect(request.payload).toMatchObject({toolPermission:{access:'write',outcome:'ask'}});
        expect(requests[0].tools.map(t=>t.function.name)).not.toContain(publish);
        expect(requests[1].tools.map(t=>t.function.name)).toContain(publish);
        expect(await board.read(sessionId,'main')).toBeUndefined();
        await (await kernel.openTask(task.id)).respond({interactionId:request.id,value:{approved:true}},{requestId:task.id+'-ok'});
        await vi.waitFor(async () => expect((await kernel.listSessionTasks(sessionId))[0]?.status).toBe('succeeded'),{timeout:6000});
        expect((await board.read(sessionId,'main'))?.datasets).toMatchObject([{title:'Plan',markdown:'- [ ] Ship'}]);
        expect(JSON.stringify(requests[2].messages)).toContain('published');
        const current=(await board.read(sessionId,'main'))!;
        const input={sessionId,branch:'main',datasetId:current.datasets[0].id,revision:current.revision,operationId:'approve-plan',
            review:'locked' as const,markdown:'Do not put this long human edit in the prompt.'};
        await board.editDataset!(input);
        await board.editDataset!(input);
        expect((await board.read(sessionId,'main'))?.datasets[0].review).toBe('locked');
        await runtime.commandBus.execute(SessionCommand.Send,{text:'Continue',files:[],agentId:'default',
            overrides:{executionMode:'agent',streamMode:false}});
        await vi.waitFor(()=>expect(requests.length).toBeGreaterThan(3),{timeout:6000});
        const next=JSON.stringify(requests[3].messages);
        expect(next).toContain('markdownChanged');
        expect(next).toContain('locked');
        expect(next).not.toContain(input.markdown);
    } finally { await runtime.dispose(); }
}, 18000);

it('omits blackboard instructions and grants when the account cannot use the tools', async () => {
    let messages: unknown;
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
        messages = JSON.parse(options.body).messages;
        return Response.json({id:'completion',object:'chat.completion',model:'mock-model',
            choices:[{index:0,message:{role:'assistant',content:'OK'},finish_reason:'stop'}]});
    }));
    const runtime = await createApplicationRuntime({backend:await backend(),ownerKind:'tauri',digitalTwinAutoStart:false,
        moduleAuthorization(action,id) {
            if (action === 'tools.use' && id?.startsWith('session_blackboard_')) throw new Error('denied');
        }});
    try {
        const sessionId = await runtime.sessionRepository.createSession('Restricted tools');
        await runtime.commandBus.execute(SessionCommand.Bind,{sessionId});
        await runtime.commandBus.execute(SessionCommand.Send,{text:'Hello',files:[],agentId:'default',
            overrides:{executionMode:'agent',streamMode:false}});
        const kernel = runtime.kernel.kernel;
        await vi.waitFor(async () => expect((await kernel.listSessionTasks(sessionId))[0]?.status).toBe('succeeded'),{timeout:6000});
        const [task] = await kernel.listSessionTasks(sessionId);
        expect(JSON.stringify(messages)).not.toContain('session_blackboard');
        expect(JSON.stringify(task.input)).not.toContain('session_blackboard');
    } finally {await runtime.dispose();}
}, 15000);

it('lets the model discover deployment and waits for external write approval', async () => {
    const publish = 'nestos_deploy';
    const requests: Array<{tools:{function:{name:string}}[];messages:unknown[]}> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
        requests.push(JSON.parse(options.body));
        const action = requests.length === 1 ? {name:'ToolSearch', args:{query:'select:'+publish}}
            : requests.length === 2 ? {name:publish, args:{}} : undefined;
        const message = action ? {role:'assistant',content:'',tool_calls:[{id:'call-'+requests.length,type:'function',
            function:{name:action.name,arguments:JSON.stringify(action.args)}}]} : {role:'assistant',content:'Published'};
        return Response.json({id:'completion',object:'chat.completion',model:'mock-model',
            choices:[{index:0,message,finish_reason:action?'tool_calls':'stop'}]});
    }));
    const deploy=vi.fn().mockResolvedValue({state:'running'});
    const preview=vi.spyOn(deployment,'serviceProjectCandidate').mockReturnValue({
        serverId:'server',serverProjectId:'project',principalId:'admin',root:'/x',alias:'prj'});
    const binding=vi.spyOn(deployment,'resolveServiceProject').mockResolvedValue({
        serverId:'server',serverProjectId:'project',principalId:'admin',root:'/x',alias:'prj'});
    const runtime=await createApplicationRuntime({backend:await backend(),ownerKind:'tauri',digitalTwinAutoStart:false,
        serviceControl:{describe:vi.fn(),submit:vi.fn(),inspect:vi.fn(),sessionRelease:{available:async()=>true,deploy,status:vi.fn()}}});
    try {
        const sessionId='release-test',folder=await runtime.projects.sessionFolder(await runtime.projects.personal());
        await runtime.sessionRepository.createSessionWithId(sessionId,'Release','web',folder);
        await runtime.commandBus.execute(SessionCommand.Bind,{sessionId});
        await runtime.commandBus.execute(SessionCommand.Send,{text:'请把当前版本上线',files:[],agentId:'default',
            overrides:{executionMode:'agent',streamMode:false}});
        const kernel=runtime.kernel.kernel;
        await vi.waitFor(()=>expect(requests.length).toBeGreaterThan(0),{timeout:6000});
        expect(JSON.stringify(requests[0].messages)).toContain('call nestos_deploy once');
        expect(requests[0].tools.map(t=>t.function.name)).not.toContain(publish);
        const {task,request}=await vi.waitFor(async()=>{
            const [task]=await kernel.listSessionTasks(sessionId);
            const request=Object.values(task?.interactions??{}).find(r=>r.status==='pending');
            if(!request)throw new Error('Expected pending deployment '+task?.status);
            return {task,request};
        },{timeout:6000});
        expect(requests[1].tools.map(t=>t.function.name)).toContain(publish);
        expect(deploy).not.toHaveBeenCalled();
        expect(binding).not.toHaveBeenCalled();
        await (await kernel.openTask(task.id)).respond({interactionId:request.id,value:{approved:true}},{requestId:task.id+'-ok'});
        await vi.waitFor(()=>expect(deploy).toHaveBeenCalledOnce(),{timeout:6000});
    } finally {preview.mockRestore();binding.mockRestore();await runtime.dispose();}
});
