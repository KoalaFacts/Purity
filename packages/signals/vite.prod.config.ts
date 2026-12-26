import { defineConfig } from 'vite-plus';

export default defineConfig({
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  build: {
    emptyOutDir: false,
    outDir: 'dist/prod',
    lib: {
      entry: {
        index: 'src/index.ts',
      },
      formats: ['es'],
      fileName: (_format, entryName) => `${entryName}.js`,
    },
    sourcemap: true,
    rollupOptions: { output: { sourcemapExcludeSources: true } },
  },
});
