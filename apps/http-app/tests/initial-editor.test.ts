import {expect, it,vi} from 'vitest';
import {initialView} from '../src/client/initial-view';
import {INITIAL_CHAT_DOCUMENTS} from '@nestos/app-shell/startup';

it.each(['/', '/folder:x1', '/folder:x1/@conversations', '/folder:x1/@favorites', '/folder:x1/@files/a.md', '/s1/tasks'])(
    'does not preload the chat editor for directory or task route %s', resource => {
        const view = initialView('#/workbench/' + encodeURIComponent(resource));
        expect(view.editor).toBeUndefined(); expect(view.request).toBeDefined();
    });
it.each(['s1?branch=main', 'draft:66fc56b1-76c5-4067-9876-52259d99795c', '/folder:x1/@new'])(
    'preloads chat for conversation route %s', resource => {
        expect(initialView('#/workbench/' + encodeURIComponent(resource)).editor).toBe('chat');
    });
it('prepares the same file bootstrap for readable and legacy project file URLs', () => {
    const file = '/folder:cx1/@files/doc/design/codemcp.md';
    const view = initialView('#/workbench/cx1/vfs/doc/design/codemcp.md');
    expect(view.editor).toBeUndefined();
    expect(view.request).toMatchObject({resourceId: file, workbench: {initialNavigation: false}});
    expect(view).toEqual(initialView('#/workbench/' + encodeURIComponent(file)));
});
it('includes draft preferences in the resource bootstrap and defers the event stream', () => {
    const path = '/folder:x1/@new', view = initialView('#/workbench/x1/draft');
    expect(view.deferEvents).toBe(true);
    expect(view.deferCatalogs).toBe(true);
    expect(initialView('#/workbench/x1/session/harness/codex/native').deferCatalogs).toBe(true);
    expect(view.request?.resourceId).toBe(path);
    expect(view.request?.documents).toEqual(INITIAL_CHAT_DOCUMENTS);
    expect(view).toEqual(initialView('#/workbench/' + encodeURIComponent(path)));
});
it('loads readable email threads with the same stored identity as old links', () => {
    const thread = '/threads/' + encodeURIComponent(JSON.stringify(['/reddit', 'title: a/b?']));
    const view = initialView('#/emails/threads/reddit/title%3A%20a%2Fb%3F');
    expect(view.initialRead?.inboxThreadId).toBe(thread);
    expect(view).toEqual(initialView('#/emails/' + encodeURIComponent(thread)));
});
it('defers native catalogs and the hidden sidebar on a compact deep link', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({matches: true})));
    try {
        const view = initialView('#/workbench/' + encodeURIComponent('/folder:x1/@harness/codex/s1'));
        expect(view.editor).toBe('native');
        expect(view.request?.initialPage).toMatchObject({sidebar: false, composer: false, historyWindow: 'compact'});
    } finally {vi.unstubAllGlobals();}
});
it('retains flow preloading and skips chat on the workspace landing page', () => {
    expect(initialView('#/flows').editor).toBe('flows');
    expect(initialView('#/workbench').editor).toBeUndefined();
    expect(initialView('#/workbench').request?.workbench.initialNavigation).toBe(false);
    expect(initialView('#/workbench')).toEqual(initialView('#/workbench/%2F'));
});
it.each(['notes','private','entertainment'])('selects only the %s file space when opening a document', slug => {
    const detail = initialView('#/' + slug + '/document.md');
    expect(detail.workspace).toEqual({fileWorkspace: slug, observeFiles: true,
        ...(slug !== 'entertainment' && {filePath: '/document.md', fileText: true})});
    expect(detail.initialRead?.documents).toContain(slug + '-workspace.ui');
    expect(detail.deferCatalogs).toBe(true);
    expect(initialView('#/' + slug).workspace).toEqual(slug === 'notes' ? {notesRoot: true, observeFiles: true} : {workspaceRoot: slug, observeFiles: true});
});
it('prepares metadata only for canonical file paths', () => {
    expect(initialView('#/notes/folder/note%20a.md').workspace.filePath).toBe('/folder/note a.md');
    for (const path of ['notes/../private', 'notes/%2F', 'entertainment/games%2Fxiangqi'])
        expect(initialView('#/' + path).workspace).not.toHaveProperty('filePath');
});
it('prepares settings presentation only for routes that stay in settings', () => {
    expect(initialView('#/toolbox/skills/demo').workspace).toEqual({workspaceRoot: 'toolbox', observeToolbox: true});
    const documents = (route: string) => initialView(route).initialRead?.documents;
    expect(documents('#/settings/personal-models')).toEqual([
        'theme', 'locale', 'reading-background', 'settings-workspace.ui',
    ]);
    expect(documents('#/settings/providers')).not.toContain('settings-workspace.ui');
    expect(documents('#/flows')).not.toContain('settings-workspace.workbench');
});
it('declares only route-required startup reads and includes decision query conditions',()=>{
 const decision=initialView('#/kanban/board/development/@decision');
 expect(decision).toEqual(initialView('#/kanban/'+encodeURIComponent('/board/development/@decision')));
 expect(decision.initialRead).toEqual(expect.objectContaining({documents:['theme','locale','reading-background'],eventBaseline:true,decision:{boardId:'development',query:expect.objectContaining({sort:'priority',sections:['page','catalog','projects'],attentionOnly:false,archived:false})}}));
 expect(initialView('#/flows').initialRead?.decision).toBeUndefined();expect(initialView('#/workbench').initialRead).toBeUndefined();
});
it('prepares an authorized task snapshot only for a task detail route',()=>{
 const read=initialView('#/kanban/'+encodeURIComponent('/board/development/task-1')).initialRead;
 expect(read?.task).toEqual({boardId:'development',itemId:'task-1',includeSidebar:false});
 expect(read?.documents).toEqual(['theme','locale','reading-background']);
 expect(initialView('#/kanban/'+encodeURIComponent('/board/development/@worktrees')).initialRead?.task).toBeUndefined();
});
it('omits sidebar catalog data when opening a task from a compact viewport',()=>{
 vi.stubGlobal('matchMedia',vi.fn(()=>({matches:true})));
 try{expect(initialView('#/kanban/'+encodeURIComponent('/board/development/task-1')).initialRead?.task).toEqual({boardId:'development',itemId:'task-1',includeSidebar:false});}
 finally{vi.unstubAllGlobals();}
});

