import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { injectPageData, summarizeReport, type PageData } from './report-data.ts';

const template = readFileSync('apps/purity/report.html', 'utf8');
const frameworks = ['purity', 'solid', 'svelte', 'vue', 'react'];
const report: Parameters<typeof summarizeReport>[0] = {
  capturedAtUTC: '2026-11-30T00:00:00.000Z',
  frameworks,
  provenance: {
    sourceRevision: 'a'.repeat(40),
    sourceDirty: false,
    rootLockfileSHA256: 'b'.repeat(64),
    targetMetadataSHA256: 'c'.repeat(64),
    lockedVersions: {
      '@purityjs/core': '1.2.3',
      'solid-js': '2.1.0',
      svelte: '5.1.0',
      vue: '3.1.0',
      react: '19.1.0',
    },
  },
  environment: {
    node: 'v24.0.0',
    v8: '13',
    platform: 'linux',
    arch: 'x64',
    cpuModel: 'test CPU',
    logicalCpus: 4,
    totalMemoryBytes: 1024,
    chromiumVersion: '156.0.0.0',
  },
  settings: { warmup: 6, iterations: 20, dropOutliers: 1, memoryIterations: 3, port: 4173 },
  timings: frameworks
    .map((framework, i) => ({
      framework,
      category: 'Rendering',
      scenario: 'index',
      op: 'Create rows',
      verified: true,
      median: i + 1,
      p95: i + 3,
      raw: [...Array<number>(18).fill(i + 1), i + 3, i + 4],
    }))
    .reverse(),
  memory: frameworks
    .map((framework, i) => ({
      framework,
      category: 'Memory',
      scenario: 'index',
      op: 'Create rows',
      verified: true,
      createKB: i + 10,
      retainedKB: i - 3,
      createSamplesKB: [i + 10, i + 10, i + 10],
      retainedSamplesKB: [i - 3, i - 3, i - 3],
    }))
    .reverse(),
};

async function render(data: PageData) {
  vi.resetModules();
  document.documentElement.innerHTML = injectPageData(template, data);
  await import('../apps/purity/report.ts');
  return document.querySelector('main')!;
}

test('SV2-015 keeps timing and signed memory cells aligned across five shuffled frameworks', async () => {
  const main = await render({ run: summarizeReport(report), archives: [] });
  const cells = (selector: string) =>
    Array.from(main.querySelectorAll(selector), (el) => el.textContent);
  expect(cells('#index thead th')).toEqual([
    'Operation',
    'Purity',
    'Solid',
    'Svelte',
    'Vue',
    'React',
  ]);
  expect(cells('#index tbody td')).toEqual([
    '1.00 / 3.00',
    '2.00 / 4.00',
    '3.00 / 5.00',
    '4.00 / 6.00',
    '5.00 / 7.00',
  ]);
  expect(cells('#memory tbody td')).toEqual([
    '10.00 / -3.00',
    '11.00 / -2.00',
    '12.00 / -1.00',
    '13.00 / 0.00',
    '14.00 / 1.00',
  ]);
  expect(main.textContent).toContain('React 19.1.0');
  expect(main.textContent).toContain('6 warmups and 20 measurements');
  expect(main.textContent).toContain('p95 (ms)');
  expect(main.textContent).toContain('teardown (KiB)');
  expect(main.textContent).not.toMatch(/winner|best cleanup/i);
  expect(main.querySelector('a[download]')?.getAttribute('href')).toBe('./benchmark-results.json');
});

test('legacy files render as archive links alone when there is no verified run', async () => {
  const main = await render({ run: null, archives: ['benchmark/benchmark-results.md'] });
  expect(main.textContent).toContain('No verified run published yet');
  expect(main.querySelector('li a')?.getAttribute('href')).toBe(
    'https://github.com/KoalaFacts/Purity/blob/main/benchmark/benchmark-results.md',
  );
  expect(main.querySelector('table, a[download]')).toBeNull();
  expect(main.textContent).not.toMatch(/winner|latest run|warmups/i);
});

test('incomplete and unverified rows never reach a published table', () => {
  expect(() => summarizeReport({ ...report, memory: report.memory.slice(1) })).toThrow(
    /Incomplete/,
  );
  const partial = structuredClone(report);
  partial.timings[1].verified = false;
  expect(() => summarizeReport(partial)).toThrow(/Unverified/);
});

test('the required JSON placeholder preserves markup and replacement patterns as text', () => {
  const data = { run: null, archives: ['</script><span>$&</span>'] };
  expect(() => injectPageData('<div></div>', data)).toThrow(/Missing benchmark/);
  document.documentElement.innerHTML = injectPageData(template, data);
  expect(document.querySelector('span')).toBeNull();
  expect(JSON.parse(document.getElementById('bench-data')!.textContent!)).toEqual(data);
});

test('the source table determines units even when a heap sample also carries timing fields', () => {
  const mixed = structuredClone(report);
  Object.assign(
    mixed.memory.find((row) => row.framework === 'react')!,
    { median: 111, p95: 222 },
  );
  expect(summarizeReport(mixed).memory[0].values.at(-1)).toEqual([14, 1]);
});
