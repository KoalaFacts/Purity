import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import currentBudgets from '../bundle-size/budgets-v4.json' with { type: 'json' };
import clientBudgets from '../bundle-size/budgets.json' with { type: 'json' };
import frozenV7Budgets22 from '../bundle-size/evidence/2026-11-06-v7-22-packages/budgets.json' with { type: 'json' };
import historicalV5 from '../bundle-size/evidence/2026-10-30-architecture-redesign/before.json' with { type: 'json' };
import historicalV7 from '../bundle-size/evidence/2026-10-30-architecture-redesign/budget-baseline.json' with { type: 'json' };
import budgets from '../bundle-size/budgets-v3.json' with { type: 'json' };
import { expect, it } from 'vite-plus/test';
import { compareSizeReports } from '../bundle-size/compare-reports.ts';

function examples() {
  const base = {
    revision: 'a'.repeat(40),
    dirty: false,
    schemaVersion: 3,
    node: '24.21.0',
    zlib: 'fixed',
    brotli: 'fixed',
    versions: { core: '0.5.0', ssr: '0.5.0', plugin: '0.5.0', vite: '1.3.0', parser: '0.154.0' },
    fixtureHashes: Object.fromEntries(
      [
        'counter.ts',
        'controls.ts',
        'controls-view.ts',
        'form.ts',
        'hydration.ts',
        'resource.ts',
        'controls-server.ts',
      ].map((name) => [name, 'a'.repeat(64)]),
    ),
    settings: {
      target: 'es2022',
      brotliQuality: 11,
      gzipLevel: 9,
      minify: true,
      perFileCompression: true,
    },
    scope: 'complete application JS payload',
    budgets: structuredClone(budgets),
    packages: [
      {
        entry: 'core-all',
        functionConstructorCalls: 1,
        rawBytes: 200,
        gzipBytes: 100,
        brotliBytes: 80,
      },
      {
        entry: 'core-actions',
        functionConstructorCalls: 0,
        rawBytes: 100,
        gzipBytes: 50,
        brotliBytes: 40,
      },
    ],
    measurements: [
      {
        profile: 'controls-runtime',
        rawBytes: 1200,
        gzipBytes: 600,
        brotliBytes: 500,
        functionConstructorCalls: 1,
        chunks: [
          { file: 'entry.js', rawBytes: 700, gzipBytes: 350, brotliBytes: 300 },
          { file: 'lazy.js', rawBytes: 500, gzipBytes: 250, brotliBytes: 200 },
        ],
      },
    ],
  };
  // Synthetic bytes, but a complete v3 producer inventory; no partial-report mode.
  for (const entry of Object.keys(base.budgets.packages)) {
    if (!base.packages.some((row) => row.entry === entry))
      base.packages.push({
        entry,
        functionConstructorCalls: 0,
        rawBytes: 100,
        gzipBytes: 50,
        brotliBytes: 40,
      });
  }
  for (const profile of Object.keys(base.budgets.fixtures)) {
    if (!base.measurements.some((row) => row.profile === profile))
      base.measurements.push({
        profile,
        rawBytes: 100,
        gzipBytes: 50,
        brotliBytes: 40,
        functionConstructorCalls: profile.endsWith('-aot') ? 0 : 1,
        chunks: [{ file: 'entry.js', rawBytes: 100, gzipBytes: 50, brotliBytes: 40 }],
      });
  }
  const next = structuredClone(base);
  next.revision = 'b'.repeat(40);
  next.packages[0].brotliBytes -= 8;
  next.measurements[0].brotliBytes += 15;
  next.measurements[0].chunks[1].brotliBytes += 15;
  return { base, next };
}

