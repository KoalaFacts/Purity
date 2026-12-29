// SV2-008 and SV2-015. Compare production Parcelroom builds without writing dist.
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import type { Browser } from 'playwright';
import { build } from 'vite';
import { chromium } from '../../benchmark/tools/playwright-engines.ts';

const rounds = Number(process.argv[2] ?? 7);
assert(Number.isSafeInteger(rounds) && rounds > 0, 'Expected a positive number of rounds');
const origin = 'http://127.0.0.1';
const modes = ['default', 'adaptive', 'indexed'] as const;

async function bundle(mode: (typeof modes)[number]) {
  const previous = process.env.DEMO_INDEXED_SEARCH;
  try {
    if (mode === 'default') delete process.env.DEMO_INDEXED_SEARCH;
    else process.env.DEMO_INDEXED_SEARCH = mode === 'adaptive' ? mode : '1';
    const result = await build({
      root: import.meta.dirname,
      base: '/',
      logLevel: 'error',
      build: { write: false },
    });
    assert('output' in result);
    const assets = new Map<string, { body: Buffer; contentType: string; gzip: number }>();
    let entry = '';
    for (const file of result.output) {
      const path = '/' + file.fileName;
      const js = file.type === 'chunk';
      const contentType = js ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html';
      let body = Buffer.from(js ? file.code : file.source);
      const gzip = js ? gzipSync(body, { level: 9 }).length : 0;
      if (js && file.isEntry && file.name === 'orders') {
        entry = path;
        // Measure entry execution through layout. Exclude these probes from script size.
        body = Buffer.from(
          `performance.mark("start");${file.code}\nvoid document.body.offsetHeight;performance.mark("end");`,
        );
      }
      assets.set(path, { body, contentType, gzip });
    }
    assert(entry, 'Missing orders entry');
    return { mode, entry, assets };
  } finally {
    if (previous === undefined) delete process.env.DEMO_INDEXED_SEARCH;
    else process.env.DEMO_INDEXED_SEARCH = previous;
  }
}

type Build = Awaited<ReturnType<typeof bundle>>;
type Query = [value: string, count: number, first: number];

const typing = ['d', 'da', 'dar', 'darw', 'darwi', 'darwin', 'darwi', 'darw', 'dar', 'da', 'd', ''];
const workloads = {
  typing: typing.map<Query>((value) => {
    if (!value) return [value, 10_000, 50000];
    return [value, value === 'd' ? 3971 : 909, 49999];
  }),
  numbers: Array.from({ length: 108 }, (_, i): Query => {
    const id = 40001 + ((9041 * i) % 10000);
    return [String(id), 1, id];
  }),
  lookups: Array.from({ length: 36 }, (_, i): Query[] => {
    const plain = 49999 - 127 * i;
    const tagged = 44800 - 31 * i;
    return [
      [String(plain), 1, plain],
      ['miss-' + i, 0, 0],
      ['#' + tagged, 1, tagged],
    ];
  }).flat(),
};

async function measure(browser: Browser, { assets }: Build, queries: Query[]) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    const errors: string[] = [];
    const sizes = new Map<string, number>();
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      const asset = assets.get(url.pathname);
      if (url.origin !== origin || !asset) return route.abort();
      if (asset.gzip) sizes.set(url.pathname, asset.gzip);
      return route.fulfill({ body: asset.body, contentType: asset.contentType });
    });
    await page.goto(origin + '/orders.html');
    assert.deepEqual(errors, []);
    await page.locator('[data-order="50000"]').waitFor();
    const mountMs = await page.evaluate(() => {
      document.querySelector<HTMLButtonElement>('#feed')!.click();
      return performance.measure('mount', 'start', 'end').duration;
    });
    assert.equal(await page.locator('#feed').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('tr[data-order]').count(), 15);
    assert.equal(await page.locator('table').getAttribute('aria-rowcount'), '10001');

    const cdp = await page.context().newCDPSession(page);
    const memory = async () => {
      await cdp.send('HeapProfiler.collectGarbage');
      return cdp.send('Runtime.getHeapUsage');
    };
    const before = await memory();
    const times = await page.evaluate(async (values) => {
      const search = document.querySelector<HTMLInputElement>('#search')!;
      const table = document.querySelector('table')!;
      const elapsed = [];
      for (const [value, count, first] of values) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        search.value = value;
        const start = performance.now();
        search.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
        void document.body.offsetHeight;
        elapsed.push(performance.now() - start);

        // The table's ARIA count includes the header. All lookup matches fit on screen.
        const total = Number(table.getAttribute('aria-rowcount')) - 1;
        const rows = table.querySelectorAll('tr[data-order]');
        const id = Number(rows[0]?.getAttribute('data-order') ?? 0);
        if (total !== count || id !== first || (count <= 1 && rows.length !== count))
          throw new Error(
            `Query "${value}" returned ${total} rows starting at ${id}, expected ${count} starting at ${first}`,
          );
      }
      return elapsed;
    }, queries);
    const after = await memory();
    assert.deepEqual(errors, []);
    const sorted = [...times].sort((a, b) => a - b);
    return {
      gzipB: sum([...sizes.values()]),
      mountMs,
      firstMs: times[0],
      first12Ms: sum(times.slice(0, 12)),
      inputsMs: sum(times),
      combinedMs: mountMs + sum(times),
      p95Ms: sorted[Math.ceil(times.length * 0.95) - 1],
      maxMs: sorted[sorted.length - 1],
      heapB: before.usedSize,
      backingB: before.backingStorageSize,
      finalHeapB: after.usedSize,
      finalBackingB: after.backingStorageSize,
      growthB:
        after.usedSize + after.backingStorageSize - before.usedSize - before.backingStorageSize,
    };
  } finally {
    await page.close();
  }
}

function sum(values: number[]) {
  return values.reduce((a, b) => a + b, 0);
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return Number(((values[mid] + values[values.length - 1 - mid]) / 2).toFixed(2));
}

const variants: Build[] = [];
for (const mode of modes) variants.push(await bundle(mode));
assert.equal(
  new Set(variants.map(({ entry }) => entry)).size,
  modes.length,
  'Expected three distinct orders bundles. Rebuild @purityjs/vite-plugin before benchmarking.',
);
const browser = await chromium.launch();
try {
  console.log(
    `Chromium ${browser.version()} at 1280×800, one warm-up then medians of ${rounds} rotating rounds`,
  );
  for (const [workload, queries] of Object.entries(workloads)) {
    const samples = variants.map(() => [] as Record<string, number>[]);
    for (let n = 0; n <= rounds; n++) {
      for (let offset = 0; offset < variants.length; offset++) {
        const index = (n + offset) % variants.length;
        const result = await measure(browser, variants[index], queries);
        if (n) samples[index].push(result);
      }
    }
    console.log(workload, queries.length, 'inputs per page');
    console.table(
      samples.map((runs, index) => ({
        mode: variants[index].mode,
        ...Object.fromEntries(
          Object.keys(runs[0]).map((key) => [key, median(runs.map((run) => run[key]))]),
        ),
      })),
    );
  }
} finally {
  await browser.close();
}
