import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {expect, it} from 'vitest';

const source = file => fileURLToPath(new URL('../src/' + file + '.ts', import.meta.url));
const routes = ['startup', 'session-editor', 'conversation', 'independent', 'settings', 'components/DagWorkbench',
    'shell/RemoteConversationEditor', 'shell/IndependentSessionEditor', 'shell/drafts/ChatDraftEditor', 'context-menu/ai-dialogs'];

async function stylesByEntry() {
    const {output} = await build({configFile: false, logLevel: 'error', build: {
        write: false, target: 'esnext', minify: false, cssCodeSplit: true,
        rollupOptions: {input: routes.map(source), external: id => !id.startsWith('.') && !id.startsWith('/') && !id.endsWith('.css')},
    }});
    const files = new Map(output.map(file => [file.fileName, file]));
    return route => {
        const css = new Set(), seen = new Set();
        function visit(chunk) {
            if (chunk?.type !== 'chunk' || seen.has(chunk)) return;
            seen.add(chunk);
            for (const name of chunk.viteMetadata.importedCss) css.add(files.get(name).source);
            for (const name of chunk.imports) visit(files.get(name));
        }
        visit(output.find(chunk => chunk.facadeModuleId === source(route)));
        return [...css].join('\n');
    };
}

it('loads styles in the same static graph as the matching editor', async () => {
    const styles = await stylesByEntry();
    expect(styles('startup')).toContain('.flow-run-icon');
    expect(styles('startup')).not.toMatch(/\.llm-chat|\.dag-workbench|\.ai-cm-overlay/);
    for (const route of ['session-editor', 'conversation', 'independent']) {
        const css = styles(route);
        expect(css).toContain('.llm-chat__menu-actions');
        expect(css).toContain('.llm-output-view');
        expect(css).not.toMatch(/\.dag-canvas__surface|\.dag-toolbar\s*\{|\.llm-nav-panel|\.llm-enable-toggle|\.ai-cm-overlay/);
        expect(css).not.toMatch(/\.ui-modal-overlay|\.ui-nav-button\.ui-nav-button|\.llm-image-dialog/);
    }
    expect(styles('conversation')).toContain('.llm-ui-transcript-note');
    expect(styles('session-editor')).not.toContain('.llm-ui-transcript-note');
    expect(styles('settings')).toContain('.llm-enable-toggle');
    expect(styles('components/DagWorkbench')).toContain('.dag-canvas__surface');
    expect(styles('context-menu/ai-dialogs')).toContain('.ai-cm-overlay');
    expect(styles('shell/RemoteConversationEditor')).toContain('.llm-nav-panel');
    for (const view of ['shell/IndependentSessionEditor', 'shell/drafts/ChatDraftEditor']) {
        expect(styles(view)).not.toMatch(/\.dag-canvas__surface|\.llm-nav-panel|\.dag-toolbar\s*\{/);
    }
});