function expandedExamples() {
  const { base, next } = examples();
  for (const report of [base, next]) {
    report.schemaVersion = 4;
    report.budgets = structuredClone(currentBudgets);
    report.fixtureHashes['counter-client.ts'] = 'a'.repeat(64);
    for (const entry of Object.keys(report.budgets.packages)) {
      if (!report.packages.some((row) => row.entry === entry)) {
        report.packages.push({
          entry,
          functionConstructorCalls: 1,
          rawBytes: 100,
          gzipBytes: 50,
          brotliBytes: 40,
        });
      }
    }
    for (const profile of Object.keys(report.budgets.fixtures)) {
      if (!report.measurements.some((row) => row.profile === profile)) {
        report.measurements.push({
          profile,
          rawBytes: 100,
          gzipBytes: 50,
          brotliBytes: 40,
          functionConstructorCalls: profile.endsWith('-aot') ? 0 : 1,
          chunks: [{ file: 'entry.js', rawBytes: 100, gzipBytes: 50, brotliBytes: 40 }],
        });
      }
    }
  }
  return { base, next };
}

it('accepts complete v4 reports and refuses omissions of newly introduced entries', () => {
  const { base } = expandedExamples();
  const result = compareSizeReports(base, structuredClone(base));
  expect(result.packages).toHaveLength(14);
  expect(result.apps).toHaveLength(12);
  const missing = structuredClone(base);
  missing.packages = missing.packages.filter((row) => row.entry !== 'core-jit-client');
  expect(() => compareSizeReports(base, missing)).toThrow(/Incomplete v4 coverage/);
});

it('keeps historical v3 evidence valid but rejects cross-schema comparisons', () => {
  const { base: legacy } = examples();
  const { base: current } = expandedExamples();
  expect(compareSizeReports(legacy, structuredClone(legacy)).packages).toHaveLength(13);
  expect(() => compareSizeReports(legacy, current)).toThrow(/INCOMPARABLE: changed schemaVersion/);
});

it('SV2-015: full core reduction does not mask an application and lazy-chunk regression', () => {
  const { base, next } = examples();
  const result = compareSizeReports(base, next);
  expect(result.packages.find((entry) => entry.name === 'core-all')?.brotli).toBe(-8);
  expect(result.appGrowth.map((entry) => entry.name)).toEqual(['controls-runtime']);
  expect(result.apps[0].brotli).toBe(15);
  expect(result.apps[0].chunks?.map((chunk) => chunk.brotli)).toEqual([0, 15]);
  expect(result.budgetViolations).toHaveLength(0);
});

it.each(['rawBytes', 'gzipBytes'] as const)(
  'SV2-015: detects %s growth even when Brotli decreases',
  (metric) => {
    for (const { base, next } of [examples(), expandedExamples()]) {
      const before = base.measurements[0];
      const after = next.measurements[0];
      after.brotliBytes = before.brotliBytes - 1;
      after.chunks[1].brotliBytes = before.chunks[1].brotliBytes - 1;
      after[metric] = before[metric] + 1;
      after.chunks[1][metric] = before.chunks[1][metric] + 1;
      const result = compareSizeReports(base, next);
      expect(result.apps[0].brotli).toBe(-1);
      expect(result.appGrowth.map((entry) => entry.name)).toContain('controls-runtime');
    }
  },
);

it('SV2-015: reports package gzip growth despite lower Brotli', () => {
  const { base, next } = examples();
  next.packages[0].gzipBytes = base.packages[0].gzipBytes + 1;
  const result = compareSizeReports(base, next);
  expect(result.packages[0].brotli).toBe(-8);
  expect(result.packageGrowth.map((entry) => entry.name)).toContain('core-all');
});

it('SV2-015: rejects nonmatching inputs rather than presenting a false size delta', () => {
  const { base, next } = examples();
  next.fixtureHashes['controls.ts'] = 'b'.repeat(64);
  expect(() => compareSizeReports(base, next)).toThrow(/INCOMPARABLE: changed fixtureHashes/);
  next.fixtureHashes['controls.ts'] = 'a'.repeat(64);
  next.node = '22.16.0';
  expect(() => compareSizeReports(base, next)).toThrow(/INCOMPARABLE: changed node/);
});

it('SV2-015: reports renamed or missing JS chunks, but rejects incomplete byte accounting', () => {
  const { base, next } = examples();
  next.measurements[0].chunks[1].file = 'silently-renamed.js';
  const moved = compareSizeReports(base, next).apps[0].chunks;
  expect(moved?.filter((chunk) => chunk.chunkState === 'removed')).toHaveLength(1);
  expect(moved?.filter((chunk) => chunk.chunkState === 'added')).toHaveLength(1);
  next.measurements[0].chunks[1].file = 'lazy.js';
  next.measurements[0].chunks[0].gzipBytes += 1;
  expect(() => compareSizeReports(base, next)).toThrow(/Unaccounted JS chunk bytes/);
  next.measurements[0].chunks.length = 0;
  expect(() => compareSizeReports(base, next)).toThrow(/Missing full JS chunk inventory/);
});

