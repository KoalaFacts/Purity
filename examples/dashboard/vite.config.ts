import { resolve } from 'node:path';
import { purity } from '@purityjs/vite-plugin';
import { defineConfig } from 'vite-plus';
import { workspaceAliases } from '../../scripts/workspace-aliases.ts';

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
  resolve: { alias: workspaceAliases() },
  build: {
    outDir: 'dist',
    rolldownOptions: {
      input: ['index.html', 'orders.html'].map((file) => resolve(import.meta.dirname, file)),
    },
    target: 'es2022',
    sourcemap: false,
  },
});
