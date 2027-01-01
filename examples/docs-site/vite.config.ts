import { purity } from '@purityjs/vite-plugin';
import { defineConfig } from 'vite-plus';
import { workspaceAliases } from '../../scripts/workspace-aliases.ts';

export default defineConfig({
  base: '/Purity/docs/',
  plugins: [purity()],
  resolve: { alias: workspaceAliases() },
  build: { outDir: 'dist', target: 'es2022' },
});
