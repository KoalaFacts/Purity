// SV2-008, SV2-015. Run node benchmark/tools/dynamic-rows.ts after building
// packages. Use --save <app.js> before changing packages, then --before
// <app.js> for interleaved trials. --measure times only the current build.
// --clear compares full and windowed tables separately on the current build.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { purity } from '@purityjs/vite-plugin';
import { build } from 'vite';
import { chromium } from './playwright-engines.ts';

const app = resolve(import.meta.dirname, '../apps/purity');
const html = await readFile(resolve(app, 'index.html'), 'utf8');
const { values } = parseArgs({
  options: {
    before: { type: 'string' },
    save: { type: 'string' },
    measure: { type: 'boolean' },
    layout: { type: 'boolean', default: false },
    clear: { type: 'boolean', default: false },
  },
});
if (values.clear && (values.before || values.save))
  throw Error('Use --clear separately from --before and --save');
const result = await build({
  configFile: false,
  envDir: false,
  publicDir: false,
  mode: 'production',
  logLevel: 'warn',
  plugins: [purity()],
  build: {
    write: false,
    rolldownOptions: {
      input: values.clear
        ? resolve(import.meta.dirname, 'fixtures/clear-rows.ts')
        : resolve(app, 'app.ts'),
    },
  },
});
assert(!Array.isArray(result) && 'output' in result);
const [chunk] = result.output;
assert(result.output.length === 1 && chunk.type === 'chunk');
const variants = [{ name: 'current', code: chunk.code }];
if (values.before)
  variants.unshift({ name: 'before', code: await readFile(values.before, 'utf8') });

// Time through the reactive microtask flush, optionally forcing layout after
// each action. Neither mode includes paint. Keep assertions outside timers.
async function trial({ size, layout }: { size: number; layout: boolean }) {
  const body = document.querySelector<HTMLTableSectionElement>('#tbody')!;
  const initialNodes = body.childNodes.length;
  const button = (id: string) => document.getElementById(id)!;
  const click = async (target: HTMLElement) => {
    if (layout) void body.offsetHeight;
    const start = performance.now();
    target.click();
    await Promise.resolve();
    if (layout) void body.offsetHeight;
    return performance.now() - start;
  };
  const createMs = await click(button(size === 1000 ? 'run' : 'runlots'));
  const rows = Array.from(body.rows);
  const links = rows.map((row) => row.querySelector<HTMLAnchorElement>('a.lbl')!);
  const labels = links.map((link) => link.textContent);
  if (rows.length !== size || labels[0] !== 'expensive blue car' || labels.some((text) => !text))
    throw new Error('Unexpected initial data');

  const updateMs = await click(button('update'));
  for (let i = 0; i < size; i++) {
    const expected = labels[i] + (i % 10 === 0 ? ' !!!' : '');
    if (
      body.rows[i] !== rows[i] ||
      rows[i].cells[0].textContent !== String(i + 1) ||
      rows[i].cells[1].firstElementChild !== links[i] ||
      links[i].textContent !== expected
    )
      throw new Error(`Incorrect update or replaced node at index ${i}`);
  }
  function checkSelection(row?: HTMLTableRowElement) {
    const active = body.querySelectorAll('tr.danger');
    if (active.length !== (row ? 1 : 0) || active[0] !== row)
      throw new Error('Incorrect active row');
  }
  await click(links[0]);
  checkSelection(rows[0]);
  const start = performance.now();
  // Average enough changes for sub-microsecond resolution on a 100 µs clock.
  const switches = 1001;
  for (let i = 0; i < switches; i++) {
    links[1 - (i % 2)].click();
    await Promise.resolve();
    if (layout) void body.offsetHeight;
  }
  const switchUs = ((performance.now() - start) * 1000) / switches;
  const selected = rows[1];
  checkSelection(selected);
  await click(links[1]);
  checkSelection(selected);

  const swapMs = await click(button('swaprows'));
  [rows[1], rows[998]] = [rows[998], rows[1]];
  if (rows.some((row, i) => row !== body.rows[i])) throw new Error('Swap lost row identity');
  checkSelection(selected);
  const removeMs = await click(selected.querySelector<HTMLElement>('span.remove')!);
  rows.splice(998, 1);
  if (
    selected.isConnected ||
    body.rows.length !== size - 1 ||
    rows.some((row, i) => row !== body.rows[i])
  )
    throw new Error('Remove lost row identity');
  checkSelection();
  const detachedClass = selected.className;
  await click(links[0]);
  checkSelection(rows[0]);
  const clearMs = await click(button('clear'));
  if (body.childNodes.length !== initialNodes || rows.some((row) => row.isConnected))
    throw new Error('Rows survived clear');
  if (selected.className !== detachedClass) throw new Error('Selection updated a detached row');
  return {
    labels: JSON.stringify(labels),
    timing: { createMs, updateMs, switchUs, swapMs, removeMs, clearMs },
  };
}

