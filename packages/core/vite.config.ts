import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    // Vitest v4 compatibility: preserve mock call history.
    // Remove after tests no longer rely on calls from setup or earlier tests.
    // https://viteplus.dev/guide/vitest-v5#remove-unneeded-compatibility-settings
    // https://vitest.dev/guide/migration/#clearmocks-is-enabled-by-default
    clearMocks: false,
  },
  build: {
    lib: {
      entry: {
        'jit/index': 'src/compiler/jit.ts',
        'jit-client/index': 'src/compiler/client.ts',
        'runtime/index': 'src/compiler/runtime.ts',
        'list-runtime/index': 'src/control/list-runtime.ts',
        'forms/index': 'src/forms.ts',
        'forms/lifecycle/index': 'src/forms/lifecycle.ts',
        'csr-runtime/index': 'src/runtime/csr-runtime.ts',
        'boundary/index': 'src/boundary.ts',
        'loading/index': 'src/loading.ts',
        'transaction/index': 'src/transaction.ts',
        'owner/index': 'src/owner.ts',
        'from/index': 'src/from.ts',
        'streaming/index': 'src/streaming.ts',
        'ssr-bridge/index': 'src/ssr-bridge.ts',
        'csr/index': 'src/csr.ts',
        'store/index': 'src/store.ts',
        'virtual/index': 'src/virtual.ts',
        'async/index': 'src/async.ts',
        'hydration-bridge/index': 'src/hydrate.ts',
        index: 'src/index.ts',
      },
      formats: ['es', 'cjs'],
      fileName: (format, entryName) => (format === 'es' ? `${entryName}.js` : `${entryName}.cjs`),
    },
    sourcemap: true,
    rollupOptions: {
      external: [/^@purityjs\//],
      output: { sourcemapExcludeSources: true },
    },
  },
});
