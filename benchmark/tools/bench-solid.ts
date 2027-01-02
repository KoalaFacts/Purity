#!/usr/bin/env node
// SV2-001 / SV2-015. Build once with npm run build -w purity-benchmark.
// Then run node benchmark/tools/bench-solid.ts from the repository root.
// Both applications run from the same workspace build in Chromium.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { resolve, sep } from 'node:path';
import type { Browser, Page, Request } from 'playwright';
import { preview } from 'vite';
import { settings, sizes, type Sizes } from '../bundle-size/production.ts';
import { checkFixtureParity } from './fixture-parity.ts';
import { chromium } from './playwright-engines.ts';
import { collectBenchProvenance, median, p95 } from './run-evidence.ts';
import { verifySetup, measureWithContract } from './workload-contracts.ts';
import { verifySolidBuild } from './solid-target.ts';

const root = resolve(import.meta.dirname, '..');
const dist = resolve(root, 'dist');
const outPath = resolve(dist, 'sv2-015-rows-binding-report.json');
const target = verifySolidBuild();
const provenance = collectBenchProvenance();

const WARMUP = 3;
const ITERATIONS = 5;
const DROP_OUTLIERS = 1;
const MEM_ITERATIONS = 3;
const frameworks = ['purity', 'solid'] as const;
type Framework = (typeof frameworks)[number];
type Workload = 'rows' | 'binding';
type Chunk = Sizes & { file: string; sha256: string };

function entry(framework: Framework, workload: Workload) {
  return `apps/${framework}/${workload === 'rows' ? 'index' : 'binding'}.html`;
}

function payload(chunks: Chunk[]) {
  return {
    totals: {
      chunkCount: chunks.length,
      rawBytes: chunks.reduce((sum, chunk) => sum + chunk.rawBytes, 0),
      gzipBytes: chunks.reduce((sum, chunk) => sum + chunk.gzipBytes, 0),
      brotliBytes: chunks.reduce((sum, chunk) => sum + chunk.brotliBytes, 0),
    },
    chunks,
  };
}

function summarize(rows: Chunk[], binding: Chunk[]) {
  const combined = new Map([...rows, ...binding].map((chunk) => [chunk.file, chunk]));
  return {
    rows: payload(rows),
    binding: payload(binding),
    combinedDeduplicated: payload([...combined.values()]),
  };
}

