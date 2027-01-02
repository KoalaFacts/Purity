// CPU + memory + I/O profiler. Captures one scenario for one framework.
//
// Usage:
//   node tools/profile.ts <framework> <scenario>
//     framework: purity | solid | svelte | vue | react
//     scenario:  create | replace | append | update | swap | clear-after-create
//
// Output: <temporary directory>/purity-profiles/<framework>-<scenario>-<timestamp>-<id>/
//   cpu.cpuprofile     — load into Chrome DevTools Performance tab to view
//   heap-before.heapsnapshot, heap-after.heapsnapshot
//   metrics.json       — DOM nodes, layout count, capture duration, network bytes
//
// Profiling and heap snapshots perturb timing. Keep these diagnostics separate from public samples.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

import { ALL_FRAMEWORKS } from './scenarios.ts';
type Framework = (typeof ALL_FRAMEWORKS)[number];
type ProfileStep =
  | { click: string; input?: undefined; value?: undefined }
  | { input: string; value: string; click?: undefined };
type Scenario = {
  page: string;
  warmup?: ProfileStep[];
  setup: ProfileStep[];
  capture: ProfileStep[];
};

const FRAMEWORKS = new Set<Framework>(ALL_FRAMEWORKS);

// scenario → (page, warmup steps, setup steps, capture step). Each step is a CSS
// selector click or input update; the capture step is the operation we time and
// profile while warmup and setup run unmeasured.
const SCENARIOS: Record<string, Scenario> = {
  create: {
    page: 'index',
    setup: [], // page-load is the create
    capture: [{ click: '#runlots' }],
  },
  append: {
    page: 'index',
    setup: [{ click: '#runlots' }],
    capture: [{ click: '#add-10k' }],
  },
  replace: {
    page: 'index',
    setup: [{ click: '#runlots' }],
    capture: [{ click: '#runlots' }],
  },
  update: {
    page: 'index',
    setup: [{ click: '#runlots' }],
    capture: [{ click: '#update' }],
  },
  swap: {
    page: 'index',
    setup: [{ click: '#runlots' }],
    capture: [{ click: '#swaprows' }],
  },
  'clear-after-create': {
    page: 'index',
    setup: [{ click: '#runlots' }],
    capture: [{ click: '#clear' }],
  },
  'filter-10k': {
    page: 'filter',
    warmup: [{ click: '#populate' }, { input: '#search', value: 'e' }, { click: '#clear-search' }],
    setup: [{ click: '#populate' }, { click: '#clear-search' }],
    capture: [{ input: '#search', value: 'e' }],
  },
  'clear-filter-10k': {
    page: 'filter',
    warmup: [
      { click: '#populate' },
      { input: '#search', value: 'fancy' },
      { click: '#clear-search' },
    ],
    setup: [{ click: '#populate' }, { input: '#search', value: 'fancy' }],
    capture: [{ click: '#clear-search' }],
  },
  'sort-label-10k': {
    page: 'sort',
    warmup: [{ click: '#populate-10k' }, { click: '#sort-label' }, { click: '#sort-id' }],
    setup: [{ click: '#populate-10k' }],
    capture: [{ click: '#sort-label' }],
  },
  'create-10k-bound': {
    page: 'binding',
    warmup: [{ click: '#create-1000' }],
    setup: [{ click: '#reset-fields' }],
    capture: [{ click: '#create-10k' }],
  },
};

const fw = process.argv[2] as Framework;
const scenarioName = process.argv[3];
if (!FRAMEWORKS.has(fw) || !SCENARIOS[scenarioName]) {
  console.error(
    `Usage: node tools/profile.ts <purity|solid|svelte|vue|react> <${Object.keys(SCENARIOS).join('|')}>`,
  );
  process.exit(1);
}
const scenario = SCENARIOS[scenarioName];

const PORT = process.env.PORT || 4173;
const BASE = `http://localhost:${PORT}/Purity`;
const url = `${BASE}/apps/${fw}/${scenario.page}.html`;

const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
const outRoot = process.env.PROFILE_OUT_DIR || join(tmpdir(), 'purity-profiles');
mkdirSync(outRoot, { recursive: true });
const outDir = mkdtempSync(join(outRoot, `${fw}-${scenarioName}-${ts}-`));

const timeline: Record<string, unknown> = {
  framework: fw,
  scenario: scenarioName,
  page: scenario.page,
  url,
  outDir,
};

// Same browser override as run-bench.ts (CQ-13).
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const page = await browser.newPage();
const errors: string[] = [];
page.on('pageerror', (error) => errors.push(error.message));
const cdp = await page.context().newCDPSession(page);

// CDP domains we use
await cdp.send('Network.enable');
await cdp.send('Page.enable');
await cdp.send('Performance.enable');
await cdp.send('HeapProfiler.enable');
await cdp.send('Profiler.enable');

// Track network bytes across the whole run.
let bytesIn = 0;
let requestCount = 0;
cdp.on('Network.loadingFinished', (e: { encodedDataLength?: number }) => {
  bytesIn += e.encodedDataLength || 0;
});
cdp.on('Network.requestWillBeSent', () => {
  requestCount++;
});

// ---- load page ----------------------------------------------------------
const t0 = Date.now();
await page.goto(url, { waitUntil: 'networkidle' });
timeline.pageLoad = Date.now() - t0;