it('keeps the project-qualified session, room and native addresses on their own startup paths', () => {
    const roomId = '390d4633-f53b-42c0-b7ac-3e671ff190fe';
    const local = initialView('#/workbench/x1/session/' + roomId + '?branch=main');
    expect(local.editor).toBe('chat');
    expect(local.request).toMatchObject({branch: 'main', workbench: {initialSessionId: roomId}});
    const room = initialView('#/workbench/x1/swarm/' + roomId);
    expect(room.editor).toBeUndefined();
    expect(room.request?.workbench.initialSessionId).toBeUndefined();
    const native = initialView('#/workbench/x1/session/harness/codex/archive/s1');
    expect(native.editor).toBe('native');
    expect(native.request).toMatchObject({
        resourceId: '@workbench-harness/x1/codex/archived-sessions/s1', initialPage: {composer: false},
    });
    expect(native).toEqual(initialView('#/workbench/x1/harness/codex/archived-sessions/s1'));
    const dream = initialView('#/workbench/x1/dream');
    expect(dream.editor).toBeUndefined();
    expect(dream.request).toMatchObject({workbench: {initialNavigation: false}});
    expect(dream).toEqual(initialView('#/workbench/%40dream%2Fx1'));
});

it.each([false, true])('opens a management conversation before reading the sidebar (mobile=%s)', mobile => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({matches: mobile})));
    try {
        const view = initialView('#/superadmin/management-session');
        expect(view.initialRead).toBeUndefined();
        expect(view.editor).toBe('chat');
        expect(view.request).toMatchObject({workbench: {initialSessionId: 'management-session', initialNavigation: false}});
        expect(view.request?.managementSession).toBeUndefined();
        expect(view).toEqual(initialView('#/workbench/root/sessions/management-session'));
    } finally { vi.unstubAllGlobals(); }
});

it.each(['#/workbench/x1/session/harness/codex/s1', '#/workbench/' + encodeURIComponent('/folder:x1/@harness/codex/s1')])(
    'requests the visible desktop Codex controls within bootstrap for %s', hash => {
        expect(initialView(hash).request?.initialPage).toMatchObject({sidebar: false, composer: true});
        expect(initialView(hash.replace('codex', 'agy')).request?.initialPage?.composer).toBe(false);
    });

it('shares one refresh plan across detail routes and retains full startup', () => {
    const native = '#/workbench/x1/session/harness/codex/s1';
    const full = initialView(native, 'full');
    expect(full.request?.modules).toEqual({assistant: 'full', templates: 'full', flows: 'full'});
    expect(full.request?.initialPage?.sidebar).toBe(true);
    for (const hash of [native, '#/kanban/board/development/task-1', '#/notes/file.md', '#/emails/thread', '#/settings/providers']) {
        const page = initialView(hash);
        expect(page.sidebar).toBe('after-paint');
        expect((page.request ?? page.initialRead)?.modules?.assistant).toBe('required');
    }
    expect(initialView('#/emails/thread').initialRead?.inbox).toBeUndefined();
    expect(initialView('#/emails').initialRead?.inbox).toBe(true);
    expect(initialView('#/kanban').sidebar).toBe('initial');
});

it('uses the shared mobile breakpoint for list-only and content-only reads', () => {
    expect(initialView('#/workbench').request?.tagLanding).toBe('list');
    expect(initialView('#/kanban').initialRead?.kanbanCatalog).toBe(true);
    expect(initialView('#/emails').initialRead?.inboxPreview).toBeUndefined();
    vi.stubGlobal('matchMedia', (rule: string) => ({matches: rule === '(max-width: 768px)'}));
    try {
        expect(initialView('#/workbench').request?.tagLanding).toBe('list');
        expect(initialView('#/workbench/x1/session/harness/codex/s1').sidebar).toBe('on-demand');
        expect(initialView('#/emails').initialRead?.inboxPreview).toBeUndefined();
        expect(initialView('#/emails/thread').initialRead?.inbox).toBeUndefined();
        expect(initialView('#/kanban').initialRead?.kanbanCatalog).toBe(true);
    } finally {vi.unstubAllGlobals();}
});
