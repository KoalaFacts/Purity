import { defineConfig } from 'vite-plus';
import { workspaceAliases } from '../scripts/workspace-aliases.ts';

export default defineConfig({
  resolve: { alias: workspaceAliases() },
  test: { environment: 'jsdom', include: ['tools/*.test.ts'] },
});
