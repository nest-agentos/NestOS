import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {startupChunk} from '../startup-chunks.mjs';
import {preloadShell} from '../preload-shell.mjs';

const handler = preloadShell({
    defaultSlug: 'start',
    fallback: ['/client/shell.ts'],
    nativeConversation: ['/client/conversation.ts'],
    projectDraft: ['/client/draft.ts'],
    workbenchRoot: ['/client/workbench.ts'],
    routes: {start: ['/client/direct.ts', '/client/start.ts'], emails: ['/client/direct.ts', '/client/mail.ts']},
}).transformIndexHtml.handler;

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

function preloaded(hash, context = {bundle}) {
    const script = handler('', context)?.[0];
    assert.equal(script?.tag, 'script');
    const links = [];
    const document = {
        createElement: () => ({}), createDocumentFragment: () => ({append: link => links.push(link)}), head: {append() {}},
    };
    runInNewContext(script.children, {location: {hash}, document});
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

test('startup helpers coalesce without bundling the optional features into those groups', () => {
    const chunkFor = (path, exports = []) => startupChunk(path, {getModuleInfo: () => ({exports})});
    assert.equal(chunkFor('/shared/common/src/utils/digest.ts'), 'core-base');
    assert.equal(chunkFor('/ui/app-shell/src/navigation/page-history.ts'), 'shell-navigation');
    assert.equal(chunkFor('/ui/app-shell/src/navigation/assistant-dialog.ts'), undefined);
    assert.equal(chunkFor('/node_modules/@nestos/ui-common/dist/chunk-Fixture.js', ['SettingsBaseEditor']), 'settings-base');
    assert.equal(chunkFor('/node_modules/js-yaml/dist/js-yaml.mjs'), 'js-yaml');
    assert.equal(chunkFor('/node_modules/yaml/browser/index.js'), 'yaml');
    assert.equal(chunkFor('/libraries/image-parser/src/processing.ts'), undefined);
});
