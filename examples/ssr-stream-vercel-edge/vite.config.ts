// Vite config for the Vercel Edge example. Vite SSR-builds
// `src/edge.ts` to `dist/edge.js`. The tracked API wrapper preserves the
// static Edge runtime declaration. The plugin's `buildStart` hook (ADR 0033) emits
// `src/.purity/routes.ts` as a side effect of the build.

import { purity } from '@purityjs/vite-plugin';
import { defineConfig } from 'vite-plus';
import { workspaceAliases } from '../../scripts/workspace-aliases.ts';

export default defineConfig({
  plugins: [
    purity({ hydratable: true, routes: { dir: 'src/pages', emitTo: 'src/.purity/routes.ts' } }),
  ],
  resolve: { alias: workspaceAliases() },
  build: {
    // Keep generated chunks outside Vercel's scanned API route directory.
    outDir: 'dist',
    target: 'esnext',
    minify: false,
    ssr: 'src/edge.ts',
    rollupOptions: {
      output: {
        entryFileNames: 'edge.js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        format: 'es',
      },
    },
  },
  ssr: {
    target: 'webworker',
  },
});
