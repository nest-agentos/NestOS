import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {startupPlan, startupOutputs} from '../startup-chunks.mjs';
import {preloadShell} from '../preload-shell.mjs';

const routes = {
    defaultSlug: 'start',
    fallback: ['/client/shell.ts'],
    nativeConversation: ['/client/conversation.ts'],
    projectDraft: ['/client/draft.ts'],
    workbenchRoot: ['/client/workbench.ts'],
    routes: {start: ['/client/direct.ts', '/client/start.ts'], emails: ['/client/direct.ts', '/client/mail.ts']},
};
const handler = preloadShell(routes).transformIndexHtml.handler;

function chunk(fileName, facadeModuleId, imports = [], dynamicImports = []) {
    return {type: 'chunk', fileName, facadeModuleId, imports, dynamicImports};
}

const shared = chunk('shared.js', null, ['direct.js']);
const direct = {
    ...chunk('direct.js', '/client/direct.ts', ['appbus.js', 'shared.js'], ['start.js', 'mail.js']),
    viteMetadata: {importedCss: new Set(['direct.css'])},
};
const bundle = {
    'entry.js': {...chunk('entry.js', '/entry.ts', ['appbus.js']), isEntry: true},
    'appbus.js': chunk('appbus.js', null),
    'shell.js': {...chunk('shell.js', null, ['appbus.js', 'rpc.js'], ['editor.js']),
        modules: {'/client/shell.ts': {}}, viteMetadata: {importedCss: new Set(['shell.css'])}},
    'rpc.js': chunk('rpc.js', null),
    'draft.js': chunk('draft.js', '/client/draft.ts', ['rpc.js']),
    'editor.js': chunk('editor.js', '/client/conversation.ts', ['rpc.js']),
    'session-editor.js': chunk('session-editor.js', '/client/session-editor.ts', ['rpc.js']),
    'workbench.js': chunk('workbench.js', '/client/workbench.ts', ['rpc.js']),
    'shared.js': shared,
    'direct.js': direct,
    'start.js': chunk('start.js', '/client/start.ts', ['shared.js']),
    'mail.js': chunk('mail.js', '/client/mail.ts', ['shared.js']),
};

function preloaded(hash, context = {bundle}, mobileDetail = false) {
    const script = handler('', context)?.[0];
    assert.equal(script?.tag, 'script');
    const links = [];
    const document = {
        documentElement: {hasAttribute: () => mobileDetail},
        createElement: () => ({}), createDocumentFragment: () => ({append: link => links.push(link)}), head: {append() {}},
    };
    runInNewContext(script.children, {location: {hash}, document, matchMedia: () => ({matches: mobileDetail})});
    return links.map(({href, rel, as}) => [href, rel, as]);
}

test('selects the default page and avoids entry duplicates, dynamic modules and import cycles', () => {
    const home = [['./direct.js', 'modulepreload', undefined],
        ['./shared.js', 'modulepreload', undefined], ['./start.js', 'modulepreload', undefined]];
    assert.deepEqual(preloaded(''), home);
    assert.deepEqual(preloaded('#/start'), home);
    assert.equal(handler('', {}), undefined);
});

test('selects mail on deep links and preserves the workspace shell for other routes', () => {
    assert.deepEqual(preloaded('#/emails/first'), [['./direct.js', 'modulepreload', undefined],
        ['./shared.js', 'modulepreload', undefined], ['./mail.js', 'modulepreload', undefined]]);
    const fullShell = [['./shell.js', 'modulepreload', undefined], ['./shell.css', 'preload', 'style'], ['./rpc.js', 'modulepreload', undefined]];
    assert.deepEqual(preloaded('#/workbench/item'), fullShell);
    assert.deepEqual(preloaded('#/constructor'), fullShell);
});

test('preloads the conversation module only for existing native conversation links', () => {
    const conversation = path => preloaded('#/workbench/' + encodeURIComponent(path)).filter(([href]) => href === './editor.js');
    assert.equal(conversation('/folder:x1/@harness/codex/native').length, 1);
    assert.equal(conversation('/folder:x1/@harness/codex/@archived/native').length, 1);
    assert.equal(conversation('/folder:x1/@harness/codex').length, 0);
    assert.equal(conversation('/folder:x1/@harness/codex/@new').length, 0);
    assert.ok(preloaded('#/workbench/x1/session/harness/codex/native').some(([href]) => href === './editor.js'));
    assert.ok(preloaded('#/workbench/x1/harness/codex/archived-sessions/native').some(([href]) => href === './editor.js'));
    assert.ok(!preloaded('#/workbench/x1/vfs/%40harness/codex/notes.md').some(([href]) => href === './editor.js'));
    assert.equal(preloaded('#/workbench/%zz').some(([href]) => href === './editor.js'), false);
});

test('preloads the project workbench for an explicit root route without loading conversation code', () => {
    for (const hash of ['#/workbench', '#/workbench/%2F', '#/chat/%2F', '#/home/%2F']) {
        const links = preloaded(hash).map(([href]) => href);
        assert.ok(links.includes('./workbench.js'));
        assert.equal(links.filter(href => href === './rpc.js').length, 1);
        assert.ok(!links.includes('./editor.js'));
    }
    assert.ok(!preloaded('#/workbench/item').some(([href]) => href === './workbench.js'));
});

test('leaves first-wave bandwidth for entry script and bootstrap on standard session links', () => {
    const script = handler('', {bundle})[0].children;
    assert.ok(!script.includes('session-editor.js'));
    const links = preloaded('#/workbench/root/session/abc-123?branch=main').map(([href]) => href);
    assert.deepEqual(links, []);
    for (const path of ['root/vfs/session/abc','root/session/harness/codex/id','root/session/','root/session/abc/files'])
        assert.ok(!preloaded('#/workbench/'+path).some(([href]) => href === './session-editor.js'));
});

