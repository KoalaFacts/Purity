import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { purity } from '@purityjs/vite-plugin';
import { build, normalizePath } from 'vite';

import { type Artifact, assertClientOutput, privateMarker, publicMarker } from './controls.ts';

test('production AOT keeps the public template and strips the server-only module', async () => {
  const entry = normalizePath(resolve(import.meta.dirname, 'preview.js'));
  const server = normalizePath(resolve(import.meta.dirname, 'preview.server.ts'));
  let resolvedServer = false;
  let compiledEntry = '';
  const result = await build({
    configFile: false,
    envFile: false,
    publicDir: false,
    mode: 'production',
    resolve: { conditions: ['module', 'browser', 'production'] },
    logLevel: 'error',
    plugins: [
      purity(),
      {
        name: 'purity-security-fixture',
        resolveId(id, importer) {
          if (normalizePath(id) === entry) return entry;
          if (importer === entry && id === './preview.server.ts') {
            resolvedServer = true;
            return server;
          }
        },
        transform(code, id) {
          if (id === entry) compiledEntry = code;
        },
        load(id) {
          if (id === entry) {
            return `
              import './preview.server.ts';
              import { html } from '@purityjs/core/jit';
              const label = () => '${publicMarker}';
              globalThis.preview = html\`<p>\${label}</p>\`;
            `;
          }
          // Keep a side effect so ordinary tree shaking cannot remove the marker.
          if (id === server) return `globalThis.serverPreview = '${privateMarker}';`;
        },
      },
    ],
    build: { write: false, sourcemap: true, rolldownOptions: { input: entry } },
  });
  assert(resolvedServer, 'The fixture must import a server-only module');
  assert.match(compiledEntry, /@purityjs\/core\/csr-runtime/);
  assert.doesNotMatch(compiledEntry, /@purityjs\/core\/jit/);
  assert(!Array.isArray(result) && 'output' in result);
  assertClientOutput(result.output);
});

test('the output check rejects a synthetic server-only marker in chunks and assets', () => {
  const contaminated: Artifact[] = [
    { type: 'chunk', code: privateMarker },
    { type: 'asset', source: Buffer.from(privateMarker) },
  ];
  for (const artifact of contaminated) {
    assert.throws(
      () => assertClientOutput([{ type: 'chunk', code: publicMarker }, artifact]),
      /Client output contains server-only marker/,
    );
  }
});
