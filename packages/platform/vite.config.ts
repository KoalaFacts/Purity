import { resolve } from 'node:path';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    clearMocks: false,
    alias: [
      {
        find: /^@purityjs\/core\/transaction$/,
        replacement: resolve(import.meta.dirname, '../core/src/transaction.ts'),
      },
      {
        find: /^@purityjs\/core\/store$/,
        replacement: resolve(import.meta.dirname, '../core/src/store.ts'),
      },
      {
        find: /^@purityjs\/core\/ssr-bridge$/,
        replacement: resolve(import.meta.dirname, '../core/src/ssr-bridge.ts'),
      },
      {
        find: /^@purityjs\/core\/jit$/,
        replacement: resolve(import.meta.dirname, '../core/src/compiler/jit.ts'),
      },
      {
        find: /^@purityjs\/core\/runtime$/,
        replacement: resolve(import.meta.dirname, '../core/src/compiler/runtime.ts'),
      },
      {
        find: /^@purityjs\/core\/hydration-bridge$/,
        replacement: resolve(import.meta.dirname, '../core/src/hydrate.ts'),
      },
      {
        find: /^@purityjs\/core$/,
        replacement: resolve(import.meta.dirname, '../core/src/index.ts'),
      },
      {
        find: /^@purityjs\/ssr\/runtime$/,
        replacement: resolve(import.meta.dirname, '../ssr/src/runtime.ts'),
      },
      {
        find: /^@purityjs\/signals$/,
        replacement: resolve(import.meta.dirname, '../signals/src/index.ts'),
      },
    ],
  },
  build: {
    lib: {
      entry: {
        actions: 'src/actions.ts',
        signals: 'src/browser-signals/index.ts',
        query: 'src/query-entry.ts',
        islands: 'src/islands.ts',
        streaming: 'src/streaming.ts',
      },
      formats: ['es', 'cjs'],
      fileName: (format, entryName) => `${entryName}.${format === 'es' ? 'js' : 'cjs'}`,
    },
    rolldownOptions: {
      external: [/^@purityjs\//],
      output: { exports: 'named', sourcemapExcludeSources: true },
    },
    sourcemap: true,
  },
});