it('SV2-015: matches generated content-hash filenames by logical chunk identity', () => {
  const { base, next } = examples();
  base.measurements[0].chunks[1].file = 'lazy-AbCd1234.js';
  next.measurements[0].chunks[1].file = 'lazy-EfGh5678.js';
  const lazy = compareSizeReports(base, next).apps[0].chunks?.find(
    (chunk) => chunk.name === 'lazy.js',
  );
  expect(lazy?.chunkState).toBe('matched');
  expect(lazy?.brotli).toBe(15);
  expect(lazy?.previousFilename).toBe('lazy-AbCd1234.js');
  expect(lazy?.candidateFilename).toBe('lazy-EfGh5678.js');
});

it('SV2-015: rejects equally missing required metadata on both archives', () => {
  const { base, next } = examples();
  delete (base as Partial<typeof base>).fixtureHashes;
  delete (next as Partial<typeof next>).fixtureHashes;
  expect(() => compareSizeReports(base, next)).toThrow(/Missing fixtureHashes/);
});

it('SV2-015: individual JS chunk growth is visible even if the app total is unchanged', () => {
  const { base, next } = examples();
  next.measurements[0].brotliBytes = base.measurements[0].brotliBytes;
  next.measurements[0].chunks[0].brotliBytes -= 15;
  const result = compareSizeReports(base, next);
  expect(result.apps[0].brotli).toBe(0);
  expect(result.apps[0].chunks?.find((chunk) => chunk.name === 'lazy.js')?.brotli).toBe(15);
});

it.each(['rawBytes', 'gzipBytes', 'brotliBytes'] as const)(
  'SV2-015: catches compensated %s growth in a required JS chunk',
  (metric) => {
    for (const { base } of [examples(), expandedExamples()]) {
      const next = structuredClone(base);
      next.measurements[0].chunks[0][metric] -= 1;
      next.measurements[0].chunks[1][metric] += 1;
      const result = compareSizeReports(base, next);
      expect(result.appGrowth).toHaveLength(0);
      expect(result.chunkGrowth.map((chunk) => chunk.name)).toEqual(['controls-runtime/lazy.js']);
    }
  },
);

it('SV2-015: identifies a newly emitted JS chunk even when total bytes are unchanged', () => {
  const { base } = examples();
  const next = structuredClone(base);
  for (const metric of ['rawBytes', 'gzipBytes', 'brotliBytes'] as const) {
    next.measurements[0].chunks[0][metric] -= 1;
  }
  next.measurements[0].chunks.push({
    file: 'added.js',
    rawBytes: 1,
    gzipBytes: 1,
    brotliBytes: 1,
  });
  const result = compareSizeReports(base, next);
  expect(result.appGrowth).toHaveLength(0);
  expect(result.chunkGrowth.map((chunk) => chunk.name)).toEqual(['controls-runtime/added.js']);
  expect(result.chunkGrowth[0]?.chunkState).toBe('added');
});

it('SV2-015: detects duplicate profile, dirty run and original package budget exceedance', () => {
  const { base, next } = examples();
  next.measurements.push(structuredClone(next.measurements[0]));
  expect(() => compareSizeReports(base, next)).toThrow(/Duplicate entry\/profile/);
  next.measurements.pop();
  next.dirty = true;
  expect(() => compareSizeReports(base, next)).toThrow(/Dirty build/);
  next.dirty = false;
  next.packages[0].brotliBytes = 40705;
  expect(compareSizeReports(base, next).budgetViolations.map((entry) => entry.name)).toEqual([
    'core-all',
  ]);
  next.packages[0].brotliBytes = 72;
  next.budgets.packages['core-all'].brotliBytes = 40705;
  expect(() => compareSizeReports(base, next)).toThrow(/Original Brotli budget missing or changed/);
});