// Trace the scripts actually requested in a fresh page per framework. This
// includes shared chunks and module preloads regardless of import syntax.
// Keep request listeners, assertions and compression out of the timed pages.
async function compareScene(browser: Browser, base: string, workload: Workload) {
  const pages = await Promise.all(frameworks.map(() => browser.newPage()));
  try {
    const errors: string[] = [];
    const requests = frameworks.map(() => new Set<string>());
    await Promise.all(
      pages.map(async (page, i) => {
        page.on('pageerror', (error) => errors.push(error.message));
        const isScript = (req: Request) =>
          req.resourceType() === 'script' || /\.m?js$/.test(req.url());
        page.on('requestfailed', (req) => {
          if (isScript(req)) errors.push(`Failed to load ${req.url()}`);
        });
        page.on('response', (response) => {
          if (!isScript(response.request()) || response.status() === 304) return;
          const url = response.url();
          if (!response.ok() || !url.startsWith(base)) errors.push(`Unexpected script ${url}`);
          else requests[i]!.add(url.slice(base.length));
        });
        await page.goto(base + entry(frameworks[i]!, workload));
      }),
    );
    const snapshots = await checkFixtureParity(
      'chromium',
      workload === 'rows' ? 'index' : 'binding',
      pages,
      errors,
    );
    const chunks = requests.map((files) => {
      assert(files.size > 0, `No scripts loaded for ${workload}`);
      return [...files].sort().map((file) => {
        const path = resolve(dist, file);
        assert(path.startsWith(dist + sep) && /\.m?js$/.test(file), `Unexpected script ${file}`);
        const code = readFileSync(path, 'utf8');
        return { file, sha256: createHash('sha256').update(code).digest('hex'), ...sizes(code) };
      });
    });
    return { snapshots, purity: chunks[0]!, solid: chunks[1]! };
  } finally {
    await Promise.all(pages.map((page) => page.close()));
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

interface OpSpec {
  workload: Workload;
  name: string;
  setup: string[];
  step: string;
  verify: (page: Page) => Promise<void>;
}

const assertRowCount = (expected: number) => async (page: Page) => {
  const actual = await page.locator('#tbody tr').count();
  assert.equal(actual, expected, `expected ${expected} rows, got ${actual}`);
};

const assertInputCount = (expected: number, sample?: string) => async (page: Page) => {
  const actual = await page.locator('#container input').count();
  assert.equal(actual, expected, `expected ${expected} inputs, got ${actual}`);
  if (sample !== undefined && expected > 0) {
    const val = await page.locator('#container input').first().inputValue();
    assert.equal(val, sample, `expected first input value "${sample}", got "${val}"`);
  }
};

const OPS: OpSpec[] = [
  {
    workload: 'rows',
    name: 'Create 1,000 rows',
    setup: ['#clear'],
    step: '#run',
    verify: assertRowCount(1000),
  },
  {
    workload: 'rows',
    name: 'Create 10,000 rows',
    setup: ['#clear'],
    step: '#runlots',
    verify: assertRowCount(10000),
  },
  {
    workload: 'rows',
    name: 'Append 1,000 rows',
    setup: ['#clear', '#run'],
    step: '#add',
    verify: assertRowCount(2000),
  },
  {
    workload: 'rows',
    name: 'Replace 1,000 rows',
    setup: ['#clear', '#run'],
    step: '#run',
    verify: assertRowCount(1000),
  },
  {
    workload: 'rows',
    name: 'Update every 10th (1k)',
    setup: ['#clear', '#run'],
    step: '#update',
    verify: async (page) => {
      const txt = await page.locator('#tbody tr:first-child .lbl').textContent();
      assert.ok(txt?.endsWith(' !!!'), `expected updated label, got ${txt}`);
    },
  },
  {
    workload: 'rows',
    name: 'Swap rows (1k)',
    setup: ['#clear', '#run'],
    step: '#swaprows',
    verify: assertRowCount(1000),
  },
  {
    workload: 'rows',
    name: 'Swap rows (10k)',
    setup: ['#clear', '#runlots'],
    step: '#swaprows',
    verify: assertRowCount(10000),
  },
  {
    workload: 'rows',
    name: 'Select row (1k)',
    setup: ['#clear', '#run'],
    step: '#tbody tr:nth-child(5) .lbl',
    verify: async (page) => {
      assert.equal(await page.locator('#tbody tr.danger').count(), 1);
    },
  },
  {
    workload: 'rows',
    name: 'Remove row (1k)',
    setup: ['#clear', '#run'],
    step: '#tbody tr:nth-child(5) .remove',
    verify: assertRowCount(999),
  },
  {
    workload: 'rows',
    name: 'Clear 1,000 rows',
    setup: ['#clear', '#run'],
    step: '#clear',
    verify: assertRowCount(0),
  },
  {
    workload: 'rows',
    name: 'Clear 10,000 rows',
    setup: ['#clear', '#runlots'],
    step: '#clear',
    verify: assertRowCount(0),
  },
  {
    workload: 'binding',
    name: 'Create 100 bound inputs',
    setup: ['#reset-fields'],
    step: '#create-100',
    verify: assertInputCount(100, ''),
  },
  {
    workload: 'binding',
    name: 'Create 1,000 bound inputs',
    setup: ['#reset-fields'],
    step: '#create-1000',
    verify: assertInputCount(1000, ''),
  },
  {
    workload: 'binding',
    name: 'Create 10,000 bound inputs',
    setup: ['#reset-fields'],
    step: '#create-10k',
    verify: assertInputCount(10000, ''),
  },
  {
    workload: 'binding',
    name: 'Update all (1k)',
    setup: ['#reset-fields', '#create-1000'],
    step: '#update-all',
    verify: assertInputCount(1000, 'updated-1'),
  },
  {
    workload: 'binding',
    name: 'Update all (10k)',
    setup: ['#reset-fields', '#create-10k'],
    step: '#update-all',
    verify: assertInputCount(10000, 'updated-1'),
  },
  {
    workload: 'binding',
    name: 'Clear all (1k)',
    setup: ['#reset-fields', '#create-1000', '#update-all'],
    step: '#clear-all',
    verify: assertInputCount(1000, ''),
  },
  {
    workload: 'binding',
    name: 'Clear all (10k)',
    setup: ['#reset-fields', '#create-10k', '#update-all'],
    step: '#clear-all',
    verify: assertInputCount(10000, ''),
  },
];

async function settle(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
  );
}

async function runClick(page: Page, selector: string): Promise<void> {
  await page.evaluate((s) => {
    const el = document.querySelector(s) as HTMLElement | null;
    if (!el) throw new Error(`Missing selector: ${s}`);
    el.click();
  }, selector);
}

async function measureOp(
  browser: Browser,
  url: string,
  op: OpSpec,
): Promise<{
  medianMs: number;
  p95Ms: number;
  minMs: number;
  maxMs: number;
  rawMs: number[];
}> {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(url, { waitUntil: 'networkidle' });
    await settle(page);
    const raw: number[] = [];
    const scene = op.workload === 'rows' ? 'index' : 'binding';
    const setup = op.setup.map((action) => ({ action }));
    const steps = [{ action: op.step }];
    for (let i = 0; i < WARMUP + ITERATIONS; i++) {
      for (const s of op.setup) {
        await runClick(page, s);
        await settle(page);
      }
      await verifySetup(page, scene, setup, steps);
      const ms = await measureWithContract(page, scene, setup, steps);
      await op.verify(page);
      await settle(page);
      assert.deepEqual(errors, [], op.name);
      assert(Number.isFinite(ms) && ms >= 0, 'Invalid timing');
      if (i >= WARMUP) raw.push(ms);
    }
    return {
      medianMs: median(raw, DROP_OUTLIERS),
      p95Ms: p95(raw),
      minMs: Math.min(...raw),
      maxMs: Math.max(...raw),
      rawMs: raw,
    };
  } finally {
    await page.close();
  }
}

