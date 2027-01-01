import { defineConfig } from 'vite-plus';
import { workspaceTestAliases } from '../../scripts/workspace-aliases.ts';

export default defineConfig({
  test: {
    clearMocks: false,
    environment: 'jsdom',
    maxWorkers: 4,
    alias: workspaceTestAliases(),
  },
  build: {
    lib: {
      entry: 'src/index.ts',
      formats: ['es'],
      fileName: () => 'index.js',
    },
    rolldownOptions: {
      external: [/^@purityjs\//],
      output: { exports: 'named', sourcemapExcludeSources: true },
    },
    sourcemap: true,
  },
});
