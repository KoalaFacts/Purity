// Vite config for the cf-workers example. We use Vite both to emit the
// route manifest (via the plugin's `buildStart` hook — ADR 0033) AND to
// bundle the Worker itself in SSR mode (`vite build --ssr`). The SSR
// build pass is what AOT-compiles every `html\`\`` call in the page tree
// + worker entry into string-builder factories that can run on a
// Cloudflare Worker (no `document` required).
//
// Wrangler then deploys `dist/worker.js` — the Vite output. The worker
// source `src/worker.ts` lives in source control; the bundled artefact
// is gitignored.

import { purity } from '@purityjs/vite-plugin';
import { defineConfig } from 'vite-plus';
import { workspaceAliases } from '../../scripts/workspace-aliases.ts';

export default defineConfig({
  plugins: [
    purity({ hydratable: true, routes: { dir: 'src/pages', emitTo: 'src/.purity/routes.ts' } }),
  ],
  resolve: { alias: workspaceAliases() },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'esnext',
    minify: false,
    // `ssr: 'src/worker.ts'` turns on Vite's SSR codegen path — that's
    // what flips the plugin into `generateSSR` mode, so `html\`\`` calls
    // in the page tree compile into string-builder factories that run
    // on a Cloudflare Worker (no `document` required). Vite emits one
    // entry + per-route chunks; wrangler's ES-Modules Worker format
    // supports the multi-file shape natively.
    ssr: 'src/worker.ts',
    rollupOptions: {
      output: {
        entryFileNames: 'worker.js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        format: 'es',
      },
    },
  },
  ssr: {
    target: 'webworker',
  },
});