interface MemoryOp {
  workload: Workload;
  name: string;
  create: string;
  destroy: string;
}

const MEMORY_OPS: MemoryOp[] = [
  { workload: 'rows', name: 'Create 1k rows', create: '#run', destroy: '#clear' },
  { workload: 'rows', name: 'Create 10k rows', create: '#runlots', destroy: '#clear' },
  {
    workload: 'binding',
    name: 'Create 1k bound inputs',
    create: '#create-1000',
    destroy: '#reset-fields',
  },
];

async function measureMemory(
  browser: Browser,
  url: string,
  op: MemoryOp,
): Promise<{
  createKB: number;
  retainedKB: number;
  createSamplesKB: number[];
  retainedSamplesKB: number[];
}> {
  const createSamples: number[] = [];
  const retainedSamples: number[] = [];
  for (let i = 0; i < MEM_ITERATIONS; i++) {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const cdp = await page.context().newCDPSession(page);
    try {
      await page.goto(url, { waitUntil: 'networkidle' });
      await settle(page);
      await runClick(page, op.create);
      await settle(page);
      await runClick(page, op.destroy);
      await settle(page);
      const gc = async () => {
        await cdp.send('HeapProfiler.collectGarbage');
        await cdp.send('HeapProfiler.collectGarbage');
        await page.waitForTimeout(30);
      };
      const used = async () =>
        page.evaluate(
          () =>
            (performance as Performance & { memory: { usedJSHeapSize: number } }).memory
              .usedJSHeapSize,
        );
      await gc();
      const base = await used();
      const count = op.workload === 'binding' ? assertInputCount : assertRowCount;
      await count(0)(page);
      await runClick(page, op.create);
      await settle(page);
      await gc();
      const afterCreate = await used();
      await count(op.create === '#runlots' ? 10000 : 1000)(page);
      await runClick(page, op.destroy);
      await settle(page);
      await gc();
      const afterDestroy = await used();
      await count(0)(page);
      assert.deepEqual(errors, [], op.name);
      createSamples.push(Math.round((afterCreate - base) / 1024));
      retainedSamples.push(Math.round((afterDestroy - base) / 1024));
    } finally {
      await page.close();
    }
  }
  return {
    createKB: Math.round(median(createSamples, 0)),
    retainedKB: Math.round(median(retainedSamples, 0)),
    createSamplesKB: createSamples,
    retainedSamplesKB: retainedSamples,
  };
}

