// SV2-012, SV2-015. Run node benchmark/tools/static-bindings.ts after package
// builds. --measure adds local medians without a wall-clock or heap threshold.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { purity } from '@purityjs/vite-plugin';
import type { Page } from 'playwright';
import { build } from 'vite';
import { chromium } from './playwright-engines.ts';
import type {} from './fixtures/static-bindings.ts';

const input = resolve(import.meta.dirname, 'fixtures/static-bindings.ts');
const size = 10_000;
const median = (samples: number[]) => samples.sort((a, b) => a - b)[samples.length >> 1];

declare global {
  interface Window {
    releaseMixedBindings(): void;
  }
}

async function measureWarm(page: Page) {
  const session = await page.context().newCDPSession(page);
  const heap = async () => {
    await session.send('HeapProfiler.collectGarbage');
    return (await session.send('Runtime.getHeapUsage')).usedSize;
  };
  try {
    const times = [],
      mounted = [],
      cleared = [];
    await page.evaluate((n) => window.mountCards(n).dispose(), size);
    for (let i = 0; i < 7; i++) {
      const baseline = await heap();
      const app = await page.evaluateHandle((n) => window.mountCards(n), size);
      mounted.push((await heap()) - baseline);
      times.push(
        await app.evaluate((cards) => {
          cards.dispose();
          return cards.mountMs;
        }),
      );
      await app.dispose();
      cleared.push((await heap()) - baseline);
    }
    return {
      mountMs: median(times),
      mountedHeapBytes: median(mounted),
      clearedHeapBytes: median(cleared),
    };
  } finally {
    await session.detach();
  }
}

// Keep the mixed case separate so the measured chunk has no reactive consumer.
const mixed = [
  "import { mount, state } from '@purityjs/core';",
  "import { html } from '@purityjs/core/jit';",
  'const count = state(1);',
  'const app = mount(() => html`<button title=${() => "Items"} @click=${() => count(2)}>',
  '<span>${() => "label"}</span><b>${() => count()}</b><i>${() => 3 + 4}</i></button>`, document.body);',
  'window.releaseMixedBindings = () => { app.unmount(); count(3); };',
].join('\n');

async function bundle(source?: string) {
  const result = await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    mode: 'production',
    logLevel: 'warn',
    plugins: [
      purity(),
      source !== undefined && {
        name: 'static-bindings-fixture',
        load(id) {
          if (resolve(id) === input) return source;
        },
      },
    ],
    build: { write: false, rolldownOptions: { input } },
  });
  assert(!Array.isArray(result) && 'output' in result);
  const [chunk] = result.output;
  assert(result.output.length === 1 && chunk.type === 'chunk');
  return chunk.code;
}

const cards = await bundle();
const button = await bundle(mixed);
const source = await readFile(input, 'utf8');
const transformed = purity().transform(source, input);
assert(transformed);
const helpers = ['watchEffectInternal', 'swapSlot'].filter((name) =>
  transformed.code.includes(name),
);

// A comma expression keeps each interpolation opaque to AOT. The production
// minifier drops the unused zero. Both builds use the same installed runtime.
let control: string | undefined;
if (process.argv.includes('--measure')) {
  const opaque = source.replaceAll('${', '${0, ');
  const code = purity().transform(opaque, input)?.code;
  assert(code?.includes('watchEffectInternal') && code.includes('swapSlot'));
  control = await bundle(opaque);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors: Error[] = [];
  page.on('pageerror', (error) => errors.push(error));
  const origin = 'http://localhost/';
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url === origin || (control && url === origin + 'control'))
      return route.fulfill({
        contentType: 'text/html',
        headers: { 'Content-Security-Policy': "script-src 'self'" },
        body: `<script type="module" src="/${url === origin ? 'cards' : 'control'}.js"></script>`,
      });
    if (url === origin + 'cards.js')
      return route.fulfill({ contentType: 'text/javascript', body: cards });
    if (control && url === origin + 'control.js')
      return route.fulfill({ contentType: 'text/javascript', body: control });
    if (url === origin + 'button.js')
      return route.fulfill({ contentType: 'text/javascript', body: button });
    return route.abort();
  });
  await page.goto(origin);
  const inspect = () =>
    page.evaluate((n) => {
      const cards = window.mountCards(n);
      const rows = document.querySelectorAll('main > article.report');
      const first = rows[0];
      const dom = {
        rows: rows.length,
        title: first.getAttribute('title'),
        text: Array.from(first.children, (child) => child.textContent),
        markup: document.querySelectorAll('em').length,
      };
      cards.dispose();
      return { ...dom, remaining: document.querySelectorAll('article').length };
    }, size);
  const snapshot = await inspect();
  console.log({
    chromium: browser.version(),
    size,
    gzip: gzipSync(cards, { level: 9 }).length,
    helpers,
    snapshot,
  });
  function checkCard(sample: typeof snapshot) {
    assert.equal(sample.markup, 0, 'Literal text must not produce an em element');
    assert.equal(sample.rows, size);
    assert.equal(sample.title, 'A & "B"');
    assert.deepEqual(sample.text, ['label', '42', '7', '<em>data</em> & text']);
    assert.equal(sample.remaining, 0);
  }
  checkCard(snapshot);
  assert.throws(() => checkCard({ ...snapshot, markup: 1 }), /Literal text must not produce/);
  if (control) {
    await page.goto(origin + 'control');
    checkCard(await inspect());
    // A fresh document discards the cached factory prototype. Exclude page
    // load and module evaluation, but include the first template creation.
    const first = { control: [] as number[], folded: [] as number[] };
    const variants = ['control', 'folded'] as const;
    const open = (variant: string) =>
      page.goto(variant === 'control' ? origin + 'control' : origin);
    for (let i = 0; i < 8; i++) {
      for (const variant of i % 2 ? variants.toReversed() : variants) {
        await open(variant);
        first[variant].push(
          await page.evaluate((n) => {
            const cards = window.mountCards(n);
            cards.dispose();
            return cards.mountMs;
          }, size),
        );
      }
    }
    for (const variant of variants) {
      await open(variant);
      const samples = first[variant].sort((a, b) => a - b);
      console.log({
        variant,
        gzip: gzipSync(variant === 'control' ? control : cards, { level: 9 }).length,
        firstMountMs: (samples[3] + samples[4]) / 2,
        ...(await measureWarm(page)),
      });
    }
  }
  await page.addScriptTag({ type: 'module', url: origin + 'button.js' });
  const state = await page.evaluate(async () => {
    const element = document.querySelector('button')!;
    const first = element.firstChild;
    const before = element.textContent;
    element.click();
    await Promise.resolve();
    const after = element.textContent;
    window.releaseMixedBindings();
    await Promise.resolve();
    return {
      before,
      after,
      title: element.title,
      retained: element.firstChild === first,
      detached: !element.isConnected,
      released: element.textContent,
    };
  });
  assert.deepEqual(state, {
    before: 'label17',
    after: 'label27',
    title: 'Items',
    retained: true,
    detached: true,
    released: 'label27',
  });
  console.log({ mixed: state });
  assert.deepEqual(errors, []);
  assert.deepEqual(helpers, []);
  await page.close();
} finally {
  await browser.close();
}
