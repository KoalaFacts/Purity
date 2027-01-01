// SV2-008, SV2-015. Run node benchmark/tools/window-scroll.ts --before <commit>
// after package builds. Match the window, row lifecycle and generated slide.
// Report timings separately from the instrumented windowed-rows.ts checks.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { purity } from '@purityjs/vite-plugin';
import { build, normalizePath } from 'vite';
import { chromium } from './playwright-engines.ts';
import type {} from './fixtures/inferred-rows.ts';

const {
  values: { before },
} = parseArgs({ options: { before: { type: 'string' } } });
const input = normalizePath(resolve(import.meta.dirname, 'fixtures/inferred-rows.ts'));
const runtime = [
  'packages/core/src/virtual.ts',
  'packages/core/src/control.ts',
  'packages/core/src/control/keys.ts',
];

function historical(revision: string, path: string) {
  assert.match(revision, /^[\da-f]{7,40}$/i);
  return execFileSync('git', ['show', revision + ':' + path], {
    cwd: import.meta.dirname,
    encoding: 'utf8',
  });
}

async function bundle(fixed: boolean, revision?: string) {
  const loaded = new Set<string>();
  let compiled = false;
  const source = revision && historical(revision, runtime[0]);
  const accessor = source && !source.includes('direct?:');
  const watched =
    revision &&
    (accessor ||
      !historical(revision, 'packages/vite-plugin/src/index.ts').includes('displayReads('));
  const result = await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    mode: 'production',
    logLevel: 'warn',
    // Resolve all runtime entries to source for one consistent ownership graph.
    resolve: { conditions: ['module', 'browser', 'development'] },
    define: { __SSR__: 'false' },
    plugins: [
      {
        name: 'matched-window-input',
        enforce: 'pre',
        transform(code, id) {
          const file = normalizePath(id);
          const path = runtime.find((part) => file.endsWith('/' + part));
          if (path) {
            loaded.add(path);
            if (revision) return path === runtime[0] ? source : historical(revision, path);
          }
          if (file !== input) return;
          // Type-only casts preserve the old accessor or direct-record
          // watch. Vite erases them before the bundle reaches Chromium.
          if (accessor) return code.replaceAll('item().id', '(item as typeof item)().id');
          if (watched) return code.replaceAll('item().id', 'item().id as number');
          if (fixed)
            return code.replace(
              'data-purity-window',
              'data-purity-window data-purity-row-height="32"',
            );
        },
      },
      purity({ windowedEach: true }),
      {
        name: 'verify-window-mode',
        enforce: 'post',
        transform(code, id) {
          if (normalizePath(id) !== input) return;
          compiled = code.includes(fixed ? 'fixedEach' : watched ? 'stableEach' : 'elementEach');
          if (!fixed) {
            const arg = accessor
              ? /,\s*__purity_slide__\)/
              : watched
                ? /,\s*__purity_slide__,\s*1\)/
                : /,\s*__purity_elements__\)/;
            assert.match(code, arg);
            if (accessor) assert.equal(code.match(/String\(item\(\)\.id\)/g)?.length, 2);
            else {
              assert.equal(code.match(/\bitem\.id\b/g)?.length, 2);
              if (watched) assert.equal(code.match(/String\(item\.id\)/g)?.length, 2);
              assert.equal(code.includes('__purity_watch__'), !!watched);
            }
            if (!revision) return;
            const elements = source?.includes('function elementEach(') && !watched;
            // Earlier runtimes received the generated helper through stableEach.
            if (!elements && !watched) {
              const mode = source?.includes('type DirectRow =') ? 3 : 1;
              code = code
                .replace('elementEach as', 'stableEach as')
                .replace(arg, `,__purity_elements__,${mode})`);
            }
            if (!source?.includes('WindowSlide')) return code.replace(arg, ')');
            // Read only the emitted function literal. Keep the current compiler
            // for the rest of the fixture and never import the historical plugin.
            const file = historical(revision, 'packages/vite-plugin/src/window-slide.ts');
            const generator = elements ? 'function elementWindow(' : 'function windowSlide(';
            const template = /return `(function \$\{name\}\([^`]+)`;/.exec(
              file.split(generator)[1] ?? '',
            );
            assert(template, 'Unsupported historical slide template');
            const name = watched ? '__purity_slide__' : '__purity_elements__';
            const helper = this.parse(code, { lang: 'ts' }).body.find(
              (n) => n.type === 'FunctionDeclaration' && n.id?.name === name,
            );
            assert(helper, 'Missing compiled slide helper');
            return (
              code.slice(0, helper.start) +
              template[1].replace('${name}', name) +
              code.slice(helper.end)
            );
          }
        },
      },
    ],
    build: { write: false, rolldownOptions: { input } },
  });
  assert(
    loaded.size === runtime.length && compiled,
    'Expected source runtime and matching compiled renderer',
  );
  assert(!Array.isArray(result) && 'output' in result);
  const [chunk] = result.output;
  assert(result.output.length === 1 && chunk.type === 'chunk');
  return chunk.code;
}

async function prepare() {
  const root = document.createElement('main');
  document.body.append(root);
  window.inferredRows(root);
  const port = root.querySelector<HTMLElement>('[data-purity-window]')!;
  const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));
  await frame();
  port.scrollTop = 5000 * 32;
  for (let i = 0; i < 3; i++) await frame();

  // Capture the first child-list delivery after each native scroll. The two
  // clocks end at DOM availability, before paint. Avoid forcing layout.
  let dispatched = 0;
  port.addEventListener(
    'scroll',
    () => {
      dispatched = performance.now();
    },
    { passive: true },
  );
  return async (steps: number) => {
    const latency = [];
    const update = [];
    for (let i = 1; i <= steps; i++) {
      const index = 5000 + Math.min(i, steps - i);
      await frame();
      const changed = new Promise<number>((done) => {
        const observer = new MutationObserver(() => {
          done(performance.now());
          observer.disconnect();
        });
        observer.observe(port, { childList: true });
      });
      const start = performance.now();
      port.scrollTop = index * 32;
      const end = await Promise.race([
        changed,
        frame()
          .then(frame)
          .then(() => 0),
      ]);
      if (!end || dispatched < start) throw Error('Missing native scroll or row update');
      latency.push(end - start);
      update.push(end - dispatched);
      const rows = port.querySelectorAll<HTMLElement>('[data-row]');
      if (
        rows.length !== 26 ||
        Array.from(rows).some((row, j) => Number(row.dataset.row) !== index - 8 + j)
      )
        throw Error('Incorrect buffered rows at ' + index);
    }
    await frame();
    return { latency, update };
  };
}

const variants = [
  ...(before ? [{ name: before, code: await bundle(false, before) }] : []),
  { name: 'inferred', code: await bundle(false) },
  { name: 'fixed', code: await bundle(true) },
].map((variant) => ({
  ...variant,
  latency: [] as number[],
  update: [] as number[],
  task: [] as number[],
}));
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  const errors: Error[] = [];
  page.on('pageerror', (e) => errors.push(e));
  let code = '';
  await page.route('https://purity.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><script type="module" src="/app.js"></script>',
    }),
  );
  await page.route('https://purity.test/app.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: code }),
  );
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  // TaskDuration includes browser and harness work. Collect one mean per
  // round, keeping the CDP round trips outside the individual scrolls.
  const task = async () =>
    (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration')!
      .value;
  const steps = 24;
  const rounds = 6;
  for (let i = 0; i < rounds; i++) {
    for (const variant of variants) {
      code = variant.code;
      await page.goto('https://purity.test/');
      const run = await page.evaluateHandle(prepare);
      await run.evaluate((move) => move(10));
      const start = await task();
      const result = await run.evaluate((move, count) => move(count), steps);
      variant.task.push((((await task()) - start) * 1000) / steps);
      variant.latency.push(...result.latency);
      variant.update.push(...result.update);
      await run.dispose();
      assert.deepEqual(errors, []);
    }
    variants.push(variants.shift()!);
  }
  function summary(ms: number[]) {
    ms.sort((a, b) => a - b);
    const pct = (p: number) => +ms[Math.ceil(ms.length * p) - 1].toFixed(3);
    return { p50: pct(0.5), p95: pct(0.95) };
  }
  console.log({ chromium: browser.version(), rounds, steps });
  for (const v of variants)
    console.log({
      mode: v.name,
      scrollToDomMs: summary(v.latency),
      eventToDomMs: summary(v.update),
      taskMsPerStep: summary(v.task),
    });
} finally {
  await browser.close();
}