// These corruptions used to compare equal and make the CLI claim complete evidence.
it.each([
  [
    'schema',
    (r) => {
      r.schemaVersion = 999;
    },
  ],
  [
    'brotli setting',
    (r) => {
      delete r.settings.brotliQuality;
    },
  ],
  [
    'Vite version',
    (r) => {
      delete r.versions.vite;
    },
  ],
  [
    'parser version',
    (r) => {
      delete r.versions.parser;
    },
  ],
  [
    'empty version',
    (r) => {
      r.versions.ssr = '';
    },
  ],
  [
    'package coverage',
    (r) => {
      r.packages = r.packages.filter((x) => x.entry !== 'core-signals');
    },
  ],
  [
    'application coverage',
    (r) => {
      r.measurements = r.measurements.filter((x) => x.profile !== 'resource-aot');
    },
  ],
  [
    'fixture coverage',
    (r) => {
      delete r.fixtureHashes['controls-server.ts'];
    },
  ],
  [
    'fixture hash',
    (r) => {
      r.fixtureHashes['controls.ts'] = 'not-a-sha256';
    },
  ],
  [
    'package budget',
    (r) => {
      delete r.budgets.packages['core-signals'];
    },
  ],
  [
    'fixture Function budget',
    (r) => {
      delete r.budgets.fixtures['resource-aot'].functionConstructorCalls;
    },
  ],
  [
    'Function evidence',
    (r) => {
      delete r.measurements[0].functionConstructorCalls;
    },
  ],
  [
    'negative Function evidence',
    (r) => {
      r.measurements[0].functionConstructorCalls = -1;
    },
  ],
] as Array<[string, (report: any) => void]>)(
  'rejects equally incomplete v3 reports: %s',
  (_name, corrupt) => {
    const { base } = examples();
    corrupt(base);
    expect(() => compareSizeReports(base, structuredClone(base))).toThrow();
  },
);

it('accepts complete v3 controls and rejects a missing entry on either side', () => {
  const { base } = examples();
  const result = compareSizeReports(base, structuredClone(base));
  expect(result.packages).toHaveLength(13);
  expect(result.apps).toHaveLength(10);
  const broken = structuredClone(base);
  broken.packages = broken.packages.filter((row) => row.entry !== 'core-signals');
  expect(() => compareSizeReports(base, broken)).toThrow();
  expect(() => compareSizeReports(broken, base)).toThrow();
});

it.each(['missing', 'negative'] as const)(
  'rejects equally %s package Function evidence',
  (mode) => {
    const { base } = examples();
    if (mode === 'missing')
      delete (base.packages[0] as Partial<(typeof base.packages)[number]>).functionConstructorCalls;
    else base.packages[0].functionConstructorCalls = -1;
    expect(() => compareSizeReports(base, structuredClone(base))).toThrow(
      /Function constructor evidence/,
    );
  },
);

function clientExamples() {
  const { base, next } = expandedExamples();
  for (const report of [base, next]) {
    report.schemaVersion = 5;
    report.budgets = structuredClone(historicalV5.budgets);
    for (const name of ['counter', 'counter-client', 'controls', 'form', 'resource']) {
      report.measurements.push({
        profile: name + '-csr-aot',
        rawBytes: 100,
        gzipBytes: 50,
        brotliBytes: 40,
        functionConstructorCalls: 0,
        chunks: [{ file: 'entry.js', rawBytes: 100, gzipBytes: 50, brotliBytes: 40 }],
      });
    }
    for (const row of report.measurements)
      Object.assign(row, {
        compilation: row.profile.endsWith('-csr-aot')
          ? 'client'
          : row.profile.endsWith('-aot')
            ? 'hydrate'
            : 'jit',
      });
  }
  return { base, next };
}

function splitPackageExamples() {
  const { base, next } = clientExamples();
  for (const report of [base, next]) {
    Object.assign(report, {
      schemaVersion: 7,
      budgets: structuredClone(historicalV7.budgets),
      versions: {
        ...report.versions,
        compiler: '0.5.0',
        signals: '0.5.0',
        router: '0.5.0',
        platform: '0.5.0',
      },
      packages: Object.keys(historicalV7.budgets.packages).map((entry) => ({
        entry,
        functionConstructorCalls: 0,
        rawBytes: 100,
        gzipBytes: 50,
        brotliBytes: 40,
      })),
    });
    Object.assign(report.fixtureHashes, { 'core-all.ts': 'a'.repeat(64) });
  }
  return { base, next };
}

