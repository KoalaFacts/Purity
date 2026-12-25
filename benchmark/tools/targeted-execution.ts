// Built-package regressions for docs/plans/targeted-execution.md.
// Pass --measure-selection for timing and heap samples, --group-bindings
// for the same fixtures with dependency-grouped JS factories.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { each, when } from '@purityjs/core';
import { asyncRoute, type LoaderContext } from '@purityjs/router';
import { html, renderToString, renderToStreamResponse } from '@purityjs/ssr';
import { purity } from '@purityjs/vite-plugin';
import { build } from 'vite';
import { chromium } from './playwright-engines.ts';
import { measureSelection } from './measure-selection.ts';
import type { Placement } from './fixtures/targeted-execution.ts';

function route(calls: string[], view: Placement = 'root') {
  return {
    pattern: '/items/:id',
    filePath: 'items/[id].ts',
    layouts: [],
    hasLoader: true as const,
    importFn: async () => ({
      loader: ({ params }: LoaderContext) => {
        calls.push(params.id);
        return params.id;
      },
      default: (_: unknown, id: string) => {
        const button = () => html`<button @click=${() => {}}>${id}</button>`;
        if (view === 'when') return when(() => true, button);
        if (view === 'each') return each([id], button);
        if (view === 'row when') return each([id], () => when(() => true, button));
        if (view === 'row each') return each([id], () => each([id], button));
        return button();
      },
    }),
  };
}

const request = () => new Request('https://example.test/items/42');
for (const stream of [false, true]) {
  for (const scoped of [false, true]) {
    const calls: string[] = [];
    const entry = route(calls);
    const view = (id: string) =>
      asyncRoute(entry, { id }, scoped ? { keyPrefix: `slot:${id}:` } : undefined);
    const app = () => html`<main>${view('42')}${view('84')}</main>`;
    const options = { request: request() };
    const output = stream
      ? await new Response((await renderToStreamResponse(app, options)).body).text()
      : await renderToString(app, options);
    const ids = Array.from(
      output.matchAll(/<button><!--\[-->(\d+)<!--\]--><\/button>/g),
      ([, id]) => id,
    );
    console.log({ stream, scoped, calls, ids });
    assert.deepEqual(ids, ['42', '84']);
    assert.deepEqual(calls.toSorted(), ['42', '84']);
  }
}

const grouped = process.argv.includes('--group-bindings');
const buildResult = await build({
  configFile: false,
  logLevel: 'warn',
  mode: 'production',
  plugins: [purity({ strictAot: true, hydratable: true, execution: grouped ? 'js' : undefined })],
  build: {
    write: false,
    rollupOptions: { input: resolve(import.meta.dirname, 'fixtures/targeted-execution.ts') },
  },
});
const output = Array.isArray(buildResult) ? buildResult[0] : buildResult;
assert('output' in output);
const chunks = output.output.filter((c) => c.type === 'chunk');
assert.equal(chunks.length, 1);
const browser = await chromium.launch();
try {
  console.log('Chromium', browser.version());
  const errors: Error[] = [];
  const page = await browser.newPage();
  page.on('pageerror', (err) => errors.push(err));
  await page.addScriptTag({ type: 'module', content: chunks[0].code });
  for (const size of [10, 1000, 10000]) {
    for (const mode of ['shared', 'store', 'owned'] as const) {
      const run = await page.evaluate(({ size, mode }) => window.probe.selection(size, mode), {
        size,
        mode,
      });
      const reads = (step: typeof run.change) => step.classes + step.ids + step.labels;
      console.log({
        grouped,
        size,
        mode,
        firstReads: reads(run.initial),
        changeReads: reads(run.change),
        writes: run.change.writes,
        ...(mode === 'owned'
          ? { liveKeys: [run.mountedKeys, run.clearedKeys, run.restoredKeys, run.afterUnmount] }
          : {}),
      });
      assert(run.stable);
      assert(run.reordered);
      assert(run.restored);
      assert.equal(run.remaining, 0);
      assert.equal(run.mountedKeys, mode === 'owned' ? size : 0);
      assert.equal(run.clearedKeys, 0);
      assert.equal(run.restoredKeys, mode === 'owned' ? 2 : 0);
      assert.equal(run.afterUnmount, 0);
      for (const [step, active, writes] of [
        [run.initial, ['1'], 1],
        [run.change, ['2'], 2],
        [run.repeat, ['2'], 0],
        [run.cleared, [], 0],
      ] as const) {
        assert.deepEqual(step.active, active);
        assert.equal(step.writes, writes);
        assert.equal(step.keys, 0);
        if (grouped) {
          assert.equal(step.ids, 0);
          assert.equal(step.labels, 0);
          assert.equal(step.classes, mode === 'shared' && writes ? size : writes);
        } else if (mode !== 'shared' || writes === 0) assert(reads(step) <= 3 * writes);
      }
    }
  }
  assert.deepEqual(await page.evaluate(() => window.rowsProbe.selectionLifecycle()), {
    readers: [['1'], ['1'], []],
    remaining: ['2'],
    focused: true,
    focusedAfterSwap: true,
    sizes: Array(20).fill(100),
    reused: ['2'],
    deselected: [],
    released: 0,
  });
  if (process.argv.includes('--measure-selection')) await measureSelection(page);
  await page.close();

  for (const stream of [false, true]) {
    for (const placement of ['root', 'wrapped', 'when', 'each', 'row when', 'row each'] as const) {
      const calls: string[] = [];
      const entry = route(calls, placement);
      const app = () => {
        const view = asyncRoute(entry, { id: '42' });
        return placement === 'wrapped' ? html`<div>${view}</div>` : view;
      };
      const options = { request: request() };
      const body = stream
        ? await new Response((await renderToStreamResponse(app, options)).body).text()
        : await renderToString(app, options);
      assert.deepEqual(calls, ['42']);
      const tab = await browser.newPage();
      tab.on('pageerror', (err) => errors.push(err));
      await tab.setContent(`<div id="app">${body}</div>`);
      assert.equal(await tab.locator('button').textContent({ timeout: 3000 }), '42');
      await tab.addScriptTag({ type: 'module', content: chunks[0].code });
      await tab.evaluate((w) => {
        window.readRoute = window.probe.adopt(w);
      }, placement);
      await tab.waitForFunction(() => window.readRoute().views, null, {
        timeout: 3000,
      });
      await tab.locator('button').click({ timeout: 3000 });
      const result = await tab.evaluate(() => window.readRoute());
      assert.equal(await tab.locator('button').textContent({ timeout: 3000 }), '42');
      console.log({ stream, placement, serverLoads: calls.length, ...result });
      assert.deepEqual(result, { loads: 1, views: 1, clicks: 1, original: true });
      await tab.close();
    }
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
