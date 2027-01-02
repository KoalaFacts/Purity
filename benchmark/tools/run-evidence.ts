// SV2-015: archive the existing runner's raw samples AFTER the timed regions.
// Each record names the exact benchmark workspace lock.
import assert from 'node:assert/strict';
import { ALL_FRAMEWORKS, SCENARIOS, MEMORY_SCENARIOS } from './scenarios.ts';
import { hasContract } from './workload-contracts.ts';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';

export interface BenchRunOrder {
  phase: 'timing' | 'memory';
  scenario: string;
  operation: string;
  frameworks: string[];
}

export interface BenchError {
  phase: 'timing' | 'memory' | 'runner';
  scenario: string;
  operation: string;
  framework: string;
  message: string;
}

export interface TimingSample {
  verified: boolean;
  p95: number;
  scenario: string;
  category: string;
  op: string;
  framework: string;
  median: number;
  raw: number[];
}

export interface MemorySample {
  verified: boolean;
  scenario: string;
  category: string;
  op: string;
  framework: string;
  createKB: number;
  retainedKB: number;
  createSamplesKB: number[];
  retainedSamplesKB: number[];
}

export interface BenchRunInput {
  browserVersion: string;
  frameworks: string[];
  scenarioPages: string[];
  settings: {
    warmup: number;
    iterations: number;
    memoryIterations: number;
    dropOutliers: number;
    port: number;
  };
  /** Exact supplied environment tokens; omitted keys used the documented defaults. */
  rawSettings?: Partial<
    Record<'PORT' | 'WARMUP' | 'ITERATIONS' | 'MEM_ITERATIONS' | 'FRAMEWORKS' | 'PAGES', string>
  >;
  executionOrder: BenchRunOrder[];
  timings: TimingSample[];
  memory: MemorySample[];
  errors: BenchError[];
}

interface EvidenceProvenance {
  sourceRevision: string;
  sourceDirty: boolean;
  rootLockfileSHA256: string;
  targetMetadataSHA256: string;
  lockedVersions: Record<string, string | null>;
}

const PACKAGE_NAMES = [
  'svelte',
  'vue',
  'react',
  'react-dom',
  'playwright',
  '@sveltejs/vite-plugin-svelte',
  '@vitejs/plugin-react',
  '@vitejs/plugin-vue',
  'solid-js',
  '@solidjs/signals',
  '@solidjs/web',
  '@solidjs/vite-plugin',
  '@solidjs/compiler',
  '@purityjs/core',
  '@purityjs/vite-plugin',
  'vite-plus',
  'vite',
] as const;

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Collect actual checkout/lock identities, not the desired target manifest versions. */
export function collectBenchProvenance(
  root = resolve(import.meta.dirname, '../..'),
): EvidenceProvenance {
  const lockBytes = readFileSync(resolve(root, 'package-lock.json'));
  const lock = JSON.parse(lockBytes.toString('utf8')) as {
    packages?: Record<string, { version?: string }>;
  };
  if (!lock.packages) throw new Error('Benchmark evidence requires npm lockfile package entries');
  const lockedVersions: Record<string, string | null> = {};
  for (const name of PACKAGE_NAMES) {
    const registry =
      lock.packages[`benchmark/node_modules/${name}`]?.version ??
      lock.packages[`node_modules/${name}`]?.version;
    let workspace: string | undefined;
    if (name === '@purityjs/core') workspace = lock.packages['packages/core']?.version;
    if (name === '@purityjs/vite-plugin') {
      workspace = lock.packages['packages/vite-plugin']?.version;
    }
    lockedVersions[name] = registry ?? workspace ?? null;
  }
  const sourceRevision = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  const status = execFileSync('git', ['status', '--porcelain'], {
    cwd: root,
    encoding: 'utf8',
  });
  const sourceDirty = status.trim().length > 0;
  const targetBytes = readFileSync(resolve(root, 'benchmark/solid-v2/target.json'));
  return {
    sourceRevision,
    sourceDirty,
    rootLockfileSHA256: sha256(lockBytes),
    targetMetadataSHA256: sha256(targetBytes),
    lockedVersions,
  };
}