test('only preloads the project draft on its own route', () => {
    const draft = hash => preloaded(hash).some(([href]) => href === './draft.js');
    assert.ok(draft('#/workbench/x1/draft'));
    assert.ok(!draft('#/workbench/x1/vfs/draft'));
    assert.ok(!draft('#/workbench/x1/session/harness/codex/native'));
});

test('a merged optional implementation in shared startup assets is a build error', () => {
    for (const id of ['/node_modules/yaml/browser/index.js', '/node_modules/js-yaml/dist/js-yaml.mjs',
        '/ui/app-shell/src/core/Workbench.ts', '/ui/app-shell/src/projects/tag-editor-dialog.ts',
        '/node_modules/@nestos/image-parser/dist/processing.js', '/libraries/image-parser/src/source.ts',
        '/node_modules/@nestos/ocr/dist/index.js', '/libraries/llm-ui/src/ocr-session.ts',
        '/node_modules/@nestos/llm-ui/dist/voice-Hej230Zm.js', '/libraries/mdxeditor/src/services/front-matter.ts',
        '/node_modules/@nestos/mdxeditor/dist/front-matter-1a2b3c4d.js', '/libraries/vfs-core/src/utils/serialization.ts',
        '/node_modules/@nestos/vfs-core/dist/serialization.js', '/libraries/llm-ui/src/settings/host.ts',
        '/ui/app-shell/src/projects/project-diagnostic-settings.ts', '/libraries/ui-common/src/settings-form-recovery.ts',
        '/ui/ui-common-adapter/src/components/BaseSettingsEditor.ts', '/node_modules/@nestos/llm-ui/dist/settings.js', '/ui/app-shell/src/navigation/assistant-dialog.ts']) {
        const modules = {[id]: {renderedLength: 27}};
        const merged = {...bundle, 'rpc.js': {...bundle['rpc.js'], modules}};
        assert.throws(() => handler('', {bundle: merged}), /Startup imports deferred/);
        const deferred = {...bundle, 'optional.js': {...chunk('optional.js', id), modules},
            'rpc.js': {...bundle['rpc.js'], dynamicImports: ['optional.js']}};
        assert.doesNotThrow(() => handler('', {bundle: deferred}));
    }
});

test('coalesces only the linked dependencies for the selected routes, preserving late feature boundaries', () => {
    const linked = {...bundle, 'optional.js': chunk('optional.js', '/features/optional.ts')};
    for (const [name, part] of Object.entries(linked)) {
        linked[name] = {...part, modules: {...part.modules, [name]: {renderedLength: 20}}};
    }
    linked['draft.js'].imports = ['rpc.js', 'chat.js', 'workbench.js'];
    linked['editor.js'].imports = ['rpc.js', 'chat.js', 'workbench.js'];
    linked['draft.js'].dynamicImports = ['optional.js'];
    linked['chat.js'] = {...chunk('chat.js', '/chat.ts'), modules: {'/chat.ts': {renderedLength: 0}}};
    const plan = startupPlan(linked, routes);
    assert.equal(plan.get('entry.js'), 'startup');
    assert.equal(plan.get('appbus.js'), 'startup');
    assert.equal(plan.get('shell.js'), 'shell');
    assert.equal(plan.get('workbench.js'), 'workbench');
    assert.equal(plan.get('/chat.ts'), 'chat');
    assert.equal(plan.get('draft.js'), 'draft');
    assert.equal(plan.get('editor.js'), 'conversation');
    assert.equal(plan.has('optional.js'), false);
    assert.equal(plan.has('mail.js'), false);
});

test('discards the planning output but retains independently emitted worker files and assets', () => {
    const [probe, final] = startupOutputs(routes);
    const asset = {type: 'asset'};
    const first = {...bundle, 'worker.js': asset, 'font.woff2': asset, 'index.html': asset, 'shell.css': asset};
    probe.plugins[0].generateBundle.handler({}, first);
    assert.deepEqual(Object.keys(first), ['worker.js', 'font.woff2']);
    assert.equal(final.manualChunks('/client/shell.ts'), 'shell');
    const info = {getModuleInfo: () => ({importers: ['/ui/llm-ui-adapter/src/styles/chat.ts']})};
    assert.equal(final.manualChunks('/ui/app-shell/src/styles/workspace.css', info), 'startup');
    assert.equal(final.manualChunks('/libraries/llm-ui/dist/chat.css', info), 'chat-content');
});

test('only the minimal startup dictionary may block the initial data request', () => {
    const modules = {'/shared/common/src/i18n/zh-CN.ts': {renderedLength: 10}};
    const merged = name => ({bundle: {...bundle, [name]: {...bundle[name], modules}}});
    assert.throws(() => handler('', merged('appbus.js')), /Bootstrap waits for full locale/);
    assert.doesNotThrow(() => handler('', merged('rpc.js')));
});

test('preloads the separate sidebar style only on routes showing a list', () => {
    const css = 'assets/workspace-sidebar-Q3KY1bnw.css';
    const context = {bundle: {...bundle, [css]: {type: 'asset'}}};
    const sidebar = (path, mobileDetail = false) => preloaded(path, context, mobileDetail)
        .some(([href, rel, as]) => href === './' + css && rel === 'preload' && as === 'style');
    assert.ok(sidebar('#/workbench'));
    assert.ok(sidebar('#/workbench/x1/draft'));
    assert.ok(!sidebar('#/workbench/x1/draft', true));
    assert.ok(!sidebar('#/workbench/x1/session/harness/codex/key', true));
    assert.ok(!sidebar('#/emails/inbox/thread', true));
    assert.ok(!sidebar('#/start'));
});
