import {STARTUP_ZH, STARTUP_EN} from '../../shared/common/src/i18n/startup-strings';
import { moduleSeparationPlugin } from '../../scripts/check-module-separation.mjs';
import {deferredUI} from '../../scripts/deferred-ui.mjs';
import {preloadShell} from '../../scripts/preload-shell.mjs';
import {firstPaintStyles} from '../../scripts/first-paint.mjs';
import { httpBuildGraph } from '../../scripts/httpd-build-graph.mjs';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { defineConfig, normalizePath } from 'vite';
import { workspaceAliases, workspaceExcludes } from '../../scripts/workspace-sources.mjs';

const resolveEntry = createRequire(import.meta.url).resolve;
const entry = (specifier: string) => normalizePath(resolveEntry(specifier));

export default defineConfig({
    base: './',
    plugins: [moduleSeparationPlugin('frontend'), {
        name: 'nestos-web-shell',
        transformIndexHtml: { order: 'pre', handler() {
            const source = entry('nestos-web/index.html');
            const navigationCss = readFileSync(new URL('./src/startup-navigation.css', import.meta.url), 'utf8');
            const presentation = readFileSync(new URL('./src/startup-presentation.js', import.meta.url), 'utf8');
            return readFileSync(source, 'utf8')
                .replace('</head>', `<script>${presentation}</script><style>${navigationCss}</style></head>`)
                .replace('<body data-app-starting>', `<body data-app-starting data-http-shell>
                    <div class="http-startup-wait" role="status">
                        <span lang="zh-CN">${STARTUP_ZH['httpApp.slow']}</span>
                        <span lang="en">${STARTUP_EN['httpApp.slow']}</span>
                    </div>`)
                .replace('<head>', '<head>\n<link rel="icon" href="data:,">')
                .replace('src/styles/index.css', './src/style.css')
                .replace(/\s*<link rel="(?:manifest|apple-touch-icon)"[^>]+>/g, '');
        } },
    }, firstPaintStyles(), preloadShell({
        defaultSlug: 'start',
        fallback: ['/client/browser-appbus.ts', '/client/hosted-application.ts'],
        nativeConversation: [entry('@nestos/llm-ui-adapter/conversation'), entry('@nestos/app-shell/projects'),
            '/client/live-connection.ts', entry('@nestos/app-shell/document-selection')],
        projectDraft: [entry('@nestos/llm-ui-adapter/session-editor'), '/shell/drafts/ChatDraftEditor.ts', entry('@nestos/app-shell/projects'),
            '/client/live-connection.ts', entry('@nestos/app-shell/document-selection')],
        workbenchRoot: [entry('@nestos/app-shell/projects')],
        routes: {
            start: ['/client/browser-appbus.ts', '/client/direct-page.ts', entry('@nestos/app-shell/http-start'), entry('nestos-web/workspaces')],
            emails: ['/client/browser-appbus.ts', '/client/direct-page.ts', entry('@nestos/app-shell/http-mail')],
            kanban: ['/client/browser-appbus.ts', '/client/hosted-application.ts', entry('@nestos/app-shell/kanban')],
        },
    }), httpBuildGraph()],
    resolve: {
        alias: workspaceAliases(__dirname),
        dedupe: ['@codemirror/state', '@codemirror/view'],
    },
    // Isolated releases retain previous hashed assets after compilation.
    // Keep cyclic CommonJS imports deterministic when cached transforms finish out of order.
    build: { target: 'esnext', emptyOutDir: false,
        // Coalesce small shared modules while retaining lazy entry points.
        rollupOptions: {treeshake: {moduleSideEffects: id =>
            !id.includes('/node_modules/yaml/') && deferredUI(id) !== 'settings-base'}, output: {
            experimentalMinChunkSize: 2 * 1024,
            onlyExplicitManualChunks: true,
            manualChunks(id, {getModuleInfo}) {
                const feature = deferredUI(id, getModuleInfo(id)?.exports);
                if (feature === 'settings-base' || feature === 'project-settings' || feature === 'manifest-codec') return feature;
                if (id.includes('/node_modules/yaml/')) return 'yaml';
                if (id.endsWith('/common/src/i18n/zh-CN.ts')) return 'locale-zh';
            },
        }},
        commonjsOptions: {strictRequires: true} },
    optimizeDeps: { exclude: workspaceExcludes() },
});