/**
 * Reject configurations that cannot yield a meaningful trimmed timing median.
 * A disabled memory phase (zero iterations) is not represented as measured.
 */
export function validateBenchSettings(settings: BenchRunInput['settings']): string[] {
  const invalid: string[] = [];
  if (!Number.isSafeInteger(settings.warmup) || settings.warmup < 0) {
    invalid.push('warmup must be a non-negative integer');
  }
  if (!Number.isSafeInteger(settings.dropOutliers) || settings.dropOutliers < 0) {
    invalid.push('dropOutliers must be a non-negative integer');
  }
  if (
    !Number.isSafeInteger(settings.iterations) ||
    settings.iterations <= 2 * settings.dropOutliers
  ) {
    invalid.push('iterations must be an integer greater than twice dropOutliers');
  }
  if (!Number.isSafeInteger(settings.memoryIterations) || settings.memoryIterations < 0) {
    invalid.push('memoryIterations must be a non-negative integer');
  }
  if (!Number.isSafeInteger(settings.port) || settings.port < 1 || settings.port > 65535) {
    invalid.push('port must be an integer in 1..65535');
  }
  return invalid;
}

export function median(samples: number[], drop = 0): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const values = drop ? sorted.slice(drop, -drop) : sorted;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2;
}

// Nearest rank on all samples, including both tails.
export function p95(samples: number[]): number {
  return [...samples].sort((a, b) => a - b)[Math.ceil(0.95 * samples.length) - 1] ?? Number.NaN;
}

/** Validate every selected operation/framework, not merely the absence of exceptions. */
export function validateBenchRunInput(input: BenchRunInput): string[] {
  const problems = validateBenchSettings(input.settings);
  const timingOrders = input.executionOrder.filter((order) => order.phase === 'timing');
  const memoryOrders = input.executionOrder.filter((order) => order.phase === 'memory');

  if (input.scenarioPages.length === 0 || timingOrders.length === 0) {
    problems.push('no timing scenarios were measured');
  }
  const checkSamples = (samples: number[], count: number, label: string) => {
    if (
      !Array.isArray(samples) ||
      samples.length !== count ||
      samples.some((value) => !Number.isFinite(value))
    ) {
      problems.push(`${label}: expected ${count} finite raw samples`);
    }
  };
  for (const order of input.executionOrder) {
    if (
      order.frameworks.length !== input.frameworks.length ||
      new Set(order.frameworks).size !== input.frameworks.length ||
      order.frameworks.some((framework) => !input.frameworks.includes(framework))
    ) {
      problems.push(
        `${order.phase}/${order.scenario}/${order.operation}: incomplete framework order`,
      );
    }
    for (const framework of order.frameworks) {
      const label = `${order.phase}/${order.scenario}/${order.operation}/${framework}`;
      if (order.phase === 'timing') {
        const matches = input.timings.filter(
          (row) =>
            row.scenario === order.scenario &&
            row.op === order.operation &&
            row.framework === framework,
        );
        if (matches.length !== 1) {
          problems.push(`${label}: expected exactly one timing record`);
          continue;
        }
        checkSamples(matches[0].raw, input.settings.iterations, label);
        const [row] = matches;
        if (
          !Array.isArray(row.raw) ||
          row.raw.some((value) => value < 0) ||
          row.median !== median(row.raw, input.settings.dropOutliers) ||
          row.p95 !== p95(row.raw)
        ) {
          problems.push(label + ': timing statistics disagree with raw samples');
        }
        if (!Number.isFinite(matches[0].median) || matches[0].median < 0) {
          problems.push(`${label}: missing or invalid timing median`);
        }
      } else {
        const matches = input.memory.filter(
          (row) =>
            row.scenario === order.scenario &&
            row.op === order.operation &&
            row.framework === framework,
        );
        if (matches.length !== 1) {
          problems.push(`${label}: expected exactly one memory record`);
          continue;
        }
        checkSamples(matches[0].createSamplesKB, input.settings.memoryIterations, label);
        checkSamples(matches[0].retainedSamplesKB, input.settings.memoryIterations, label);
        const [row] = matches;
        if (
          !Array.isArray(row.createSamplesKB) ||
          !Array.isArray(row.retainedSamplesKB) ||
          row.createKB !== median(row.createSamplesKB) ||
          row.retainedKB !== median(row.retainedSamplesKB)
        ) {
          problems.push(label + ': heap statistics disagree with raw samples');
        }
        if (!Number.isFinite(matches[0].createKB) || !Number.isFinite(matches[0].retainedKB)) {
          problems.push(`${label}: non-finite memory median`);
        }
      }
    }
  }

  const timingCount = timingOrders.reduce((count, order) => count + order.frameworks.length, 0);
  const memoryCount = memoryOrders.reduce((count, order) => count + order.frameworks.length, 0);
  if (timingCount !== input.timings.length) {
    problems.push('timing records do not match the selected execution order');
  }
  if (memoryCount !== input.memory.length) {
    problems.push('memory records do not match the selected execution order');
  }
  if (input.settings.memoryIterations === 0 && memoryCount > 0) {
    problems.push('memory disabled but memory measurements were recorded');
  }
  return problems;
}

