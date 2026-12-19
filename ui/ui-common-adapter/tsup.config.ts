import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/editor.ts', 'src/presentation.ts'],
  splitting: true,
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  external: ['@nestos/common', '@nestos/vfs-core', '@nestos/ui-common'],
});
