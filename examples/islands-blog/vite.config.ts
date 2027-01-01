// Islands blog demo — ADR 0038. The shell renders entirely on the server;
// only the two islands ship client JS, and only when their trigger fires.
// `'load'` on the counter (hydrates immediately) and `'visible'` on the
// like button (hydrates when scrolled into view).
//
// The resolve aliases let the example consume the workspace packages
// from source so a single `npm install` at the repo root is enough.
import { purity } from '@purityjs/vite-plugin';
import { defineConfig } from 'vite-plus';
import { workspaceAliases } from '../../scripts/workspace-aliases.ts';

export default defineConfig({
  plugins: [purity({ hydratable: true })],
  resolve: { alias: workspaceAliases() },
  build: {
    minify: false,
  },
});