it('compares complete schema 7 package reports and rejects omitted entries or versions', () => {
  const { base } = splitPackageExamples();
  expect(compareSizeReports(base, structuredClone(base)).packages).toHaveLength(21);
  const missingEntry = structuredClone(base);
  missingEntry.packages = missingEntry.packages.filter((row) => row.entry !== 'core-virtual');
  expect(() => compareSizeReports(missingEntry, structuredClone(missingEntry))).toThrow(
    /Incomplete v7 coverage/,
  );
  const missingVersion = structuredClone(base);
  delete (missingVersion.versions as Record<string, string>).platform;
  expect(() => compareSizeReports(missingVersion, structuredClone(missingVersion))).toThrow(
    /Incomplete v7 coverage/,
  );
});

it('rejects comparisons between historical v5 and split-package v7 scopes', () => {
  const { base: old } = clientExamples();
  const { base: current } = splitPackageExamples();
  expect(() => compareSizeReports(old, current)).toThrow(/INCOMPARABLE: changed schemaVersion/);
});

it('validates historical v7 reports independently of current package budgets', () => {
  const { base } = splitPackageExamples();
  const original = clientBudgets.packages.core.gzipBytes;
  clientBudgets.packages.core.gzipBytes = original + 128;
  try {
    expect(() => compareSizeReports(base, structuredClone(base))).not.toThrow();
  } finally {
    clientBudgets.packages.core.gzipBytes = original;
  }
  const tampered = structuredClone(base);
  tampered.budgets.packages.core.gzipBytes++;
  expect(() => compareSizeReports(tampered, structuredClone(tampered))).toThrow(
    /Missing or changed v7 budgets/,
  );
});

it('validates historical v5 reports independently of current package budgets', () => {
  const { base } = clientExamples();
  const original = clientBudgets.packages.core.gzipBytes;
  clientBudgets.packages.core.gzipBytes = original + 128;
  try {
    expect(() => compareSizeReports(base, structuredClone(base))).not.toThrow();
  } finally {
    clientBudgets.packages.core.gzipBytes = original;
  }
});

it('requires all 17 v5 application profiles with explicit compilation modes', () => {
  const { base } = clientExamples();
  expect(compareSizeReports(base, structuredClone(base)).apps).toHaveLength(17);
  const missing = structuredClone(base);
  missing.measurements = missing.measurements.filter((row) => row.profile !== 'form-csr-aot');
  expect(() => compareSizeReports(missing, structuredClone(missing))).toThrow(
    /Incomplete v5 coverage/,
  );
  const wrongMode = structuredClone(base);
  Object.assign(
    wrongMode.measurements.find((row) => row.profile === 'form-csr-aot')!,
    { compilation: 'hydrate' },
  );
  expect(() => compareSizeReports(wrongMode, structuredClone(wrongMode))).toThrow(
    /compilation mode/,
  );
});

it('keeps client mode and historical full-hydration evidence distinct', () => {
  const { base: old } = expandedExamples();
  const { base: current } = clientExamples();
  expect(() => compareSizeReports(old, current)).toThrow(/INCOMPARABLE: changed schemaVersion/);
});

it.each(['rawBytes', 'gzipBytes', 'brotliBytes'] as const)(
  'reports client-only full-app and chunk %s growth',
  (metric) => {
    const { base } = clientExamples();
    const next = structuredClone(base);
    const app = next.measurements.find((row) => row.profile === 'controls-csr-aot')!;
    app[metric]++;
    app.chunks[0][metric]++;
    const result = compareSizeReports(base, next);
    expect(result.appGrowth.map((row) => row.name)).toContain('controls-csr-aot');
    expect(result.chunkGrowth.map((row) => row.name)).toContain('controls-csr-aot/entry.js');
  },
);