export function benchmarkEnvironment(chromiumVersion: string) {
  return {
    node: process.version,
    v8: process.versions.v8,
    platform: process.platform,
    arch: process.arch,
    cpuModel: cpus()[0]?.model ?? 'unavailable',
    logicalCpus: cpus().length,
    totalMemoryBytes: totalmem(),
    chromiumVersion,
  };
}

export function createBenchReport(input: BenchRunInput, provenance: EvidenceProvenance) {
  const capturedAtUTC = new Date().toISOString();
  const validationErrors = validateBenchRunInput(input);
  return {
    schemaVersion: 3,
    capturedAtUTC,
    purpose: 'Workspace benchmark with pinned framework and build inputs',
    provenance,
    environment: benchmarkEnvironment(input.browserVersion),
    settings: input.settings,
    rawSettings: input.rawSettings ?? {},
    frameworks: input.frameworks,
    scenarioPages: input.scenarioPages,
    executionOrder: input.executionOrder,
    timings: input.timings,
    memory: input.memory,
    errors: input.errors,
    validationErrors,
    complete: input.errors.length === 0 && validationErrors.length === 0,
    memoryCoverage:
      input.settings.memoryIterations === 0
        ? 'disabled'
        : input.executionOrder.some((order) => order.phase === 'memory')
          ? input.errors.some((e) => e.phase === 'memory') || validationErrors.length
            ? 'failed'
            : 'measured'
          : 'not-selected',
    solidVersion: provenance.lockedVersions['solid-js'],
    measurementNotes: {
      timing:
        'Dispatch + microtask flush + forced layout in ms, excluding paint. P95 uses nearest rank without trimming.',
      memory: 'Raw values are usedJSHeapSize KiB deltas after forced GC, not allocation sampling.',
      comparability:
        'Verified rows passed DOM preconditions and outcomes. Other rows are diagnostic. No rankings.',
    },
  };
}

export type BenchReport = ReturnType<typeof createBenchReport>;

