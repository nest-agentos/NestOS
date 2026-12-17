import { moduleSeparationPlugin } from '../../scripts/check-module-separation.mjs';
import {preloadShell} from '../../scripts/preload-shell.mjs';
import {firstPaintStyles} from '../../scripts/first-paint.mjs';
import { httpBuildGraph } from '../../scripts/httpd-build-graph.mjs';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { defineConfig } from 'vite';
import { workspaceAliases, workspaceExcludes } from '../../scripts/workspace-sources.mjs';

export default defineConfig({
    base: './',
    plugins: [moduleSeparationPlugin('frontend'), {
        name: 'nestos-web-shell',
        transformIndexHtml: { order: 'pre', handler() {
            const source = createRequire(import.meta.url).resolve('nestos-web/index.html');
            const navigationCss = readFileSync(new URL('./src/startup-navigation.css', import.meta.url), 'utf8');
            const presentation = readFileSync(new URL('./src/startup-presentation.js', import.meta.url), 'utf8');
            return readFileSync(source, 'utf8')
                .replace('</head>', `<script>${presentation}</script><style>${navigationCss}</style></head>`)
                .replace('<body data-app-starting>', '<body data-app-starting data-http-shell>')
                .replace('<head>', '<head>\n<link rel="icon" href="data:,">')
                .replace('src/styles/index.css', './src/style.css')
                .replace(/\s*<link rel="(?:manifest|apple-touch-icon)"[^>]+>/g, '');
        } },
    }, firstPaintStyles(), preloadShell({
        defaultSlug: 'start',
        fallback: ['/client/hosted-application.ts'],
        nativeConversation: ['/llm-ui-adapter/src/conversation.ts', '/app-shell/src/projects/index.ts'],
        sessionDetail: ['/llm-ui-adapter/src/session-editor.ts', '/app-shell/src/projects/index.ts'],
        workbenchRoot: ['/app-shell/src/projects/index.ts'],
        routes: {
            start: ['/client/direct-page.ts', '/navigation/http-start-page.ts', '/web-app/src/config/modules.ts'],
            emails: ['/client/direct-page.ts', '/mail/http-page.ts'],
            kanban: ['/client/hosted-application.ts', '/app-shell/src/kanban/index.ts'],
        },
    }), httpBuildGraph()],
    resolve: {
        alias: workspaceAliases(__dirname),
        dedupe: ['@codemirror/state', '@codemirror/view'],
    },
    // Isolated releases retain previous hashed assets after compilation.
    // Keep cyclic CommonJS imports deterministic when cached transforms finish out of order.
    build: { target: 'esnext', emptyOutDir: false, commonjsOptions: {strictRequires: true} },
    optimizeDeps: { exclude: workspaceExcludes() },
});
