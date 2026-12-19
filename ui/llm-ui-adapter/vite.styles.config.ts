import {resolve} from 'node:path';
import {defineConfig} from 'vite';

// Publish the standalone stylesheet even when some editors or settings are lazy.
export default defineConfig({build: {
    emptyOutDir: false,
    rollupOptions: {
        input: {style: resolve(__dirname, 'src/styles/index.css')},
        output: {assetFileNames: '[name][extname]'},
    },
}});
