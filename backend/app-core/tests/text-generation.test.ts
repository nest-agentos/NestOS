import {SessionCommand, type SessionInstructionQueue} from '@nestos/llm-session/contracts';
import {afterEach, expect, it, vi} from 'vitest';
import {textRuntime, response} from './helpers/text-runtime';
import {listTextModels} from '../src/configuration/text-generation';
import {folderBrowserPath, projectConversationsPath, projectConversationEntryPath} from '@nestos/app-contracts';
const cleanup: Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();vi.restoreAllMocks();});
async function fixture(){const f=await textRuntime();cleanup.push(f.close);return f;}
it('uses ordinary Session output settings instead of imposing a generation-specific token cap', async () => {
 const {view,input,fetch}=await fixture();
 fetch.mockImplementation(async (_url,options)=>JSON.parse(options.body).max_tokens===undefined?response('--complete--'):response('','length'));
 expect(await view.backend.generateText(input)).toBe('--complete--');
 expect(JSON.parse(fetch.mock.calls[0][1].body).max_tokens).toBeUndefined();expect(fetch).toHaveBeenCalledOnce();
},20000);
it('sends a complete named text attachment with the original generation and rejects invalid documents', async () => {
    const {view, input, fetch} = await fixture();
    const document = {name: 'fixture-record.json', text: JSON.stringify({moves: [[1, 0, 'h2e2'], [2, 1, 'h9g7']]})};
    await expect(view.backend.generateText({...input, document: {...document, name: '../outside.json'}}))
        .rejects.toMatchObject({code: 'TEXT_DOCUMENT_INVALID'});
    expect(fetch).not.toHaveBeenCalled();
    await expect(view.backend.generateText({...input, operationId: 'other-step', source: 'UNRELATED_STEP_CONTEXT'})).resolves.toBe('--generated--');
    await expect(view.backend.generateText({...input, document})).resolves.toBe('--generated--');
    const body = JSON.parse(fetch.mock.lastCall![1].body);
    const text = body.messages.flatMap((message: {content: string | {text: string}[]}) =>
        typeof message.content === 'string' ? [message.content] : message.content.map(part => part.text)).join('\n');
    expect(text).toContain(document.name); expect(text).toContain(document.text);
    expect(text).not.toContain('UNRELATED_STEP_CONTEXT');
},20000);
it('persists repeat generations as rounds in the personal project with the selected model',async()=>{
 const {runtime,view,input,fetch}=await fixture();
 const other=await runtime.projects.create('Other default');await runtime.projects.setDefaultProject(other.project.id);
 input.sessionId=await view.backend.createSessionDraft({title:'Generated in Personal',inputText:''});
 expect(await view.backend.generateText({...input,connectionId:'default',modelId:'alternate'})).toBe('--generated--');
 expect(await view.backend.generateText({...input,operationId:'second',previousDraft:'Old draft'})).toBe('--generated--');
 const rounds=(await runtime.sessionRepository.readHistoryChain(input.sessionId)).rounds;
 expect(rounds).toHaveLength(2);expect(rounds.every(round=>round.status==='completed')).toBe(true);
 expect(JSON.parse(fetch.mock.calls[0][1].body).model).toBe('alternate');
 expect(JSON.stringify(rounds[0].input)).toContain(input.prompt);
 expect(JSON.stringify(JSON.parse(fetch.mock.calls[0][1].body).messages)).toContain(input.prompt);
 expect(JSON.stringify(rounds[1].input)).toContain('Old draft');
 const personal=await runtime.projects.personal();expect((await runtime.sessionRepository.getManifest(input.sessionId)).folder).toBe(await runtime.projects.sessionFolder(personal));
},20000);
it('rejects invalid models without provider calls and reports empty or truncated output',async()=>{
 const {view,input,fetch}=await fixture();
 await expect(view.backend.generateText({...input,modelId:'missing'})).rejects.toMatchObject({code:'TEXT_MODEL_UNAVAILABLE'});expect(fetch).not.toHaveBeenCalled();
 fetch.mockResolvedValueOnce(response('','stop'));await expect(view.backend.generateText(input)).rejects.toMatchObject({code:'TEXT_OUTPUT_EMPTY'});
 fetch.mockResolvedValueOnce(response('Partial','length'));expect(await view.backend.generateText({...input,operationId:'truncated'})).toBe('Partial');
 fetch.mockResolvedValueOnce(response('','length'));await expect(view.backend.generateText({...input,operationId:'empty-truncated'})).rejects.toMatchObject({code:'TEXT_OUTPUT_EMPTY'});
},20000);
it('cancels only the generated task and retains its session history',async()=>{
 const {runtime,view,input,fetch}=await fixture();
 fetch.mockImplementationOnce(async (_url,options)=>new Promise((_resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')))));
 const pending=view.backend.generateText(input),assertion=expect(pending).rejects.toMatchObject({code:'TEXT_CANCELLED'});
 await vi.waitFor(()=>expect(fetch).toHaveBeenCalled(),{timeout:10000});await view.backend.cancelTextGeneration(input.operationId);await assertion;
 expect((await runtime.sessionRepository.readHistoryChain(input.sessionId)).rounds).toHaveLength(1);
 await view.backend.cancelTextGeneration('early');await expect(view.backend.generateText({...input,operationId:'early'})).rejects.toMatchObject({code:'TEXT_CANCELLED'});
},20000);
it('removes a queued generation without cancelling the active generation in the same session',async()=>{
 const {runtime,view,input,fetch}=await fixture();
 const lease=await runtime.openConversation(input.sessionId);cleanup.push(()=>lease.dispose());
 fetch.mockImplementationOnce(async (_url,options)=>new Promise((_resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')))));
 const first=view.backend.generateText(input),firstResult=expect(first).rejects.toMatchObject({code:'TEXT_CANCELLED'});
 await vi.waitFor(()=>expect(fetch).toHaveBeenCalledOnce(),{timeout:10000});
 const second=view.backend.generateText({...input,operationId:'queued'}),secondResult=expect(second).rejects.toMatchObject({code:'TEXT_CANCELLED'});
 await vi.waitFor(async()=>{const queue=await lease.commandBus.execute<SessionInstructionQueue>(SessionCommand.GetInstructionQueue);expect(queue.items.some(item=>item.id==='queued' && item.state==='pending')).toBe(true);});
 await view.backend.cancelTextGeneration('queued');await secondResult;
 expect(fetch).toHaveBeenCalledOnce();await view.backend.cancelTextGeneration('first');await firstResult;
},20000);
it('joins cancellation before releasing the application view',async()=>{
 const {view,input,fetch}=await fixture();
 fetch.mockImplementationOnce(async (_url,options)=>new Promise((_resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')))));
 const pending=view.backend.generateText(input),result=expect(pending).rejects.toMatchObject({code:'TEXT_CANCELLED'});
 await vi.waitFor(()=>expect(fetch).toHaveBeenCalledOnce(),{timeout:10000});await view.close();await result;
},20000);

it('lists configured text connections with keys and their selected model only', async () => {
    const connection = {name: 'Configured', providerId: 'provider', model: 'chat', enabled: true, hasApiKey: true};
    const connections = [
        {...connection, id: 'ready'}, {...connection, id: 'no-key', hasApiKey: false, credentialsReady: true},
        {...connection, id: 'disabled', enabled: false}, {...connection, id: 'no-chat', model: 'audio'},
        {...connection, id: 'unready', credentialsReady: false}, {...connection, id: 'disabled-provider', providerId: 'disabled'},
    ];
    const provider = {enabled: true, models: [{id: 'chat', name: 'Chat'}, {id: 'alternate'}, {id: 'audio', category: 'audio'}]};
    const agents = {
        getConnections: async () => connections, getDefaultConnection: async () => connections[1],
        getProvider: (id: string) => ({...provider, enabled: id !== 'disabled'}),
    } as unknown as Parameters<typeof listTextModels>[0];
    await expect(listTextModels(agents, {configuredConnectionsOnly: true})).resolves.toEqual([
        {id: 'ready', name: 'Configured', model: 'chat', models: [{id: 'chat', name: 'Chat'}], available: true, default: false, thinkingOffAvailable: false},
    ]);
    expect((await listTextModels(agents))[0].models.map(model => model.id)).toEqual(['chat', 'alternate']);
});

it('projects nested Session folders and reads summaries only when their directory opens', async () => {
    const {runtime, view} = await fixture();
    const sessionId = 'nested-game-session';
    await view.backend.createSessionDraft({sessionId, title: '娱乐-中国象棋-2026-11-29 20:58', inputText: '', folderSegments: ['娱乐', '中国象棋']});
    const personal = await runtime.projects.personal();
    const base = await runtime.projects.sessionFolder(personal);
    expect((await runtime.sessionRepository.getManifest(sessionId)).folder).toBe(`${base}/娱乐/中国象棋`);
    const folders = (await runtime.sessionRepository.listFolders()).map(folder => folder.path);
    expect(folders).toContain(`${base}/娱乐`);
    expect(folders).toContain(`${base}/娱乐/中国象棋`);
    const summaries = vi.spyOn(runtime.sessionRepository, 'listSummariesInFolder');
    const allSummaries = vi.spyOn(runtime.sessionRepository, 'listSummaries');
    const viewBrowser = (await view.backend.workbenchView({initialNavigation: false})).browser;
    try {
        const root = await viewBrowser.readDirectory!(folderBrowserPath(personal.path));
        const organization = folderBrowserPath(base + '/娱乐');
        expect(root.nodes.filter(node => node.path === organization)).toHaveLength(1);
        expect(root.nodes.find(node => node.path === organization)?.metadata.sessionFolder).toBe(true);
        expect(root.nodes.some(node => node.path === folderBrowserPath(base))).toBe(false);
        const listPath = projectConversationsPath(personal.path);
        const conversations = await viewBrowser.readDirectory!(listPath);
        expect(conversations.nodes[0]).toMatchObject({path: projectConversationEntryPath(listPath, organization),
            metadata: {sessionFolder: true, navigationTarget: organization}});
        expect(conversations.nodes.some(node => node.path.endsWith('/' + sessionId))).toBe(false);
        expect((await viewBrowser.readDirectory!(projectConversationsPath(personal.path, {recent: true}))).nodes
            .some(node => node.metadata.sessionFolder === true)).toBe(false);
        expect(summaries).not.toHaveBeenCalled();
        const entertainment = await viewBrowser.readDirectory!(folderBrowserPath(base + '/娱乐'));
        expect(entertainment.nodes.find(node => node.metadata.title === '中国象棋')?.metadata.sessionFolder).toBe(true);
        const chess = await viewBrowser.readDirectory!(folderBrowserPath(base + '/娱乐/中国象棋'));
        expect(chess.nodes.map(node => node.path)).toEqual([folderBrowserPath(base + '/娱乐/中国象棋') + '/' + sessionId]);
        expect(summaries.mock.calls).toEqual([[base + '/娱乐'], [base + '/娱乐/中国象棋']]);
        expect(allSummaries).not.toHaveBeenCalled();
    } finally {await viewBrowser.dispose();}
}, 20000);

it('sends the provider off command despite connection and model defaults, and rejects unknown support', async () => {
    const f = await textRuntime(true); cleanup.push(f.close);
    const {view, input, fetch} = f;
    await expect(view.backend.generateText({...input, thinkingEnabled: false})).resolves.toBe('--generated--');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({thinking: {type: 'disabled'}});
    expect(JSON.parse(fetch.mock.calls[0][1].body)).not.toHaveProperty('reasoning_effort');
    await expect(view.backend.generateText({...input, operationId: 'unknown-thinking', modelId: 'alternate', thinkingEnabled: false}))
        .rejects.toMatchObject({code: 'TEXT_THINKING_OFF_UNAVAILABLE'});
    expect(fetch).toHaveBeenCalledTimes(1);
}, 20000);
