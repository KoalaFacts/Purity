import { defineConfig } from 'vite-plus';
import { workspaceTestAliases } from '../../scripts/workspace-aliases.ts';

export default defineConfig({
  test: {
    clearMocks: false,
    alias: workspaceTestAliases(),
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
      formats: ['es'],
      fileName: (_format, entryName) => `${entryName}.js`,
    },
    rolldownOptions: {
      external: [/^@purityjs\//],
      output: { exports: 'named', sourcemapExcludeSources: true },
    },
    sourcemap: true,
  },
});