const server = await preview({
  configFile: false,
  root,
  base: '/Purity/',
  preview: { host: '127.0.0.1', port: 0, open: false },
});
let browser: Browser | undefined;
try {
  const base = server.resolvedUrls!.local[0]!;
  browser = await chromium.launch({
    args: ['--enable-precise-memory-info', '--js-flags=--expose-gc'],
  });
  const rows = await compareScene(browser, base, 'rows');
  const binding = await compareScene(browser, base, 'binding');
  console.log(
    `${target.baseline}: ${rows.snapshots} row and ${binding.snapshots} binding snapshots matched`,
  );

  const executionOrder: { phase: 'timing' | 'memory'; name: string; frameworks: Framework[] }[] =
    [];
  async function compare<T>(
    phase: 'timing' | 'memory',
    { name, workload }: { name: string; workload: Workload },
    i: number,
    measure: (url: string) => Promise<T>,
  ) {
    const first = i % 2 === 0 ? 'purity' : 'solid';
    const second = first === 'purity' ? 'solid' : 'purity';
    executionOrder.push({ phase, name, frameworks: [first, second] });
    const a = await measure(base + entry(first, workload));
    const b = await measure(base + entry(second, workload));
    return first === 'purity' ? { purity: a, solid: b } : { purity: b, solid: a };
  }
  const timings = [];
  for (const [i, op] of OPS.entries()) {
    const { purity, solid } = await compare('timing', op, i, (url) => measureOp(browser!, url, op));
    timings.push({ workload: op.workload, op: op.name, purity, solid });
    console.log(
      op.name +
        ' | median (ms) | Purity ' +
        round1(purity.medianMs) +
        ' | Solid ' +
        round1(solid.medianMs),
    );
  }

  const memory = [];
  for (const [i, op] of MEMORY_OPS.entries()) {
    const { purity, solid } = await compare('memory', op, i, (url) =>
      measureMemory(browser!, url, op),
    );
    memory.push({ workload: op.workload, op: op.name, purity, solid });
    console.log(
      `[mem] ${op.name}: purity ${purity.createKB} KiB (ret ${purity.retainedKB} KiB) | solid ${solid.createKB} KiB (ret ${solid.retainedKB} KiB)`,
    );
  }

  const report = {
    schemaVersion: 3,
    scope:
      'SV2-001/SV2-015 workspace rows and binding. Chromium click to forced layout, forced-GC heap deltas, and scripts loaded by the semantic parity checks.',
    generatedAt: new Date().toISOString(),
    provenance: {
      ...provenance,
      target,
      browser: `Chromium ${browser.version()}`,
      node: process.version,
      zlib: process.versions.zlib,
      brotli: process.versions.brotli,
      platform: `${process.platform} ${process.arch}`,
      cpuModel: cpus()[0]?.model ?? 'unknown',
      logicalCpus: cpus().length,
      totalMemoryBytes: totalmem(),
    },
    parity: { rows: rows.snapshots, binding: binding.snapshots },
    settings: {
      warmup: WARMUP,
      iterations: ITERATIONS,
      dropOutliers: DROP_OUTLIERS,
      memoryIterations: MEM_ITERATIONS,
      gzipLevel: settings.gzipLevel,
      brotliQuality: settings.brotliQuality,
      perFileCompression: settings.perFileCompression,
    },
    executionOrder,
    timings,
    memory,
    payloads: {
      purity: summarize(rows.purity, binding.purity),
      solid: summarize(rows.solid, binding.solid),
    },
    summary: {
      totalOps: timings.length,
    },
    wholeRowAccepted: false,
  };

  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(`SV2-015: wrote ${outPath}`);
  console.log(JSON.stringify(report.summary));
  console.log(
    `Payload combined Brotli: purity=${report.payloads.purity.combinedDeduplicated.totals.brotliBytes}B vs solid=${report.payloads.solid.combinedDeduplicated.totals.brotliBytes}B`,
  );
} finally {
  await browser?.close();
  await server.close();
}
