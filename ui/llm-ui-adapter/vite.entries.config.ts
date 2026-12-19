import { defineConfig } from 'vite';
import { resolve } from 'path';

const bundledContracts = new Set([
    '@nestos/llm-tasks/contracts', '@nestos/kernel-adapters/contracts',
    '@nestos/driver-llm/contracts', '@nestos/tools/mcp-contracts',
]);

export default defineConfig({
    build: {
        lib: { entry: { 'session-editor': resolve(__dirname, 'src/session-editor.ts'), contracts: resolve(__dirname, 'src/contracts.ts'), presentation: resolve(__dirname, 'src/presentation.ts'), independent: resolve(__dirname, 'src/independent.ts'), chat: resolve(__dirname, 'src/chat.ts'), settings: resolve(__dirname, 'src/settings.ts'), conversation: resolve(__dirname, 'src/conversation.ts') },
            formats: ['es'], cssFileName: 'style', fileName: (_format, entry) => `${entry}.js` },
        outDir: 'dist', emptyOutDir: false,
        rollupOptions: { external: id => !bundledContracts.has(id) && !id.startsWith('.') && !id.startsWith('/') && !/^@nestos\/llm-ui\/.*\.css$/.test(id) },
    },
});