// Synthetic contract fixtures, not production measurements. Exercise the whole CLI.
function currentSplitExample() {
  const { base } = splitPackageExamples();
  const current = { ...base, budgets: structuredClone(frozenV7Budgets22) };
  current.packages.push({
    entry: 'core-forms-lifecycle',
    functionConstructorCalls: 0,
    rawBytes: 100,
    gzipBytes: 50,
    brotliBytes: 40,
  });
  return current;
}

function latestSplitExample() {
  const current = currentSplitExample();
  const latest = {
    ...current,
    budgets: {
      ...structuredClone(frozenV7Budgets22),
      packages: {
        ...structuredClone(frozenV7Budgets22.packages),
        'core-async': { gzipBytes: 640, brotliBytes: 576 },
      },
    },
  };
  latest.packages.push({
    entry: 'core-async',
    functionConstructorCalls: 0,
    rawBytes: 100,
    gzipBytes: 50,
    brotliBytes: 40,
  });
  return latest;
}

// Exercise post-23-entry schemas from immutable contracts, not mutable budgets.json.
function extendedSplitExamples() {
  let prior = latestSplitExample();
  const additions = [
    ['core-store', 1024, 960],
    ['core-boundary', 1344, 1216],
    ['core-loading', 1472, 1344],
    ['core-transaction', 768, 704],
    ['core-owner', 576, 512],
    ['ssr-concurrency', 448, 384],
    ['core-from', 320, 256],
  ] as const;
  return additions.map(([entry, gzipBytes, brotliBytes]) => {
    const next = structuredClone(prior);
    Object.assign(next.budgets.packages, { [entry]: { gzipBytes, brotliBytes } });
    next.packages.push({
      entry,
      functionConstructorCalls: 0,
      rawBytes: 100,
      gzipBytes: 50,
      brotliBytes: 40,
    });
    prior = next;
    return next;
  });
}

function storeSlice2Example() {
  const next = structuredClone(extendedSplitExamples().at(-1)!);
  next.budgets.packages['core-store'] = { gzipBytes: 1920, brotliBytes: 1792 };
  return next;
}

function boundarySlice2Example() {
  const next = structuredClone(storeSlice2Example());
  next.budgets.packages['core-boundary'] = { gzipBytes: 2048, brotliBytes: 1856 };
  return next;
}

function loadingSlice23Example() {
  const next = structuredClone(boundarySlice2Example());
  next.budgets.packages['core-loading'] = { gzipBytes: 2624, brotliBytes: 2368 };
  return next;
}

function asyncSlice3Example() {
  const next = structuredClone(loadingSlice23Example());
  next.budgets.packages['core-async'] = { gzipBytes: 768, brotliBytes: 640 };
  return next;
}

function transactionSlice3Example() {
  const next = structuredClone(asyncSlice3Example());
  next.budgets.packages['core-transaction'] = { gzipBytes: 2112, brotliBytes: 1920 };
  return next;
}

function ssrSlice2Example() {
  const next = structuredClone(transactionSlice3Example());
  next.budgets.packages.ssr = { gzipBytes: 10240, brotliBytes: 9280 };
  return next;
}

function streamingEntryExample() {
  const next = structuredClone(ssrSlice2Example());
  Object.assign(next.budgets.packages, {
    'platform-streaming': { gzipBytes: 2368, brotliBytes: 2112 },
  });
  next.packages.push({
    entry: 'platform-streaming',
    functionConstructorCalls: 0,
    rawBytes: 100,
    gzipBytes: 50,
    brotliBytes: 40,
  });
  return next;
}

function scalarCounterExample() {
  const next = streamingEntryExample();
  for (const name of ['counter-csr-aot', 'counter-client-csr-aot'] as const) {
    Object.assign(next.budgets.fixtures[name], { gzipBytes: 2432, brotliBytes: 2176 });
  }
  return next;
}

function approvedV7Examples() {
  return [
    splitPackageExamples().base,
    currentSplitExample(),
    latestSplitExample(),
    ...extendedSplitExamples(),
    storeSlice2Example(),
    boundarySlice2Example(),
    loadingSlice23Example(),
    asyncSlice3Example(),
    transactionSlice3Example(),
    ssrSlice2Example(),
    streamingEntryExample(),
    scalarCounterExample(),
  ];
}

