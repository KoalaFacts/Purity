import { resolve } from 'node:path';
import { purity } from '@purityjs/vite-plugin';
import { defineConfig } from 'vite-plus';

// Deployed at https://koalafacts.github.io/Purity/dashboard/
// In dev (DEMO_BASE=/) the base resets so vite preview works locally.
const base = process.env.DEMO_BASE ?? '/Purity/dashboard/';

export default defineConfig({
  base,
  plugins: [
    purity({
      windowedEach: true,
      incrementalFilter:
        process.env.DEMO_INDEXED_SEARCH === 'adaptive'
          ? 'adaptive'
          : process.env.DEMO_INDEXED_SEARCH === '1'
            ? 'indexed'
            : true,
    }),
  ],
  resolve: {
    alias: [
      {
        find: /^@purityjs\/core\/virtual$/,
        replacement: resolve(import.meta.dirname, '../../packages/core/src/virtual.ts'),
      },
      {
        find: /^@purityjs\/core\/jit$/,
        replacement: resolve(import.meta.dirname, '../../packages/core/src/compiler/jit.ts'),
      },
      {
        find: /^@purityjs\/core\/runtime$/,
        replacement: resolve(import.meta.dirname, '../../packages/core/src/compiler/runtime.ts'),
      },
      {
        find: /^@purityjs\/compiler$/,
        replacement: resolve(import.meta.dirname, '../../packages/compiler/src/index.ts'),
      },
      {
        find: /^@purityjs\/core\/ssr-bridge$/,
        replacement: resolve(import.meta.dirname, '../../packages/core/src/ssr-bridge.ts'),
      },
      {
        find: /^@purityjs\/platform\/signals$/,
        replacement: resolve(
          import.meta.dirname,
          '../../packages/platform/src/browser-signals/index.ts',
        ),
      },
      {
        find: /^@purityjs\/router$/,
        replacement: resolve(import.meta.dirname, '../../packages/router/src/index.ts'),
      },
      {
        find: /^@purityjs\/platform\/actions$/,
        replacement: resolve(import.meta.dirname, '../../packages/platform/src/actions.ts'),
      },
      {
        find: /^@purityjs\/platform\/islands$/,
        replacement: resolve(import.meta.dirname, '../../packages/platform/src/islands.ts'),
      },
      {
        find: /^@purityjs\/core\/list-runtime$/,
        replacement: resolve(
          import.meta.dirname,
          '../../packages/core/src/control/list-runtime.ts',
        ),
      },
      {
        find: /^@purityjs\/platform\/query$/,
        replacement: resolve(import.meta.dirname, '../../packages/platform/src/query-entry.ts'),
      },
      {
        find: /^@purityjs\/core\/csr-runtime$/,
        replacement: resolve(import.meta.dirname, '../../packages/core/src/runtime/csr-runtime.ts'),
      },
      {
        find: /^@purityjs\/ssr\/runtime$/,
        replacement: resolve(import.meta.dirname, '../../packages/ssr/src/runtime.ts'),
      },
      {
        find: /^@purityjs\/ssr$/,
        replacement: resolve(import.meta.dirname, '../../packages/ssr/src/index.ts'),
      },
      {
        find: /^@purityjs\/core$/,
        replacement: resolve(import.meta.dirname, '../../packages/core/src/index.ts'),
      },
    ],
  },
  build: {
    outDir: 'dist',
    rolldownOptions: {
      input: ['index.html', 'orders.html'].map((file) => resolve(import.meta.dirname, file)),
    },
    target: 'es2022',
    sourcemap: false,
  },
});
