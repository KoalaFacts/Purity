import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

// Use the same Vite instance for standalone comparisons and budget checks.
export { build, normalizePath, version } from 'vite';

// Shared by the package budgets, production fixtures and matched Solid builds.
export const settings = {
  target: 'es2022',
  minify: true,
  gzipLevel: 9,
  brotliQuality: 11,
  perFileCompression: true,
} as const;

export function productionConfig() {
  return {
    configFile: false as const,
    mode: 'production',
    logLevel: 'error' as const,
    resolve: { conditions: ['module', 'browser', 'production'] },
    build: {
      write: false as const,
      target: settings.target,
      minify: settings.minify ? ('oxc' as const) : false,
      sourcemap: false,
      modulePreload: false,
    },
  };
}

export interface Sizes {
  rawBytes: number;
  gzipBytes: number;
  brotliBytes: number;
}

export function sizes(source: string): Sizes {
  const bytes = Buffer.from(source);
  return {
    rawBytes: bytes.length,
    gzipBytes: gzipSync(bytes, { level: settings.gzipLevel }).length,
    brotliBytes: brotliCompressSync(bytes, {
      params: { [constants.BROTLI_PARAM_QUALITY]: settings.brotliQuality },
    }).length,
  };
}