function compareCLI(base: unknown, candidate: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'purity-size-contract-'));
  try {
    const paths = ['base', 'candidate'].map((name, index) => {
      const path = join(dir, name + '.json');
      writeFileSync(path, JSON.stringify(index === 0 ? base : candidate));
      return path;
    });
    return spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, '../bundle-size/compare-reports.ts'),
        ...paths,
        '--reject-app-growth',
      ],
      { encoding: 'utf8' },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it('CLI pairs frozen 21 through 31 entry inventories with their exact v7 budgets', () => {
  const approved = approvedV7Examples();
  for (const base of approved) {
    const result = compareCLI(base, base);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Application payload regressions: 0 / 17');
  }
  for (let i = 1; i < approved.length; i++) {
    const older = approved[i - 1];
    const newer = approved[i];
    const result = compareCLI(older, newer);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('INCOMPARABLE: changed budgets');
  }
}, 240_000);

it('pins current 31-entry budgets independently of historical budget contracts', () => {
  const baseline = approvedV7Examples().at(-1)!;
  expect(Object.keys(clientBudgets.packages)).toHaveLength(31);
  expect(clientBudgets).toEqual(baseline.budgets);
  expect(compareSizeReports(baseline, structuredClone(baseline)).packages).toHaveLength(31);

  for (const name of ['counter-csr-aot', 'counter-client-csr-aot'] as const) {
    const altered = scalarCounterExample();
    Object.assign(altered.budgets.fixtures[name], { gzipBytes: 2433 });
    expect(() => compareSizeReports(altered, structuredClone(altered))).toThrow(
      /Missing or changed v7 budgets/,
    );
  }

  const tampered = latestSplitExample();
  tampered.budgets.packages['core-async'].brotliBytes++;
  expect(() => compareSizeReports(tampered, structuredClone(tampered))).toThrow(
    /Missing or changed v7 budgets/,
  );
  const missing = latestSplitExample();
  missing.packages = missing.packages.filter((row) => row.entry !== 'core-async');
  expect(() => compareSizeReports(missing, structuredClone(missing))).toThrow(
    /Incomplete v7 coverage/,
  );
});

