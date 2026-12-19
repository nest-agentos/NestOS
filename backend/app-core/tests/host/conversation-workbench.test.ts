import {expect, it, vi} from 'vitest';
import {FSError} from '@nestos/vfs-core';
import type {ApplicationBackend, LocalApplicationServices} from '@nestos/app-contracts/services';
import {ConversationWorkbench} from '../../src/host/conversation-workbench';

function fixture() {
    const stop = vi.fn(), subscribe = vi.fn(() => stop), nativeListeners = new Set<() => void>();
    const snapshot = {sessionId: 'native', title: 'Native', messages: [], requests: [], pending: false, supportsModels: true, supportsSlashCommands: true, supportsMetrics: true};
    const conversation = {kind: 'native', snapshot: () => snapshot, read: vi.fn(async () => snapshot),
        readComposerDraft: vi.fn(async () => ({revision: 'r1', data: '{}'})), models: vi.fn(async () => ({models: []})),
        commands: vi.fn(async () => []), refreshMetrics: vi.fn(async () => snapshot), close: vi.fn(async () => {}),
        subscribe: (listener: () => void) => {nativeListeners.add(listener); return () => nativeListeners.delete(listener);},
        send: vi.fn(), respond: vi.fn(), interrupt: vi.fn()};
    const project = {path: '/P', name: 'P', project: {id: 'p'}};
    const node = {path: '/', name: '', type: 'directory', parentPath: '', tags: [], metadata: {}};
    const fs = {revision: 0, onAny: subscribe, driver: {getNode: vi.fn(async () => node), getChildren: vi.fn(async () => [])}};
    const browser = {fs, readDirectory: vi.fn(async () => ({node, nodes: [], directories: [], navigation: undefined})), dispose: vi.fn(async () => {})}, connections = {update: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const projects = {favorites: {subscribe}, drafts: {onPromoted: subscribe}, forFolder: vi.fn(async () => project),
        navigation: vi.fn(async () => ({projects: [project], path: '/', loadPaths: [], offlineProjectIds: [], pendingDeletions: 0})),
        remoteMounts: {onChange: subscribe, list: () => [], projectConversation: vi.fn(async () => conversation)}};
    const services = {sessionRepository: {subscribe}, sessionFiles: {subscribe}, kernel: {kernel: {onChanged: subscribe}},
        sessionManager: {onEvent: subscribe, onGlobalEvent: subscribe, getSnapshot: () => ({})}, agentService: {onChange: subscribe}, projects} as unknown as LocalApplicationServices;
    const backend = {workbenchView: vi.fn(async () => ({browser, connections, lifecycle: {}})), readUiDocuments: vi.fn(async () => ({layout: {version: 1}}))} as unknown as ApplicationBackend;
    return {services, backend, projects, conversation, nativeListeners, browser, connections, stop};
}
const request = {resourceId: '/folder:P/@harness/native/native', documents: ['layout']};
it('combines workbench navigation with only the requested session activities', async () => {
    const f = fixture(), sessionActivity = vi.fn(async (id: string) => {
        if (id === 'removed') throw new FSError('ENOENT', 'Session missing');
        return {id};
    });
    Object.assign(f.services.kernel.kernel, {sessionActivity});
    const getManifest = vi.fn(async () => ({currentBranch: 'main', createdAt: 1, updatedAt: 5, lastResponseAt: 4}));
    Object.assign(f.services.sessionRepository, {getManifest});
    const view = await new ConversationWorkbench(f.services).initialize(f.backend, request);
    try {
        const result = await view.readRefresh({navigation: {projectId: null}, activity: ['a', 'a', 'removed'], sessionId: 'a'});
        expect(result).toMatchObject({navigation: {statuses: {}}, activity: {a: {id: 'a'}, removed: null},
            session: {id: 'a', manifest: {currentBranch: 'main', lastResponseAt: 4}}});
        expect(getManifest).toHaveBeenCalledExactlyOnceWith('a');
        expect(f.browser.readDirectory).toHaveBeenCalledOnce();
        expect(sessionActivity.mock.calls).toEqual([['a'], ['removed']]);
    } finally {await view.dispose();}
});
it('prepares fresh read models, observes once and releases all owned resources', async () => {
    const f = fixture(), view = await new ConversationWorkbench(f.services).initialize(f.backend, request);
    expect(view.documents).toEqual({layout: {version: 1}}); expect(view.native?.draft).toEqual({revision: 'r1', data: '{}'});
    for (const method of ['read', 'readComposerDraft'] as const) expect(f.conversation[method]).toHaveBeenCalledOnce();
    expect(f.conversation.read).toHaveBeenCalledWith({includeUsage: false});
    for (const method of ['models', 'commands', 'refreshMetrics'] as const) expect(f.conversation[method]).not.toHaveBeenCalled();
    expect(view.native?.deferredMetadata).toBe(true);
    expect(f.backend.workbenchView).toHaveBeenCalledWith(expect.objectContaining({chatControls: false, initialNavigation: false}));
    expect(f.projects.forFolder).toHaveBeenCalledExactlyOnceWith('/P');
    expect(f.connections.update).toHaveBeenCalledOnce();
    expect(f.conversation.send).not.toHaveBeenCalled(); expect(f.conversation.respond).not.toHaveBeenCalled(); expect(f.conversation.interrupt).not.toHaveBeenCalled();
    const received = vi.fn(), off = await view.subscribe(received);
    for (const listener of f.nativeListeners) listener();
    expect(received).toHaveBeenCalledWith(expect.objectContaining({topic: 'conversation', value: {resourceId: request.resourceId}}));
    off(); await view.dispose(); await view.dispose();
    expect(f.conversation.close).toHaveBeenCalledOnce(); expect(f.browser.dispose).toHaveBeenCalledOnce(); expect(f.connections.dispose).toHaveBeenCalledOnce(); expect(f.nativeListeners.size).toBe(0);
});
it('returns the cold native sidebar, conversation and composer with one opening', async () => {
    const f = fixture();
    const baseline = {streamId: 'journal', sequence: 4};
    const eventBaseline = vi.fn(async () => baseline);
    Object.assign(f.services, {events: {onChange: () => () => {}, eventBaseline,
        notificationSummary: async () => ({head: baseline, unread: 2})}});
    let finishHistory!: () => void;
    f.conversation.read.mockImplementationOnce(() => new Promise(resolve => {finishHistory = () => resolve(f.conversation.snapshot());}));
    const {openView} = await import('../../src/host/open-view');
    const opening = openView(f.services, f.backend, {...request, workbench: {}});
    await vi.waitFor(() => {
        expect(f.browser.readDirectory).toHaveBeenCalledOnce();
        expect(f.conversation.models).toHaveBeenCalledOnce();
        expect(f.conversation.commands).toHaveBeenCalledOnce();
        expect(f.conversation.read).toHaveBeenCalledOnce();
    });
    finishHistory();
    const opened = await opening;
    try {
        expect(opened.initialUnreadNotifications).toBe(2);
        expect(opened.eventBaseline).toEqual(baseline);
        expect(eventBaseline).not.toHaveBeenCalled();
        expect(opened.conversationWorkbench).toMatchObject({native: {models: {models: []}, commands: [], deferredMetadata: false},
            initialNavigation: {statuses: {}}});
        expect(f.browser.readDirectory).toHaveBeenCalledExactlyOnceWith('/folder:P', expect.objectContaining({projectId: 'p'}));
        expect(f.conversation.models).toHaveBeenCalledOnce();
        expect(f.conversation.commands).toHaveBeenCalledOnce();
        expect(f.conversation.refreshMetrics).not.toHaveBeenCalled();
    } finally {await opened.dispose();}
});
it('starts compact conversation history while documents load and keeps catalogs out of the opening', async () => {
    const f = fixture();
    Object.assign(f.projects.remoteMounts, {list: () => [{at: '/', connectionId: 'node'}], connectionName: () => 'Project node'});
    let release!: () => void;
    vi.mocked(f.backend.readUiDocuments).mockImplementationOnce(() => new Promise(resolve => {release = () => resolve({});}));
    const opening = new ConversationWorkbench(f.services).initialize(f.backend, {...request,
        resourceId: '/folder:P/@harness/codex/native', initialPage: {sidebar: false, composer: false, historyWindow: 'compact'}});
    try {
        await vi.waitFor(() => expect(f.conversation.read).toHaveBeenCalledExactlyOnceWith({includeUsage: false, historyWindow: 'compact'}));
        expect(f.conversation.readComposerDraft).toHaveBeenCalledOnce();
        expect(f.conversation.models).not.toHaveBeenCalled();
        expect(f.conversation.commands).not.toHaveBeenCalled();
        expect(f.browser.readDirectory).not.toHaveBeenCalled();
        release();
        expect((await opening).native).toMatchObject({deferredMetadata: true, issues: {}, draft: {revision: 'r1'},
            connection: {id: 'node', name: 'Project node'}});
    } finally {release(); await (await opening).dispose();}
});
it('keeps the native view usable if the sidebar or composer read fails', async () => {
    const f = fixture();
    f.browser.readDirectory.mockRejectedValueOnce(new FSError('EIO', 'Sidebar unavailable'));
    f.conversation.models.mockRejectedValueOnce(new FSError('ETIMEDOUT', 'Models unavailable'));
    const opened = await new ConversationWorkbench(f.services).initialize(f.backend, {...request, initialPage: {sidebar: true, composer: true}});
    try {
        expect(opened.initialNavigation).toBeUndefined();
        expect(opened.native).toMatchObject({issues: {models: 'ETIMEDOUT'}, commands: [], deferredMetadata: true});
        expect(opened.failure).toBeUndefined();
    } finally {await opened.dispose();}
});
it('loads the cold AGY model catalog after the composer is visible', async () => {
    const f = fixture();
    const opened = await new ConversationWorkbench(f.services).initialize(f.backend, {...request,
        resourceId: '/folder:P/@harness/agy/native', initialPage: {sidebar: false, composer: true}});
    try {
        expect(opened.native).toMatchObject({deferredMetadata: true, issues: {}});
        expect(f.conversation.read).toHaveBeenCalledOnce();
        expect(f.conversation.models).not.toHaveBeenCalled();
    } finally {await opened.dispose();}
});
it('omits a folded sidebar and unrequested model and command catalogs', async () => {
    const f = fixture();
    vi.mocked(f.backend.readUiDocuments).mockResolvedValueOnce({layout: {version: 1, isSidebarCollapsed: true}});
    const opened = await new ConversationWorkbench(f.services).initialize(f.backend, {...request,
        initialPage: {sidebar: true, composer: false, sidebarDocument: 'layout'}});
    try {
        expect(opened.initialNavigation).toBeUndefined();
        expect(f.browser.readDirectory).not.toHaveBeenCalled();
        expect(f.conversation.models).not.toHaveBeenCalled();
        expect(f.conversation.commands).not.toHaveBeenCalled();
        expect(f.conversation.read).toHaveBeenCalledOnce();
    } finally {await opened.dispose();}
});
it('keeps a denied conversation local to its view while navigation and another conversation remain usable', async () => {
    const f = fixture(); f.conversation.read.mockRejectedValueOnce(new FSError('EACCES', 'Denied'));
    const view = await new ConversationWorkbench(f.services).initialize(f.backend, request);
    expect(view.failure?.code).toBe('EACCES'); expect(view.native).toBeUndefined();
    expect(await view.readNavigation({projectId: null})).toMatchObject({statuses: {}});
    expect((await view.openConversation('/folder:P/@harness/native/other')).project.project.id).toBe('p');
    expect(view.failure).toBeUndefined(); await view.dispose();
});
it('releases a closed native tab and its observation before the rest of the workbench', async () => {
    const f = fixture(), view = await new ConversationWorkbench(f.services).initialize(f.backend, request);
    const opened = view.native!;
    expect(f.nativeListeners.size).toBe(1);
    await opened.conversation.close();
    expect(f.nativeListeners.size).toBe(0);
    expect(view.native).toBeUndefined();
    await view.dispose();
    expect(f.conversation.close).toHaveBeenCalledOnce();
});
it('keeps only the target project interested when the conversation fails and navigation includes other projects', async () => {
    const f = fixture(); f.conversation.read.mockRejectedValueOnce(new FSError('EACCES', 'Denied'));
    Object.assign(f.projects.remoteMounts, {list: () => [{at: '/', serverProjectId: 'native'}], sessionStatus: {subscribe: () => () => {}, records: () => []}});
    f.browser.readDirectory.mockResolvedValueOnce({node: {} as never, nodes: [], directories: [], navigation: {projects: [{project: {id: 'other'}}]} as never});
    const view = await new ConversationWorkbench(f.services).initialize(f.backend, request);
    await view.readNavigation({projectId: null});
    expect(view.failure?.code).toBe('EACCES');
    expect(f.connections.update.mock.calls.every(([ids]) => ids.length === 1 && ids[0] === 'p')).toBe(true);
    await view.dispose();
});
it('releases late resources if closure races preparation', async () => {
    const f = fixture(); let finish!: () => void;
    f.conversation.read.mockImplementationOnce(() => new Promise(resolve => {finish = () => resolve(f.conversation.snapshot());}));
    const view = new ConversationWorkbench(f.services), opening = view.initialize(f.backend, request);
    await vi.waitFor(() => expect(f.conversation.read).toHaveBeenCalledOnce()); await view.dispose(); finish();
    await expect(opening).rejects.toMatchObject({code: 'EIO'});
    expect(f.conversation.close).toHaveBeenCalledOnce(); expect(f.browser.dispose).toHaveBeenCalledOnce();
});
it('opens with the selected native status and publishes the latest complete sidebar through the observation', async () => {
    const f = fixture(), rows = Array.from({length: 80}, (_, i) => ({profileId: 'native', sessionId: String(i)}));
    rows.push({profileId: 'native', sessionId: 'native'});
    Object.assign(f.projects.remoteMounts, {list: () => [{at: '/', serverProjectId: 'native'}],
        sessionStatus: {subscribe: () => () => {}, records: () => rows}});
    f.browser.readDirectory.mockResolvedValueOnce({node: {} as never, nodes: [], directories: [],
        navigation: {projects: [{project: {id: 'p'}}]} as never});
    vi.useFakeTimers();
    const view = new ConversationWorkbench(f.services);
    try {
        await view.initialize(f.backend, {...request, initialPage: {sidebar: true, composer: false}});
        expect(view.initialNavigation?.statuses.p).toEqual([rows.at(-1)]);
        const receive = vi.fn(); await view.subscribe(receive);
        rows.shift(); await vi.advanceTimersByTimeAsync(150);
        expect(receive).toHaveBeenCalledExactlyOnceWith({sequence: view.cursor + 1, topic: 'remoteStatus', value: {projectId: 'p', rows}});
    } finally {vi.useRealTimers(); await view.dispose();}
});
it('samples a burst of project status snapshots before sequencing and cancels pending reads on hide', async () => {
    const f = fixture(), records = vi.fn(() => []); let changed!: () => void;
    Object.assign(f.projects.remoteMounts, {sessionStatus: {records, subscribe: (_: string, notify: () => void) => {
        changed = notify; return () => {};
    }}});
    const view = await new ConversationWorkbench(f.services).initialize(f.backend, request);
    const before = view.eventSnapshot().cursor;
    records.mockClear(); vi.useFakeTimers();
    try {
        for (let i = 0; i < 20; i++) changed();
        await vi.advanceTimersByTimeAsync(150);
        expect(records).toHaveBeenCalledOnce();
        expect(view.eventSnapshot().cursor).toBe(before + 1);
        changed(); await view.setVisible(false);
        await vi.advanceTimersByTimeAsync(200);
        expect(records).toHaveBeenCalledOnce();
    } finally {vi.useRealTimers(); await view.dispose();}
});
it('suspends metadata interests while hidden and releases each registration once', async () => {
    const f = fixture(), released = vi.fn(), subscribe = vi.fn(() => released);
    Object.assign(f.projects.remoteMounts, {sessionStatus: {subscribe, records: () => []}});
    const view = await new ConversationWorkbench(f.services).initialize(f.backend, request);
    expect(subscribe).toHaveBeenCalledOnce(); await view.setVisible(false);
    expect(released).toHaveBeenCalledOnce(); expect(f.connections.update).toHaveBeenLastCalledWith([], expect.any(Number));
    await view.setVisible(true); expect(subscribe).toHaveBeenCalledTimes(2);
    await view.dispose(); expect(released).toHaveBeenCalledTimes(2);
});

it('opens files through one owned observation without preparing a conversation or chat controls', async () => {
    const f = fixture(), chatFactory = vi.fn(async () => ({configuration: {subscribe: vi.fn(() => () => {}), dispose: vi.fn(async () => {})}}));
    const view = await new ConversationWorkbench(f.services, chatFactory as any).initialize(f.backend, {resourceId: '/folder:P/@files/note.md', documents: ['layout']});
    expect(f.backend.workbenchView).toHaveBeenCalledWith(expect.objectContaining({chatControls: false, initialNavigation: false}));
    expect(f.projects.remoteMounts.projectConversation).not.toHaveBeenCalled(); expect(chatFactory).not.toHaveBeenCalled();
    await view.readNavigation({projectId: null});
    expect(f.browser.readDirectory).toHaveBeenCalledWith('/folder:P', expect.objectContaining({includeAncestors: true}));
    const [one, two] = await Promise.all([view.prepareChat(), view.prepareChat()]);
    expect(one).toBe(two); expect(chatFactory).toHaveBeenCalledOnce();
    await view.dispose(); expect(one.configuration!.dispose).toHaveBeenCalledOnce();
});
it('registers the file project before navigation and releases its interest', async () => {
    const f = fixture();
    const view = await new ConversationWorkbench(f.services).initialize(f.backend, {resourceId: '/folder:P/@files/note.md', documents: []});
    expect(f.connections.update).toHaveBeenCalledWith(['p'], expect.any(Number));
    await view.setVisible(false);
    expect(f.connections.update).toHaveBeenLastCalledWith([], expect.any(Number));
    await view.setVisible(true);
    expect(f.connections.update).toHaveBeenLastCalledWith(['p'], expect.any(Number));
    await view.dispose(); expect(f.connections.dispose).toHaveBeenCalledOnce();
});
it('resolves a project folder route before registering its connection interest', async () => {
    const f = fixture();
    const view = await new ConversationWorkbench(f.services).initialize(f.backend, {resourceId: '/folder:P', documents: []});
    expect(f.projects.forFolder).toHaveBeenCalledWith('/P');
    expect(f.connections.update).toHaveBeenCalledWith(['p'], expect.any(Number));
    await view.dispose();
});
it('closes late lazy chat preparation and never publishes it into a disposed workbench', async () => {
    const f = fixture(), dispose = vi.fn(async () => {}); let finish!: () => void;
    const chatFactory = vi.fn(() => new Promise<any>(resolve => {finish = () => resolve({configuration: {dispose}});}));
    const view = await new ConversationWorkbench(f.services, chatFactory).initialize(f.backend, {resourceId: '/folder:P/@files/note.md', documents: []});
    const opening = view.prepareChat(); await view.dispose(); finish();
    await expect(opening).rejects.toMatchObject({code: 'EIO'}); expect(dispose).toHaveBeenCalledOnce(); expect(view.workbench.chat).toBeUndefined();
});
it('releases observations and the prepared browser when document loading fails', async () => {
    const f = fixture(); vi.mocked(f.backend.readUiDocuments).mockRejectedValueOnce(new FSError('EACCES', 'Denied'));
    await expect(new ConversationWorkbench(f.services).initialize(f.backend, {resourceId: '/folder:P/@files/note.md', documents: ['layout']})).rejects.toMatchObject({code: 'EACCES'});
    expect(f.browser.dispose).toHaveBeenCalledOnce(); expect(f.stop).toHaveBeenCalled(); expect(f.projects.remoteMounts.projectConversation).not.toHaveBeenCalled();
});
it('shares the cold file view observation instead of attaching a second set of domain sources', async () => {
    const {openView} = await import('../../src/host/open-view');
    const f = fixture(), resourceId = '/folder:P/@files/note.md';
    const opening = await openView(f.services, f.backend, {resourceId, documents: [], workbench: {initialNavigation: false}},
        request => new ConversationWorkbench(f.services).initialize(f.backend, request));
    expect(opening.conversationWorkbench?.native).toBeUndefined(); expect(opening.workbench.chat).toBeUndefined();
    expect(opening.observation.getViewCursor()).toBe(opening.conversationWorkbench?.cursor);
    await opening.dispose(); expect(f.stop).toHaveBeenCalledTimes(10); expect(f.browser.dispose).toHaveBeenCalledOnce();
});

it('captures the global event baseline before preparing any cold file snapshot', async () => {
    const {openView} = await import('../../src/host/open-view');
    const f = fixture(), baseline = {streamId: 'events', sequence: 3}, eventBaseline = vi.fn(async () => baseline);
    const stop = vi.fn(), onChange = vi.fn(() => stop);
    Object.assign(f.services, {events: {eventBaseline, onChange}});
    const opening = await openView(f.services, f.backend, {resourceId: '/folder:P/@files/note.md', documents: [], workbench: {}},
        request => new ConversationWorkbench(f.services).initialize(f.backend, request));
    expect(opening.eventBaseline).toBe(baseline);
    expect(opening.sharedEventHints).toBe(true);
    expect(onChange).toHaveBeenCalledOnce();
    expect(eventBaseline.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(f.backend.workbenchView).mock.invocationCallOrder[0]);
    await opening.dispose(); expect(stop).toHaveBeenCalledOnce();
});

it('returns a warm conversation once and keeps the cold bootstrap result stable', async () => {
    const f = fixture(), view = await new ConversationWorkbench(f.services).initialize(f.backend, request);
    const initial = view.native!;
    const resource = '/folder:P/@harness/codex/next';
    try {
        const next = await view.openConversation(resource, undefined, 'compact');
        expect(next).toMatchObject({resourceId: resource, deferredMetadata: true});
        expect(f.conversation.read).toHaveBeenLastCalledWith({includeUsage: false, historyWindow: 'compact'});
        expect(view.native).toBe(initial);
        expect(view.activeNativeResourceId).toBe(resource);
        await next.conversation.close();
        expect(view.activeNativeResourceId).toBe(initial.resourceId);
        expect(f.conversation.models).not.toHaveBeenCalled();
        expect(f.conversation.refreshMetrics).not.toHaveBeenCalled();
    } finally { await view.dispose(); }
});

it('suspends the session and prepares the board directory in one navigation operation',async()=>{
    const f=fixture(),catalog=vi.fn(async()=>[{id:'one'}]);
    Object.assign(f.services,{kanban:{catalog}});
    const view=await new ConversationWorkbench(f.services).initialize(f.backend,request);
    const page=await view.hideAndRead('kanban');
    expect(page.kanbanCatalog?.value).toEqual([{id:'one'}]);
    expect(catalog).toHaveBeenCalledOnce();
    expect(f.connections.update).toHaveBeenLastCalledWith([],expect.any(Number));
    await view.dispose();
    await expect(view.hideAndRead('kanban')).rejects.toMatchObject({code:'EINVAL'});
});

it('only prepares the automatically opened desktop decision page and reuses the directory',async()=>{
    const f=fixture(),boards=[{id:'one',scope:{kind:'system'}}];
    const catalog=vi.fn(async()=>boards),decisionSnapshot=vi.fn(async()=>({observedAt:1}));
    Object.assign(f.services,{kanban:{catalog,decisionSnapshot}});
    const view=await new ConversationWorkbench(f.services).initialize(f.backend,request);
    const page=await view.hideAndRead('kanban','zh-CN');
    expect(page.landingDecision).toMatchObject({boardId:'one',value:{observedAt:1}});
    expect(catalog).toHaveBeenCalledOnce();
    expect(decisionSnapshot).toHaveBeenCalledWith('one',expect.objectContaining({sections:['page','projects'],locale:'zh-CN'}));
    await view.setVisible(true);
    await view.hideAndRead('kanban');
    boards.push({id:'two',scope:{kind:'system'}});
    await view.setVisible(true);
    await view.hideAndRead('kanban','en');
    expect(decisionSnapshot).toHaveBeenCalledOnce();
    await view.dispose();
});

it('includes Codex input catalogs with standard tab history without starting a turn', async () => {
    const f = fixture(), view = await new ConversationWorkbench(f.services).initialize(f.backend, request);
    try {
        const opened = await view.openConversation('/folder:P/@harness/codex/next');
        expect(opened).toMatchObject({models: {models: []}, commands: [], deferredMetadata: false});
        expect(f.conversation.models).toHaveBeenCalledOnce();
        expect(f.conversation.commands).toHaveBeenCalledOnce();
        expect(f.conversation.send).not.toHaveBeenCalled();
    } finally {await view.dispose();}
});

it('sends one status baseline then ordered changes and resets after an observation gap', async () => {
    const f = fixture(), rows = Array.from({length: 1000}, (_, i) => ({
        profileId: 'native', sessionId: String(i), title: 'old', observation: {observedAt: 1},
    }));
    let notify!: () => void;
    Object.assign(f.projects.remoteMounts, {sessionStatus: {records: () => rows,
        subscribe: (_: string, changed: () => void) => {notify = changed; return () => {};}}});
    const view = await new ConversationWorkbench(f.services).initialize(f.backend, {...request, incrementalStatuses: true});
    const receive = vi.fn(); await view.subscribe(receive);
    const sample = async () => {notify(); await vi.advanceTimersByTimeAsync(150);};
    vi.useFakeTimers();
    try {
        await sample(); await sample();
        expect(receive).toHaveBeenCalledOnce();
        expect(receive.mock.calls[0][0].value.rows).toHaveLength(1000);
        rows.shift(); rows[0].observation.observedAt = 2; rows[1].title = 'changed';
        await sample();
        const next = receive.mock.calls[1][0].value;
        expect(next.rows).toEqual([rows[1]]);
        expect(next.delta.order.slice(0, 3)).toEqual([1, -1, 3]);
        expect(next.delta.observedAt).toEqual([[0, 2]]);
        expect(JSON.stringify(next).length).toBeLessThan(JSON.stringify(rows).length / 10);
        await view.readNavigation({resetStatuses: true}); await sample();
        expect(receive.mock.calls[2][0].value.rows).toHaveLength(999);
    } finally {vi.useRealTimers(); await view.dispose();}
});
