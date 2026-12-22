#!/usr/bin/env node
// SV2-001 / SV2-015: Matched timing, forced-GC memory, and deduplicated JS
// payload comparison between Purity (benchmark/dist) and the frozen Solid
// 2.0.0-rc.18 workload build (benchmark/solid-v2/app-fixture/dist-workloads).
//
// Run the frozen parity checks first:
//   SOLID_V2_FIXTURE=1 node benchmark/tools/fixture-parity-browser-check.ts chromium
//   SOLID_V2_FIXTURE=1 node benchmark/tools/binding-browser-check.ts chromium
// Then run:
//   node --experimental-strip-types benchmark/tools/bench-rc18.ts

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpus, totalmem } from 'node:os';
import { dirname, extname, join, normalize, relative, resolve, sep } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { type Browser, type Page } from 'playwright';
import { chromium } from './playwright-engines.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const purityDist = resolve(repoRoot, 'benchmark/dist');
const rc18Dist = resolve(repoRoot, 'benchmark/solid-v2/app-fixture/dist-workloads');
const rc18PayloadPath = resolve(rc18Dist, 'payload-report.json');
const outPath = resolve(repoRoot, 'benchmark/solid-v2/sv2-015-rc18-rows-binding-report.json');

const WARMUP = 3;
const ITERATIONS = 5;
const DROP_OUTLIERS = 1;
const MEM_ITERATIONS = 3;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function startStaticServer(rootDir: string, prefix = ''): Promise<{ server: Server; url: string }> {
  return new Promise((res, rej) => {
    const server = createServer((req, reply) => {
      const reqPath = (req.url ?? '/').split('?')[0]!;
      if (prefix && !reqPath.startsWith(prefix)) {
        reply.writeHead(404).end('Not found');
        return;
      }
      const rel = prefix ? reqPath.slice(prefix.length) : reqPath;
      const safeRel = normalize(rel)
        .replace(/^(\.\.[/\\])+/, '')
        .replace(/^[/\\]+/, '');
      const full = resolve(rootDir, safeRel);
      if (!full.startsWith(rootDir + sep) || !existsSync(full)) {
        reply.writeHead(404).end('Not found');
        return;
      }
      const ext = extname(full);
      reply.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream' });
      reply.end(readFileSync(full));
    });
    server.on('error', rej);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      res({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((res, rej) => server.close((err) => (err ? rej(err) : res())));
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function trimmedMedian(samples: number[], drop = DROP_OUTLIERS): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const kept = sorted.length > drop * 2 ? sorted.slice(drop, sorted.length - drop) : sorted;
  const mid = kept.length >> 1;
  return kept.length % 2 === 1 ? kept[mid]! : (kept[mid - 1]! + kept[mid]!) / 2;
}

function tracePurityEntryChunks(htmlRel: string): {
  file: string;
  sha256: string;
  rawBytes: number;
  gzipBytes: number;
  brotliBytes: number;
}[] {
  const htmlPath = resolve(purityDist, htmlRel);
  const html = readFileSync(htmlPath, 'utf8');
  const queue: string[] = [];
  const seen = new Set<string>();

  const enqueueUrl = (rawUrl: string) => {
    const clean = rawUrl.split('?')[0]!.split('#')[0]!;
    if (!clean.endsWith('.js')) return;
    const stripped = clean.startsWith('/Purity/')
      ? clean.slice('/Purity/'.length)
      : clean.replace(/^\/+/, '');
    const full = resolve(purityDist, stripped);
    if (!seen.has(full) && existsSync(full)) {
      seen.add(full);
      queue.push(full);
    }
  };

  for (const m of html.matchAll(/<script[^>]+type="module"[^>]+src="([^"]+)"/g)) enqueueUrl(m[1]!);
  for (const m of html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)) {
    enqueueUrl(m[1]!);
  }

  const staticImportRe =
    /(?:^|[\s;{}])(?:import|export)\s*(?:[^"'`]*?\sfrom\s*)?["']([^"']+\.js)["']/g;
  const dynamicImportRe = /import\(["']([^"']+\.js)["']\)/g;
  for (let i = 0; i < queue.length; i++) {
    const file = queue[i]!;
    const code = readFileSync(file, 'utf8');
    const dir = dirname(file);
    for (const re of [staticImportRe, dynamicImportRe]) {
      for (const m of code.matchAll(re)) {
        const spec = m[1]!;
        if (!spec.startsWith('.')) continue;
        const target = resolve(dir, spec);
        if (!seen.has(target) && existsSync(target)) {
          seen.add(target);
          queue.push(target);
        }
      }
    }
  }

  return [...seen].sort().map((path) => {
    const bytes = readFileSync(path);
    return {
      file: relative(purityDist, path).split(sep).join('/'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      rawBytes: bytes.length,
      gzipBytes: gzipSync(bytes, { level: 9 }).length,
      brotliBytes: brotliCompressSync(bytes, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
      }).length,
    };
  });
}

function sumChunks(chunks: { rawBytes: number; gzipBytes: number; brotliBytes: number }[]): {
  rawBytes: number;
  gzipBytes: number;
  brotliBytes: number;
  chunkCount: number;
} {
  return {
    chunkCount: chunks.length,
    rawBytes: chunks.reduce((s, c) => s + c.rawBytes, 0),
    gzipBytes: chunks.reduce((s, c) => s + c.gzipBytes, 0),
    brotliBytes: chunks.reduce((s, c) => s + c.brotliBytes, 0),
  };
}

interface OpSpec {
  workload: 'rows' | 'binding';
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
    setup: [],
    step: '#create-100',
    verify: assertInputCount(100, ''),
  },
  {
    workload: 'binding',
    name: 'Create 1,000 bound inputs',
    setup: [],
    step: '#create-1000',
    verify: assertInputCount(1000, ''),
  },
  {
    workload: 'binding',
    name: 'Create 10,000 bound inputs',
    setup: [],
    step: '#create-10k',
    verify: assertInputCount(10000, ''),
  },
  {
    workload: 'binding',
    name: 'Update all (1k)',
    setup: ['#create-1000'],
    step: '#update-all',
    verify: assertInputCount(1000, 'updated-1'),
  },
  {
    workload: 'binding',
    name: 'Update all (10k)',
    setup: ['#create-10k'],
    step: '#update-all',
    verify: assertInputCount(10000, 'updated-1'),
  },
  {
    workload: 'binding',
    name: 'Clear all (1k)',
    setup: ['#create-1000', '#update-all'],
    step: '#clear-all',
    verify: assertInputCount(1000, ''),
  },
  {
    workload: 'binding',
    name: 'Clear all (10k)',
    setup: ['#create-10k', '#update-all'],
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

async function measureClick(page: Page, selector: string): Promise<number> {
  return page.evaluate(async (s) => {
    const t0 = performance.now();
    const el = document.querySelector(s) as HTMLElement | null;
    if (!el) throw new Error(`Missing selector: ${s}`);
    el.click();
    await new Promise<void>((r) => queueMicrotask(r));
    document.body.offsetHeight;
    return performance.now() - t0;
  }, selector);
}

async function measureOp(
  browser: Browser,
  url: string,
  op: OpSpec,
): Promise<{
  medianMs: number;
  minMs: number;
  maxMs: number;
  rawMs: number[];
}> {
  const page = await browser.newPage();
  try {
    await page.goto(url, { waitUntil: 'networkidle' });
    await settle(page);
    for (let w = 0; w < WARMUP; w++) {
      for (const s of op.setup) {
        await runClick(page, s);
        await settle(page);
      }
      await runClick(page, op.step);
      await settle(page);
    }
    const raw: number[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      for (const s of op.setup) {
        await runClick(page, s);
        await settle(page);
      }
      const ms = await measureClick(page, op.step);
      await op.verify(page);
      await settle(page);
      raw.push(round1(ms));
    }
    return {
      medianMs: round1(trimmedMedian(raw)),
      minMs: Math.min(...raw),
      maxMs: Math.max(...raw),
      rawMs: raw,
    };
  } finally {
    await page.close();
  }
}

interface MemoryOp {
  workload: 'rows' | 'binding';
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
    destroy: '#create-10',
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
      await runClick(page, op.create);
      await settle(page);
      await gc();
      const afterCreate = await used();
      await runClick(page, op.destroy);
      await settle(page);
      await gc();
      const afterDestroy = await used();
      createSamples.push(Math.round((afterCreate - base) / 1024));
      retainedSamples.push(Math.round((afterDestroy - base) / 1024));
    } finally {
      await page.close();
    }
  }
  return {
    createKB: Math.round(trimmedMedian(createSamples, 0)),
    retainedKB: Math.round(trimmedMedian(retainedSamples, 0)),
    createSamplesKB: createSamples,
    retainedSamplesKB: retainedSamples,
  };
}

assert.ok(
  existsSync(purityDist),
  'Missing benchmark/dist; run `npm run build -w purity-benchmark` first',
);
assert.ok(existsSync(rc18PayloadPath), 'Missing rc.18 dist-workloads/payload-report.json');

const puritySrv = await startStaticServer(purityDist, '/Purity/');
const rc18Srv = await startStaticServer(rc18Dist);
let browser: Browser | undefined;

try {
  browser = await chromium.launch({
    args: ['--enable-precise-memory-info', '--js-flags=--expose-gc'],
  });
  const urls = {
    purity: {
      rows: `${puritySrv.url}/Purity/apps/purity/index.html`,
      binding: `${puritySrv.url}/Purity/apps/purity/binding.html`,
    },
    'solid-rc18': {
      rows: `${rc18Srv.url}/rows.html`,
      binding: `${rc18Srv.url}/binding.html`,
    },
  };

  const executionOrder: { phase: 'timing' | 'memory'; name: string; frameworks: string[] }[] = [];
  const timings: {
    workload: string;
    op: string;
    purity: ReturnType<typeof measureOp> extends Promise<infer T> ? T : never;
    solidRc18: ReturnType<typeof measureOp> extends Promise<infer T> ? T : never;
    faster: 'purity' | 'solid-rc18' | 'tie';
  }[] = [];

  for (let i = 0; i < OPS.length; i++) {
    const op = OPS[i]!;
    const order: ('purity' | 'solid-rc18')[] =
      i % 2 === 0 ? ['purity', 'solid-rc18'] : ['solid-rc18', 'purity'];
    executionOrder.push({ phase: 'timing', name: op.name, frameworks: order });
    const results: Record<string, Awaited<ReturnType<typeof measureOp>>> = {};
    for (const fw of order) {
      results[fw] = await measureOp(browser, urls[fw][op.workload], op);
    }
    const p = results.purity!;
    const s = results['solid-rc18']!;
    const faster =
      p.medianMs < s.medianMs ? 'purity' : s.medianMs < p.medianMs ? 'solid-rc18' : 'tie';
    timings.push({ workload: op.workload, op: op.name, purity: p, solidRc18: s, faster });
    console.log(`${op.name}: purity ${p.medianMs}ms | solid-rc18 ${s.medianMs}ms -> ${faster}`);
  }

  const memory: {
    workload: string;
    op: string;
    purity: Awaited<ReturnType<typeof measureMemory>>;
    solidRc18: Awaited<ReturnType<typeof measureMemory>>;
  }[] = [];

  for (let i = 0; i < MEMORY_OPS.length; i++) {
    const op = MEMORY_OPS[i]!;
    const order: ('purity' | 'solid-rc18')[] =
      i % 2 === 0 ? ['purity', 'solid-rc18'] : ['solid-rc18', 'purity'];
    executionOrder.push({ phase: 'memory', name: op.name, frameworks: order });
    const results: Record<string, Awaited<ReturnType<typeof measureMemory>>> = {};
    for (const fw of order) {
      results[fw] = await measureMemory(browser, urls[fw][op.workload], op);
    }
    memory.push({
      workload: op.workload,
      op: op.name,
      purity: results.purity!,
      solidRc18: results['solid-rc18']!,
    });
    console.log(
      `[mem] ${op.name}: purity +${results.purity!.createKB}KB (ret ${results.purity!.retainedKB}KB) | solid-rc18 +${results['solid-rc18']!.createKB}KB (ret ${results['solid-rc18']!.retainedKB}KB)`,
    );
  }

  const purityRowsChunks = tracePurityEntryChunks('apps/purity/index.html');
  const purityBindingChunks = tracePurityEntryChunks('apps/purity/binding.html');
  const purityAllMap = new Map(
    [...purityRowsChunks, ...purityBindingChunks].map((c) => [c.file, c]),
  );
  const purityAllChunks = [...purityAllMap.values()].sort((a, b) => a.file.localeCompare(b.file));
  const rc18Payload = JSON.parse(readFileSync(rc18PayloadPath, 'utf8'));

  const sourceRevision = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  const sourceDirty =
    execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim()
      .length > 0;
  const cpuModel = cpus()[0]?.model ?? 'unknown';

  const report = {
    schemaVersion: 1,
    scope:
      'SV2-001/SV2-015 matched rows and binding timing, forced-GC memory, and deduplicated JS chunk payload comparison: Purity vs frozen Solid 2.0.0-rc.18 app-fixture',
    generatedAt: new Date().toISOString(),
    provenance: {
      sourceRevision,
      sourceDirty,
      rootLockfileSHA256: sha256File(resolve(repoRoot, 'package-lock.json')),
      rc18LockfileSHA256: sha256File(
        resolve(repoRoot, 'benchmark/solid-v2/app-fixture/package-lock.json'),
      ),
      targetMetadataSHA256: sha256File(resolve(repoRoot, 'benchmark/solid-v2/target.json')),
      browser: `Chromium ${browser.version()}`,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      cpuModel,
      logicalCpus: cpus().length,
      totalMemoryBytes: totalmem(),
      parityPrerequisite:
        'Run SOLID_V2_FIXTURE=1 fixture-parity-browser-check.ts and binding-browser-check.ts before interpreting timings',
    },
    settings: {
      warmup: WARMUP,
      iterations: ITERATIONS,
      dropOutliers: DROP_OUTLIERS,
      memoryIterations: MEM_ITERATIONS,
    },
    executionOrder,
    timings,
    memory,
    payloads: {
      purity: {
        rows: { totals: sumChunks(purityRowsChunks), chunks: purityRowsChunks },
        binding: { totals: sumChunks(purityBindingChunks), chunks: purityBindingChunks },
        combinedDeduplicated: { totals: sumChunks(purityAllChunks), chunks: purityAllChunks },
      },
      solidRc18: {
        sourceReport: 'benchmark/solid-v2/app-fixture/dist-workloads/payload-report.json',
        combinedDeduplicated: {
          totals: sumChunks(rc18Payload.chunks),
          chunks: rc18Payload.chunks,
        },
      },
    },
    summary: {
      totalOps: timings.length,
      purityFaster: timings.filter((t) => t.faster === 'purity').length,
      solidRc18Faster: timings.filter((t) => t.faster === 'solid-rc18').length,
      ties: timings.filter((t) => t.faster === 'tie').length,
    },
    wholeRowAccepted: false,
  };

  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(`SV2-015: wrote ${outPath}`);
  console.log(JSON.stringify(report.summary));
  console.log(
    `Payload combined Brotli: purity=${report.payloads.purity.combinedDeduplicated.totals.brotliBytes}B vs solid-rc18=${report.payloads.solidRc18.combinedDeduplicated.totals.brotliBytes}B`,
  );
} finally {
  await browser?.close();
  await Promise.all([closeServer(puritySrv.server), closeServer(rc18Srv.server)]);
}
