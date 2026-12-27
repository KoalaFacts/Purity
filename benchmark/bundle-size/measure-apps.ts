import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { purity } from '@purityjs/vite-plugin';
import { build } from 'vite';

// SV2-015. Build each entry independently so no shared chunk can hide its cost.
const suite = 'benchmark/apps/purity/';
const inputs = [
  'examples/dashboard/src/main.ts',
  ...readdirSync(suite)
    .filter((file) => file.endsWith('.ts') && file !== 'sizes.ts')
    .map((file) => suite + file),
];
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const measurements = [];
for (const input of inputs) {
  const result = await build({
    configFile: false,
    mode: 'production',
    logLevel: 'error',
    plugins: [purity()],
    build: {
      write: false,
      sourcemap: false,
      target: 'es2022',
      rollupOptions: { input: resolve(input) },
    },
  });
  assert(!Array.isArray(result) && 'output' in result, input);
  const chunks = result.output.filter((part) => part.type === 'chunk');
  assert.equal(chunks.length, 1, `Expected one JavaScript chunk for ${input}`);
  const bytes = Buffer.from(chunks[0].code);
  measurements.push({
    input,
    chunks: chunks.length,
    hash: sha256(bytes),
    gzip: gzipSync(bytes, { level: 9 }).length,
    brotli: brotliCompressSync(bytes).length,
    raw: bytes.length,
    sourceHash: sha256(readFileSync(input)),
  });
}
process.stdout.write(JSON.stringify(measurements, null, 2) + '\n');