// Warm up: JIT settles after one full scenario cycle.
async function runStepAndPaint(step: ProfileStep): Promise<void> {
  await page.evaluate(async (s) => {
    if (s.input) {
      const el = document.querySelector(s.input) as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, s.value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else if (s.click) {
      (document.querySelector(s.click) as HTMLElement).click();
    }
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  }, step);
}
for (const step of scenario.warmup ?? [{ click: '#runlots' }, { click: '#clear' }]) {
  await runStepAndPaint(step);
}
await page.waitForTimeout(200);

// Setup steps
for (const step of scenario.setup) {
  await runStepAndPaint(step);
}
await page.waitForTimeout(100);

// ---- pre-capture memory snapshot ----------------------------------------
async function snapshot(file: string): Promise<number> {
  // Force GC twice to stabilize.
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.collectGarbage');
  const chunks: string[] = [];
  const handler = (e: { chunk: string }) => chunks.push(e.chunk);
  cdp.on('HeapProfiler.addHeapSnapshotChunk', handler);
  await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  cdp.off('HeapProfiler.addHeapSnapshotChunk', handler);
  writeFileSync(join(outDir, file), chunks.join(''));
  return chunks.reduce((s, c) => s + c.length, 0);
}

timeline.heapBeforeBytes = await snapshot('heap-before.heapsnapshot');
const memBefore = await cdp.send('Performance.getMetrics');

// ---- capture: CPU profile + counters around the operation ---------------
await cdp.send('Profiler.setSamplingInterval', { interval: 50 }); // 50µs
await cdp.send('Profiler.start');

const captureStart = Date.now();
for (const step of scenario.capture) {
  await runStepAndPaint(step);
}
timeline.captureWallMs = Date.now() - captureStart;

const { profile } = await cdp.send('Profiler.stop');
if (!profile.samples?.length || profile.samples.length !== profile.timeDeltas?.length) {
  await browser.close();
  throw new Error('Missing or incomplete CPU samples');
}
writeFileSync(join(outDir, 'cpu.cpuprofile'), JSON.stringify(profile));
timeline.cpuSamples = profile.samples.length;

// ---- post-capture metrics + memory --------------------------------------
const memAfter = await cdp.send('Performance.getMetrics');
timeline.heapAfterBytes = await snapshot('heap-after.heapsnapshot');

const trCount = await page.locator('tr').count();
await browser.close();
if (errors.length) throw new Error('Profiler page errors: ' + errors.join(' | '));
timeline.trCount = trCount;
timeline.network = { bytesIn, requestCount };

// Extract the metrics we care about — Performance.getMetrics returns counters.
type MetricsResp = { metrics: { name: string; value: number }[] };
function asMap(metrics: MetricsResp): Record<string, number> {
  const m: Record<string, number> = {};
  for (const e of metrics.metrics) m[e.name] = e.value;
  return m;
}
const mBefore = asMap(memBefore);
const mAfter = asMap(memAfter);
const metricsDelta = {
  // bytes
  jsHeapUsedSize: mAfter.JSHeapUsedSize - mBefore.JSHeapUsedSize,
  jsHeapTotalSize: mAfter.JSHeapTotalSize - mBefore.JSHeapTotalSize,
  // counts
  domNodes: mAfter.Nodes - mBefore.Nodes,
  domListeners: mAfter.JSEventListeners - mBefore.JSEventListeners,
  layoutCount: mAfter.LayoutCount - mBefore.LayoutCount,
  recalcStyleCount: mAfter.RecalcStyleCount - mBefore.RecalcStyleCount,
  layoutDuration: mAfter.LayoutDuration - mBefore.LayoutDuration,
  recalcStyleDuration: mAfter.RecalcStyleDuration - mBefore.RecalcStyleDuration,
  scriptDuration: mAfter.ScriptDuration - mBefore.ScriptDuration,
  taskDuration: mAfter.TaskDuration - mBefore.TaskDuration,
};
timeline.metricsDelta = metricsDelta;

writeFileSync(join(outDir, 'metrics.json'), JSON.stringify(timeline, null, 2));

if (process.argv[4] === '--artifacts-json') {
  console.log(JSON.stringify({ outDir }));
} else {
  console.log(
    `[${fw}/${scenarioName}] wall=${timeline.captureWallMs}ms tr=${trCount} samples=${profile.samples.length}`,
  );
  console.log(
    `  heap delta: ${(metricsDelta.jsHeapUsedSize / 1e6).toFixed(2)}MB used (+${(metricsDelta.jsHeapTotalSize / 1e6).toFixed(2)}MB total)`,
  );
  console.log(`  DOM: +${metricsDelta.domNodes} nodes, +${metricsDelta.domListeners} listeners`);
  console.log(
    `  layout: ${metricsDelta.layoutCount} (${(metricsDelta.layoutDuration * 1000).toFixed(1)}ms), styles: ${metricsDelta.recalcStyleCount} (${(metricsDelta.recalcStyleDuration * 1000).toFixed(1)}ms)`,
  );
  console.log(
    `  script: ${(metricsDelta.scriptDuration * 1000).toFixed(1)}ms / task: ${(metricsDelta.taskDuration * 1000).toFixed(1)}ms`,
  );
  console.log(`  artifacts: ${outDir}`);
}
