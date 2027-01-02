import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import {
  collectBenchProvenance,
  createBenchReport,
  validatePublicReport,
  validateReportSource,
  median,
  p95,
  validateBenchRunInput,
  validateBenchSettings,
  writeBenchEvidence,
  type BenchRunInput,
} from './run-evidence.ts';

import { ALL_FRAMEWORKS, SCENARIOS, MEMORY_SCENARIOS } from './scenarios.ts';
import { hasContract } from './workload-contracts.ts';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

const input: BenchRunInput = {
  browserVersion: '156.0.0.0',
  frameworks: ['solid', 'purity'],
  scenarioPages: ['binding'],
  settings: {
    warmup: 1,
    iterations: 3,
    memoryIterations: 2,
    dropOutliers: 0,
    port: 4173,
  },
  executionOrder: [
    {
      phase: 'timing',
      scenario: 'binding',
      operation: 'update',
      frameworks: ['purity', 'solid'],
    },
    {
      phase: 'memory',
      scenario: 'binding',
      operation: 'create',
      frameworks: ['purity', 'solid'],
    },
  ],
  timings: [
    {
      scenario: 'binding',
      category: 'Update',
      op: 'update',
      framework: 'purity',
      verified: true,
      p95: 5,
      median: 3,
      raw: [5, 3, 2],
    },
    {
      scenario: 'binding',
      category: 'Update',
      op: 'update',
      framework: 'solid',
      verified: true,
      p95: 5,
      median: 3,
      raw: [5, 3, 2],
    },
  ],
  memory: [
    {
      scenario: 'binding',
      category: 'Memory',
      op: 'create',
      framework: 'purity',
      verified: true,
      createKB: 2,
      retainedKB: 1,
      createSamplesKB: [2.5, 1.5],
      retainedSamplesKB: [1.5, 0.5],
    },
    {
      scenario: 'binding',
      category: 'Memory',
      op: 'create',
      framework: 'solid',
      verified: true,
      createKB: 2,
      retainedKB: 1,
      createSamplesKB: [2.5, 1.5],
      retainedSamplesKB: [1.5, 0.5],
    },
  ],
  errors: [],
};
const provenance = {
  sourceRevision: 'a'.repeat(40),
  sourceDirty: false,
  rootLockfileSHA256: 'b'.repeat(64),
  targetMetadataSHA256: 'c'.repeat(64),
  lockedVersions: {
    'solid-js': '2.0.0-rc.15',
    '@solidjs/signals': '2.0.0-rc.15',
    '@solidjs/web': '2.0.0-rc.14',
    '@solidjs/vite-plugin': '3.0.0-next.50',
  },
};

describe('SV2-015 raw benchmark evidence', () => {
  it('rejects invalid or empty sampling settings instead of declaring success', () => {
    expect(validateBenchSettings({ ...input.settings, iterations: 0 })).not.toEqual([]);
    expect(validateBenchSettings({ ...input.settings, iterations: Number.NaN })).not.toEqual([]);
    const tooFew = { ...input.settings, iterations: 2, dropOutliers: 1 };
    expect(validateBenchSettings(tooFew)).not.toEqual([]);
    expect(validateBenchSettings({ ...input.settings, warmup: -1 })).not.toEqual([]);
    expect(validateBenchSettings({ ...input.settings, memoryIterations: -1 })).not.toEqual([]);
    const sample = structuredClone(input);
    sample.settings.iterations = 0;
    const dir = mkdtempSync(join(tmpdir(), 'purity-bench-evidence-'));
    temporaryDirectories.push(dir);
    const report = JSON.parse(readFileSync(writeBenchEvidence(sample, provenance, dir), 'utf8'));
    expect(report.complete).toBe(false);
    expect(report.validationErrors.length).toBeGreaterThan(0);
  });

  it('rejects missing frameworks, raw samples and non-finite medians', () => {
    const missing = structuredClone(input);
    missing.timings.pop();
    expect(validateBenchRunInput(missing).join(' ')).toContain('exactly one timing record');
    const incomplete = structuredClone(input);
    incomplete.timings[0].raw = [5];
    expect(validateBenchRunInput(incomplete).join(' ')).toContain('3 finite raw samples');
    const badMedian = structuredClone(input);
    badMedian.timings[0].median = Number.NaN;
    expect(validateBenchRunInput(badMedian).join(' ')).toContain('invalid timing median');
  });

  it('reports unavailable and partial memory as incomplete, not measured', () => {
    const unavailable = structuredClone(input);
    unavailable.memory[0].createSamplesKB = [];
    unavailable.memory[0].retainedSamplesKB = [];
    unavailable.memory[0].createKB = -1;
    unavailable.memory[0].retainedKB = -1;
    expect(validateBenchRunInput(unavailable).join(' ')).toContain('finite raw samples');

    const failed = structuredClone(input);
    failed.memory[0].retainedSamplesKB = [1.5];
    expect(validateBenchRunInput(failed).join(' ')).toContain('2 finite raw samples');

    const disabled = structuredClone(input);
    disabled.settings.memoryIterations = 0;
    disabled.executionOrder = disabled.executionOrder.filter((order) => order.phase === 'timing');
    disabled.memory = [];
    expect(validateBenchRunInput(disabled)).toEqual([]);
  });
  it('persists every raw timing, memory sample and randomized run order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'purity-bench-evidence-'));
    temporaryDirectories.push(dir);
    const file = writeBenchEvidence(input, provenance, dir);
    const report = JSON.parse(readFileSync(file, 'utf8'));
    expect(report.schemaVersion).toBe(3);
    expect(report.complete).toBe(true);
    expect(report.solidVersion).toBe(provenance.lockedVersions['solid-js']);
    expect(report.timings[0].raw).toEqual([5, 3, 2]);
    expect(report.memory[0].createSamplesKB).toEqual([2.5, 1.5]);
    expect(report.memory[0].retainedSamplesKB).toEqual([1.5, 0.5]);
    expect(report.executionOrder[0].frameworks).toEqual(['purity', 'solid']);
    expect(report.provenance.sourceRevision).toBe('a'.repeat(40));
  });

  it('keeps failed runs auditable, and never overwrites an earlier report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'purity-bench-evidence-'));
    temporaryDirectories.push(dir);
    const errorInput: BenchRunInput = {
      ...input,
      errors: [
        {
          phase: 'timing',
          scenario: 'binding',
          operation: 'update',
          framework: 'solid',
          message: 'selector missing',
        },
      ],
    };
    const first = writeBenchEvidence(errorInput, provenance, dir);
    const firstText = readFileSync(first, 'utf8');
    const second = writeBenchEvidence(errorInput, provenance, dir);
    expect(first).not.toBe(second);
    expect(readFileSync(first, 'utf8')).toBe(firstText);
    const report = JSON.parse(readFileSync(second, 'utf8'));
    expect(report.complete).toBe(false);
    expect(report.errors[0].message).toBe('selector missing');
    expect(report.measurementNotes.memory).toContain('not allocation sampling');
  });
});