it('rejects missing and budget-tampered entries for every additional v7 schema', () => {
  for (const current of [
    ...extendedSplitExamples(),
    storeSlice2Example(),
    boundarySlice2Example(),
    loadingSlice23Example(),
    asyncSlice3Example(),
    transactionSlice3Example(),
    streamingEntryExample(),
    scalarCounterExample(),
  ]) {
    const missing = structuredClone(current);
    missing.packages.pop();
    expect(() => compareSizeReports(missing, structuredClone(missing))).toThrow(
      /Incomplete v7 coverage/,
    );
    const altered = structuredClone(current);
    const entry = current.packages.at(-1)!.entry;
    const packageBudgets = altered.budgets.packages as Record<
      string,
      { gzipBytes: number; brotliBytes: number }
    >;
    packageBudgets[entry].brotliBytes++;
    expect(() => compareSizeReports(altered, structuredClone(altered))).toThrow(
      /Missing or changed v7 budgets/,
    );
  }
  const tamperedStore = storeSlice2Example();
  tamperedStore.budgets.packages['core-store'].brotliBytes++;
  expect(() => compareSizeReports(tamperedStore, structuredClone(tamperedStore))).toThrow(
    /Missing or changed v7 budgets/,
  );
  const missingStore = storeSlice2Example();
  missingStore.packages = missingStore.packages.filter((row) => row.entry !== 'core-store');
  expect(() => compareSizeReports(missingStore, structuredClone(missingStore))).toThrow(
    /Incomplete v7 coverage/,
  );
  const tamperedBoundary = boundarySlice2Example();
  tamperedBoundary.budgets.packages['core-boundary'].brotliBytes++;
  expect(() => compareSizeReports(tamperedBoundary, structuredClone(tamperedBoundary))).toThrow(
    /Missing or changed v7 budgets/,
  );
  const missingBoundary = boundarySlice2Example();
  missingBoundary.packages = missingBoundary.packages.filter(
    (row) => row.entry !== 'core-boundary',
  );
  expect(() => compareSizeReports(missingBoundary, structuredClone(missingBoundary))).toThrow(
    /Incomplete v7 coverage/,
  );
  const tamperedLoading = loadingSlice23Example();
  tamperedLoading.budgets.packages['core-loading'].brotliBytes++;
  expect(() => compareSizeReports(tamperedLoading, structuredClone(tamperedLoading))).toThrow(
    /Missing or changed v7 budgets/,
  );
  const missingLoading = loadingSlice23Example();
  missingLoading.packages = missingLoading.packages.filter((row) => row.entry !== 'core-loading');
  expect(() => compareSizeReports(missingLoading, structuredClone(missingLoading))).toThrow(
    /Incomplete v7 coverage/,
  );
  const tamperedAsync3 = asyncSlice3Example();
  tamperedAsync3.budgets.packages['core-async'].brotliBytes++;
  expect(() => compareSizeReports(tamperedAsync3, structuredClone(tamperedAsync3))).toThrow(
    /Missing or changed v7 budgets/,
  );
  const missingAsync3 = asyncSlice3Example();
  missingAsync3.packages = missingAsync3.packages.filter((row) => row.entry !== 'core-async');
  expect(() => compareSizeReports(missingAsync3, structuredClone(missingAsync3))).toThrow(
    /Incomplete v7 coverage/,
  );
  const tamperedTransaction = transactionSlice3Example();
  tamperedTransaction.budgets.packages['core-transaction'].brotliBytes++;
  expect(() =>
    compareSizeReports(tamperedTransaction, structuredClone(tamperedTransaction)),
  ).toThrow(/Missing or changed v7 budgets/);
  const missingTransaction = transactionSlice3Example();
  missingTransaction.packages = missingTransaction.packages.filter(
    (row) => row.entry !== 'core-transaction',
  );
  expect(() => compareSizeReports(missingTransaction, structuredClone(missingTransaction))).toThrow(
    /Incomplete v7 coverage/,
  );
  const tamperedSsr = ssrSlice2Example();
  tamperedSsr.budgets.packages.ssr.brotliBytes++;
  expect(() => compareSizeReports(tamperedSsr, structuredClone(tamperedSsr))).toThrow(
    /Missing or changed v7 budgets/,
  );
  const missingSsr = ssrSlice2Example();
  missingSsr.packages = missingSsr.packages.filter((row) => row.entry !== 'ssr');
  expect(() => compareSizeReports(missingSsr, structuredClone(missingSsr))).toThrow(
    /Incomplete v7 coverage/,
  );
});

it('CLI rejects missing current/latest entries, unknown historical packages and altered budgets', () => {
  const missing = currentSplitExample();
  missing.packages = missing.packages.filter((row) => row.entry !== 'core-forms-lifecycle');
  const missingAsync = latestSplitExample();
  missingAsync.packages = missingAsync.packages.filter((row) => row.entry !== 'core-async');
  const extra = splitPackageExamples().base;
  extra.packages.push({ ...extra.packages[0], entry: 'unknown-package' });
  for (const base of [missing, missingAsync, extra]) {
    const result = compareCLI(base, base);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Incomplete v7 coverage: baseline/packages');
  }
  for (const base of approvedV7Examples()) {
    base.budgets.packages.core.gzipBytes++;
    const result = compareCLI(base, base);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Missing or changed v7 budgets');
  }
}, 90_000);

it.each(['rawBytes', 'gzipBytes', 'brotliBytes'] as const)(
  'CLI still rejects v7 app and compensated required-chunk %s growth',
  (metric) => {
    for (const base of [
      splitPackageExamples().base,
      latestSplitExample(),
      approvedV7Examples().at(-1)!,
    ]) {
      for (const compensated of [false, true]) {
        const next = structuredClone(base);
        next.measurements[0].chunks[1][metric]++;
        if (compensated) next.measurements[0].chunks[0][metric]--;
        else next.measurements[0][metric]++;
        const result = compareCLI(base, next);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          compensated ? 'Individual JS chunk payload grew' : 'Same-function app JS payload grew',
        );
      }
      const hidden = structuredClone(base);
      hidden.measurements[0].chunks.pop();
      expect(compareCLI(base, hidden).stderr).toContain('Unaccounted JS chunk bytes');
    }
  },
  60_000,
);
