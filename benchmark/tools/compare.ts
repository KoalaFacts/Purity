// Run a scenario across all five frameworks and emit a side-by-side comparison
// across CPU buckets, memory delta, DOM ops, and key counters.
//
// Usage: node tools/compare.ts <scenario>
//
// Runs profile.ts sequentially for purity, solid, svelte, vue, react, then prints a
// Markdown table.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ALL_FRAMEWORKS as FRAMEWORKS } from './scenarios.ts';
const __dirname = dirname(fileURLToPath(import.meta.url));
type Framework = (typeof FRAMEWORKS)[number];

const scenario = process.argv[2];
if (!scenario) {
  console.error('Usage: node tools/compare.ts <scenario>');
  process.exit(1);
}

interface CpuProfileSlim {
  nodes: { id: number; callFrame: { functionName: string } }[];
  samples: number[];
  timeDeltas: number[];
}
interface Metrics {
  framework: string;
  scenario: string;
  captureWallMs: number;
  trCount: number;
  network: { bytesIn: number; requestCount: number };
  metricsDelta: {
    jsHeapUsedSize: number;
    jsHeapTotalSize: number;
    domNodes: number;
    domListeners: number;
    layoutCount: number;
    recalcStyleCount: number;
    layoutDuration: number;
    recalcStyleDuration: number;
    scriptDuration: number;
    taskDuration: number;
  };
}
interface Result {
  wall: number;
  samples: number;
  jsUser: number;
  domOps: number;
  gc: number;
  program: number;
  idle: number;
  heapUsedMB: number;
  heapTotalMB: number;
  domNodes: number;
  listeners: number;
  layoutCount: number;
  layoutMs: number;
  styleMs: number;
  scriptMs: number;
  networkKB: number;
}

const NATIVE = new Set([
  'cloneNode',
  'appendChild',
  'replaceWith',
  'insertBefore',
  'removeChild',
  'createTextNode',
  'createElement',
  'setAttribute',
  'getAttribute',
  'querySelector',
  'addEventListener',
  'removeEventListener',
]);

const results: Partial<Record<Framework, Result>> = {};
for (const fw of FRAMEWORKS) {
  process.stdout.write(`profiling ${fw}/${scenario}... `);
  const r = spawnSync(
    process.execPath,
    ['--conditions=development', join(__dirname, 'profile.ts'), fw, scenario, '--artifacts-json'],
    { encoding: 'utf8' },
  );
  if (r.error) throw r.error;
  if (r.status !== 0)
    throw new Error('Profiler failed for ' + fw + '/' + scenario + '\n' + (r.stderr || r.stdout));
  // Consume only the capture returned by this child, never a previous run.
  const { outDir } = JSON.parse(r.stdout);
  const meta: Metrics = JSON.parse(readFileSync(join(outDir, 'metrics.json'), 'utf8'));
  assert.equal(meta.framework, fw);
  assert.equal(meta.scenario, scenario);
  const profile: CpuProfileSlim = JSON.parse(readFileSync(join(outDir, 'cpu.cpuprofile'), 'utf8'));

  const selfUs = new Map<number, number>();
  for (let i = 0; i < profile.samples.length; i++) {
    const id = profile.samples[i];
    selfUs.set(id, (selfUs.get(id) || 0) + (profile.timeDeltas[i] || 0));
  }
  let jsUser = 0,
    domOps = 0,
    gc = 0,
    prog = 0,
    idle = 0;
  for (const n of profile.nodes) {
    const s = selfUs.get(n.id) || 0;
    const name = n.callFrame.functionName || '(anon)';
    if (name === '(program)') prog += s;
    else if (name === '(garbage collector)') gc += s;
    else if (name === '(idle)') idle += s;
    else if (NATIVE.has(name)) domOps += s;
    else jsUser += s;
  }

  results[fw] = {
    wall: meta.captureWallMs,
    samples: profile.samples.length,
    jsUser: jsUser / 1000,
    domOps: domOps / 1000,
    gc: gc / 1000,
    program: prog / 1000,
    idle: idle / 1000,
    heapUsedMB: meta.metricsDelta.jsHeapUsedSize / 1e6,
    heapTotalMB: meta.metricsDelta.jsHeapTotalSize / 1e6,
    domNodes: meta.metricsDelta.domNodes,
    listeners: meta.metricsDelta.domListeners,
    layoutCount: meta.metricsDelta.layoutCount,
    layoutMs: meta.metricsDelta.layoutDuration * 1000,
    styleMs: meta.metricsDelta.recalcStyleDuration * 1000,
    scriptMs: meta.metricsDelta.scriptDuration * 1000,
    networkKB: meta.network.bytesIn / 1024,
  };
  console.log(`done (wall=${meta.captureWallMs}ms)`);
}

// ---- print Markdown table ----------------------------------------------
console.log('');
console.log(`# Instrumented profiles for ${scenario}`);
console.log('');

function row(label: string, key: keyof Result, fmt: (v: number) => string = (v) => v.toFixed(1)) {
  let s = `| ${label} `;
  for (const fw of FRAMEWORKS) {
    const v = results[fw]?.[key];
    s += `| ${v == null ? '—' : fmt(v as number)} `;
  }
  return `${s}|`;
}

console.log('|  | ' + FRAMEWORKS.join(' | ') + ' |');
console.log('|---|' + '---|'.repeat(FRAMEWORKS.length));
console.log(row('wall (ms)', 'wall', (v) => v.toFixed(0)));
console.log(row('jsUser self (ms)', 'jsUser'));
console.log(row('domOps native (ms)', 'domOps'));
console.log(row('gc (ms)', 'gc'));
console.log(row('(program) (ms)', 'program'));
console.log(row('script duration (ms)', 'scriptMs'));
console.log(row('layout (ms)', 'layoutMs'));
console.log(row('style recalc (ms)', 'styleMs'));
console.log(row('layout count', 'layoutCount', (v) => `${v}`));
console.log(row('heap used Δ (MB)', 'heapUsedMB', (v) => v.toFixed(2)));
console.log(row('heap total Δ (MB)', 'heapTotalMB', (v) => v.toFixed(2)));
console.log(row('DOM nodes Δ', 'domNodes', (v) => `${v}`));
console.log(row('listeners Δ', 'listeners', (v) => `${v}`));
console.log(row('network KiB', 'networkKB'));