// A complete synthetic inventory exercises publication only. Never write this to Pages.
function publicationFixture() {
  const fixtures = SCENARIOS.filter((s) => hasContract(s.page));
  const frameworks = [...ALL_FRAMEWORKS];
  const run: BenchRunInput = {
    browserVersion: '156.0.0.0',
    frameworks,
    scenarioPages: fixtures.map((s) => s.page),
    settings: { warmup: 5, iterations: 20, memoryIterations: 3, dropOutliers: 1, port: 4173 },
    executionOrder: [],
    timings: [],
    memory: [],
    errors: [],
  };
  for (const scene of fixtures)
    for (const op of scene.ops) {
      run.executionOrder.push({
        phase: 'timing',
        scenario: scene.page,
        operation: op.name,
        frameworks,
      });
      for (const framework of frameworks)
        run.timings.push({
          scenario: scene.page,
          category: scene.category,
          op: op.name,
          framework,
          verified: true,
          raw: Array.from({ length: 20 }, (_, i) => i),
          median: 9.5,
          p95: 18,
        });
    }
  for (const scene of MEMORY_SCENARIOS)
    for (const op of scene.ops) {
      run.executionOrder.push({
        phase: 'memory',
        scenario: scene.page,
        operation: op.name,
        frameworks,
      });
      for (const framework of frameworks)
        run.memory.push({
          scenario: scene.page,
          category: scene.category,
          op: op.name,
          framework,
          verified: true,
          createSamplesKB: [1, 2, 3],
          retainedSamplesKB: [-1, -2, -3],
          createKB: 2,
          retainedKB: -2,
        });
    }
  return createBenchReport(run, { ...collectBenchProvenance(), sourceDirty: false });
}
it('reports the nearest-rank tail before trimming and uses the symmetric median', () => {
  const raw = [...Array(18).fill(2), 100, 101];
  expect(p95(raw)).toBe(100);
  expect(median(raw, 1)).toBe(2);
  expect(raw.at(-1)).toBe(101);
});
it('publishes only the full five-framework inventory with reproducible statistics', () => {
  const report = publicationFixture();
  validatePublicReport(report);
  validateReportSource(report);
  expect(() =>
    validateReportSource(report, { ...report.provenance, sourceRevision: '0'.repeat(40) }),
  ).toThrow(/revision/);
  expect(() =>
    validateReportSource(report, {
      ...report.provenance,
      lockedVersions: { ...report.provenance.lockedVersions, react: '0.0.1' },
    }),
  ).toThrow(/package versions/);
  const corruptions: ((r: typeof report) => void)[] = [
    (r) => r.frameworks.pop(),
    (r) =>
      Object.assign(
        r.memory.find((row) => row.framework === 'react')!,
        { median: 111, p95: 222 },
      ),
    (r) => Object.assign(r.memory[0], { median: 111 }),
    (r) => Object.assign(r.timings[0], { retainedKB: 55, createKB: 88 }),
    (r) => {
      r.timings[0].category = 'Memory';
    },
    (r) => {
      r.timings[0].verified = false;
    },
    (r) => {
      r.timings[0].median = 0;
    },
    (r) => {
      r.timings[0].p95 = 0;
    },
    (r) => {
      r.timings[0].raw[0] = -0.1;
    },
    (r) => {
      r.timings[0].raw[0] = Number.NaN;
    },
    (r) => {
      r.memory[0].retainedKB = 2;
    },
    (r) => {
      r.provenance.sourceDirty = true;
    },
    (r) => {
      delete r.provenance.lockedVersions.react;
    },
    (r) => {
      r.settings.warmup = 0;
    },
    (r) => {
      r.executionOrder.shift();
      r.timings.splice(0, 5);
    },
    (r) => {
      r.executionOrder.pop();
      r.memory.splice(-5);
    },
    (r) => {
      r.timings[0] = r.timings[1];
    },
    (r) => {
      r.schemaVersion = 2;
    },
  ];
  for (const mutate of corruptions) {
    const copy = structuredClone(report);
    mutate(copy);
    expect(() => validatePublicReport(copy), String(mutate)).toThrow();
  }
});