type Timing = Awaited<ReturnType<typeof trial>>['timing'];

function medians<T extends Record<string, number>>(runs: T[]) {
  const result: Record<string, number> = {};
  for (const key of Object.keys(runs[0])) {
    const times = runs.map((run) => run[key]).sort((a, b) => a - b);
    result[key] = Number(times[runs.length >> 1].toFixed(2));
  }
  return result;
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors: Error[] = [];
  page.on('pageerror', (error) => errors.push(error));
  const origin = 'https://purity.test/';
  let code = chunk.code;
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url === origin)
      return route.fulfill({
        contentType: 'text/html',
        headers: { 'Content-Security-Policy': "script-src 'self'" },
        body: values.clear ? '<!doctype html><script type="module" src="/app.ts"></script>' : html,
      });
    if (url === origin + 'app.ts')
      return route.fulfill({ contentType: 'text/javascript', body: code });
    if (url === origin + 'css/currentStyle.css')
      return route.fulfill({ contentType: 'text/css', body: '' });
    return route.abort();
  });
  const samples = values.measure || values.before || values.layout || values.clear ? 9 : 0;
  if (values.clear) {
    type Probe = typeof import('./fixtures/clear-rows.ts').clearRows;
    const results = [false, true].map((windowed) => ({
      windowed,
      runs: [] as Awaited<ReturnType<Probe>>[],
    }));
    for (let i = 0; i <= samples; i++) {
      for (const { runs, windowed } of i % 2 ? results.toReversed() : results) {
        await page.goto(origin);
        const run = await page.evaluate(
          (mode) => (window as unknown as { clearRows: Probe }).clearRows(mode),
          windowed,
        );
        assert.deepEqual(errors, []);
        if (i) runs.push(run);
      }
    }
    for (const { windowed, runs } of results) {
      console.log({
        chromium: browser.version(),
        samples,
        windowed,
        layout: true,
        paint: false,
        ...medians(runs),
      });
    }
  } else {
    console.log({ chromium: browser.version(), samples, layout: values.layout, paint: false });
    for (const size of [1000, 10000]) {
      let expectedLabels: string | undefined;
      const runs = variants.map((variant) => ({ ...variant, timings: [] as Timing[] }));
      // Fresh documents reset row IDs, random seed and the template factory.
      // Skip the first pair, then alternate the order to limit drift.
      for (let i = 0; i <= samples; i++) {
        for (const run of i % 2 ? runs.toReversed() : runs) {
          code = run.code;
          await page.goto(origin);
          const { labels, timing } = await page.evaluate(trial, { size, layout: values.layout });
          assert.deepEqual(errors, []);
          expectedLabels ??= labels;
          assert(labels === expectedLabels, 'Generated labels differ between trials');
          if (i) run.timings.push(timing);
        }
      }
      if (!samples) {
        console.log(`Verified ${size} rows`);
        continue;
      }
      for (const { name, code, timings } of runs) {
        console.log({ name, size, gzip: gzipSync(code, { level: 9 }).length, ...medians(timings) });
      }
    }
  }
  await page.close();
  if (values.save) await writeFile(values.save, chunk.code, { flag: 'wx' });
} finally {
  await browser.close();
}
