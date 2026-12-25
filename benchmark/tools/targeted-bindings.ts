// SV2-012, SV2-015. Run with built packages via node benchmark/tools/targeted-bindings.ts.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { island } from '@purityjs/platform/islands';
import { html, renderToString } from '@purityjs/ssr';
import { purity } from '@purityjs/vite-plugin';
import { build } from 'vite';
import { chromium } from './playwright-engines.ts';
import type {} from './fixtures/targeted-bindings.ts';
import type {} from './fixtures/visible-bindings.ts';

declare global {
  interface Window {
    countInstances: () => number;
  }
}

async function bundle(entry: string, plugin: ReturnType<typeof purity>) {
  const result = await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    mode: 'production',
    logLevel: 'warn',
    plugins: [plugin],
    build: {
      write: false,
      rolldownOptions: { input: resolve(import.meta.dirname, 'fixtures', entry) },
    },
  });
  assert(!Array.isArray(result) && 'output' in result);
  const chunks = result.output.filter((item) => item.type === 'chunk');
  assert.equal(chunks.length, result.output.length);
  return chunks;
}

const browser = await chromium.launch();
const errors: Error[] = [];
async function instrumentedPage(navigate = false) {
  const page = await browser.newPage();
  page.on('pageerror', (error) => errors.push(error));
  // Count native instances independently of the measured production bundle.
  function observeInstances() {
    let count = 0;
    window.countInstances = () => count;
    WebAssembly.Instance = class extends WebAssembly.Instance {
      constructor(module: WebAssembly.Module, imports?: WebAssembly.Imports) {
        super(module, imports);
        count++;
      }
    };
  }
  if (navigate) await page.addInitScript(observeInstances);
  else await page.evaluate(observeInstances);
  return page;
}

async function visibleIsland(chunks: Awaited<ReturnType<typeof bundle>>, allowWasm: boolean) {
  const shell = chunks.find((chunk) => chunk.isEntry);
  const lazy = chunks.find((chunk) => chunk.isDynamicEntry);
  assert(shell && lazy && shell !== lazy, 'Expected a separate dynamic view chunk');
  const view = island(() => html`<div><b>${() => 6}</b><b>${() => 9}</b></div>`, {
    hydrate: 'visible',
  });
  const page = await instrumentedPage(true);
  const origin = 'https://purity.test/';
  const body = `<div style="height:200vh"></div>${await renderToString(view)}
    <script type="module" src="/${shell.fileName}"></script>`;
  const scripts = new Map(chunks.map((chunk) => [origin + chunk.fileName, chunk.code]));
  let requests = 0;
  page.on('request', (request) => {
    if (request.url() === origin + lazy.fileName) requests++;
  });
  // Serve only the in-memory SSR document and the exact production chunks.
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url === origin)
      return route.fulfill({
        contentType: 'text/html',
        headers: allowWasm ? {} : { 'Content-Security-Policy': "script-src 'self'" },
        body,
      });
    const code = scripts.get(url);
    if (code === undefined) return route.abort();
    return route.fulfill({ contentType: 'text/javascript', body: code });
  });
  await page.goto(origin, { timeout: 5000 });
  const target = page.locator('purity-island > div');
  // Wait for a real browser intersection delivery to avoid sampling too soon.
  const inViewport = () =>
    target.evaluate(
      (element) =>
        new Promise<boolean>((resolve) => {
          const observer = new IntersectionObserver(([entry]) => {
            observer.disconnect();
            resolve(entry.isIntersecting);
          });
          observer.observe(element);
        }),
      undefined,
      { timeout: 3000 },
    );
  const snapshot = async () => ({
    ...(await page.evaluate(() => ({
      ...window.visibleBindings.snapshot(),
      instances: window.countInstances(),
    }))),
    requests,
  });
  assert.equal(await inViewport(), false);
  const before = await snapshot();
  assert.deepEqual(before, {
    requests: 0,
    loads: 0,
    mounts: 0,
    reads: [0, 0],
    values: ['6', '9'],
    retained: true,
    instances: 0,
  });
  await target.scrollIntoViewIfNeeded({ timeout: 3000 });
  await page.waitForFunction(() => window.visibleBindings.snapshot().mounts > 0, undefined, {
    timeout: 3000,
  });
  const active = await snapshot();
  assert.deepEqual(active, {
    ...before,
    requests: 1,
    loads: 1,
    mounts: 1,
    reads: [1, 1],
    instances: allowWasm ? 2 : 0,
  });
  await page.evaluate(() => window.visibleBindings.update());
  const changed = await snapshot();
  assert.deepEqual(changed, { ...active, reads: [2, 1], values: ['8', '9'] });
  await page.evaluate(() => window.scrollTo(0, 0));
  assert.equal(await inViewport(), false);
  await target.scrollIntoViewIfNeeded({ timeout: 3000 });
  assert.equal(await inViewport(), true);
  assert.deepEqual(await snapshot(), changed);
  console.log({
    execution: allowWasm ? 'visible island (wasm)' : 'visible island (CSP fallback)',
    before,
    active,
    changed,
  });
  await page.close();
}

try {
  console.log('Chromium', browser.version());
  let baseline = 0;
  for (const execution of ['default', 'js', 'wasm'] as const) {
    const chunks = await bundle(
      'targeted-bindings.ts',
      execution === 'default' ? purity() : purity({ execution }),
    );
    assert.equal(chunks.length, 1);
    const { code } = chunks[0];
    const gzip = gzipSync(code, { level: 9 }).length;
    if (execution === 'default') baseline = gzip;
    const page = await instrumentedPage();
    await page.addScriptTag({ type: 'module', content: code });
    const run = await page.evaluate(() => window.probeBindings(window.countInstances));
    await page.close();
    const instances = execution === 'wasm' ? 2 : 0;
    console.log({ execution, gzip, delta: gzip - baseline, ...run });
    assert.deepEqual(run, {
      before: { values: [], reads: [0, 0], instances: 0 },
      mounted: { values: ['6', '9'], reads: [1, 1], instances },
      changeA: { values: ['8', '9'], reads: [1, execution === 'default' ? 1 : 0], instances },
      changeB: { values: ['8', '10'], reads: [execution === 'default' ? 1 : 0, 1], instances },
      released: { values: [], reads: [0, 0], instances },
    });
  }
  const chunks = await bundle(
    'visible-bindings.ts',
    purity({ execution: 'wasm', hydratable: true }),
  );
  await visibleIsland(chunks, true);
  await visibleIsland(chunks, false);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