// Compare against the independently defined inventory. A truncated run can
// still be internally consistent if whole operations and their orders vanish.
export function validatePublicReport(value: unknown): asserts value is BenchReport {
  const report = value as BenchReport;
  assert.equal(report?.schemaVersion, 3, 'Expected benchmark evidence v3');
  assert.equal(report.complete, true);
  assert.equal(report.memoryCoverage, 'measured');
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.validationErrors, []);
  assert.deepEqual(report.frameworks, ALL_FRAMEWORKS);
  assert(
    Array.isArray(report.timings) &&
      Array.isArray(report.memory) &&
      Array.isArray(report.executionOrder),
  );
  const { settings, provenance, environment } = report;
  assert(
    settings.warmup >= 5 &&
      settings.iterations >= 20 &&
      settings.memoryIterations >= 3 &&
      settings.dropOutliers === 1,
    'Insufficient publication samples',
  );
  assert.equal(provenance.sourceDirty, false, 'A clean checkout is required');
  assert.match(provenance.sourceRevision, /^[a-f0-9]{40}$/);
  for (const hash of [provenance.rootLockfileSHA256, provenance.targetMetadataSHA256])
    assert.match(hash, /^[a-f0-9]{64}$/);
  for (const name of PACKAGE_NAMES)
    assert.match(
      provenance.lockedVersions[name]!,
      /^[0-9]+[.][0-9]+[.][0-9]+/,
      'Missing locked version for ' + name,
    );
  assert.equal(report.solidVersion, provenance.lockedVersions['solid-js']);
  assert.match(environment.chromiumVersion, /^[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+$/);
  assert.match(environment.node, /^v[0-9]+[.]/);
  for (const field of [environment.cpuModel, environment.platform, environment.arch])
    assert(typeof field === 'string' && field.trim());
  assert.equal(new Date(report.capturedAtUTC).toISOString(), report.capturedAtUTC);
  const scenarios = SCENARIOS.filter((s) => hasContract(s.page));
  assert.deepEqual(
    report.scenarioPages,
    scenarios.map((s) => s.page),
  );
  const expected = [
    ...scenarios.flatMap((s) => s.ops.map((op) => ['timing', s.page, op.name])),
    ...MEMORY_SCENARIOS.flatMap((s) => s.ops.map((op) => ['memory', s.page, op.name])),
  ];
  assert.deepEqual(
    report.executionOrder.map((o) => [o.phase, o.scenario, o.operation]),
    expected,
    'Incomplete operation inventory',
  );
  const common = ['scenario', 'category', 'op', 'framework', 'verified'];
  const timingFields = [...common, 'raw', 'median', 'p95'].sort();
  const memoryFields = [
    ...common,
    'createKB',
    'retainedKB',
    'createSamplesKB',
    'retainedSamplesKB',
  ].sort();
  for (const row of report.timings) {
    assert.equal(row.verified, true, 'Unverified timing');
    assert.deepEqual(Object.keys(row).sort(), timingFields, 'Invalid timing fields');
    assert.equal(row.category, scenarios.find((s) => s.page === row.scenario)?.category);
  }
  for (const row of report.memory) {
    assert.equal(row.verified, true, 'Unverified heap sample');
    assert.deepEqual(Object.keys(row).sort(), memoryFields, 'Invalid heap fields');
    assert.equal(row.category, 'Memory');
  }
  assert.deepEqual(
    validateBenchRunInput({ ...report, browserVersion: environment.chromiumVersion }),
    [],
  );
}

// Only the source revision that actually produced a report may stage it.
export function validateReportSource(
  report: Pick<BenchReport, 'provenance'>,
  current = collectBenchProvenance(),
) {
  assert.equal(
    report.provenance.sourceRevision,
    current.sourceRevision,
    'Mismatched benchmark revision',
  );
  assert.equal(
    report.provenance.rootLockfileSHA256,
    current.rootLockfileSHA256,
    'Mismatched benchmark lock',
  );
  assert.equal(
    report.provenance.targetMetadataSHA256,
    current.targetMetadataSHA256,
    'Mismatched benchmark target',
  );
  assert.deepEqual(
    report.provenance.lockedVersions,
    current.lockedVersions,
    'Mismatched package versions',
  );
}

export function writeBenchEvidence(
  input: BenchRunInput,
  provenance: EvidenceProvenance,
  directory: string,
): string {
  const report = createBenchReport(input, provenance);
  const { capturedAtUTC } = report;
  mkdirSync(directory, { recursive: true });
  // Exclusive creation prevents overwriting evidence from any prior run.
  const fileName = [
    capturedAtUTC.replace(/[:.]/g, '-'),
    provenance.sourceRevision.slice(0, 12),
    randomUUID(),
  ].join('-');
  const file = join(directory, `${fileName}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  return file;
}

export function persistBenchRun(
  input: BenchRunInput,
  provenance = collectBenchProvenance(),
): string {
  return writeBenchEvidence(
    input,
    provenance,
    resolve(import.meta.dirname, '../dist/benchmark-runs'),
  );
}
