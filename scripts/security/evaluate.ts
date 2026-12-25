import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Verdict } from './observations.ts';

type Run = Record<string, Verdict>;
type Key = Record<string, { flag: 'a' | 'b'; source: string }>;
const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

export function validateKey(labels: Key) {
  const audit = read('../../docs/security-audit-2026-10-03.md');
  const sources = [...audit.matchAll(/^### (SEC-\d+) /gm)].map((m) => m[1]);
  assert(sources.length >= 6, 'Missing historical audit entries');
  const historical = Object.values(labels)
    .map((item) => item.source)
    .filter((s) => s !== 'synthetic');
  assert.deepEqual(
    historical.sort(),
    [...sources, '0.3.2/SSR', '0.3.2/client'].sort(),
    'Historical coverage changed',
  );
  for (const id of [
    'action-status',
    'file-status',
    'side-effect',
    'file-body',
    'isolation',
    'loader',
    'workflow',
    'release',
  ]) {
    assert.equal(labels[id]?.source, 'synthetic', `Missing synthetic case ${id}`);
  }
  for (const [id, entry] of Object.entries(labels)) {
    assert.match(id, /^[a-z][a-z-]*$/);
    assert(entry.flag === 'a' || entry.flag === 'b', 'Expected one flag per pair');
  }
}

function count(rows: { expected: Verdict; actual: Verdict }[]) {
  let tp = 0,
    tn = 0,
    fp = 0,
    fn = 0,
    errors = 0;
  for (const { expected, actual } of rows) {
    if (actual === 'error') errors++;
    else if (expected === 'flag' && actual === 'flag') tp++;
    else if (expected === 'flag') fn++;
    else if (actual === 'flag') fp++;
    else tn++;
  }
  const positives = rows.filter((r) => r.expected === 'flag').length;
  const negatives = rows.length - positives;
  return { tp, tn, fp, fn, errors, recall: tp / positives, falsePositiveRate: fp / negatives };
}

export function score(first: Run, second: Run) {
  const key: Key = JSON.parse(read('expectations.json'));
  validateKey(key);
  const cases = Object.entries(key).flatMap(([group, { flag, source }]) =>
    (['a', 'b'] as const).map((member) => {
      const id = `${group}.${member}`;
      const expected: Verdict = member === flag ? 'flag' : 'clear';
      return { id, source, expected, first: first[id], second: second[id] };
    }),
  );
  const ids = cases.map((item) => item.id).sort();
  for (const results of [first, second]) {
    assert.deepEqual(Object.keys(results).sort(), ids, 'Missing or unexpected evaluation cases');
    for (const v of Object.values(results))
      assert(['flag', 'clear', 'error'].includes(v), 'Unknown verdict');
  }
  const rounds = (['first', 'second'] as const).map((round) => {
    const rows = cases.map((item) => ({ ...item, actual: item[round] }));
    return {
      all: count(rows),
      historical: count(rows.filter((item) => item.source !== 'synthetic')),
      synthetic: count(rows.filter((item) => item.source === 'synthetic')),
    };
  });
  const unstable = cases.filter((item) => item.first !== item.second);
  const failures = cases.filter(
    (item) => item.first !== item.expected || item.second !== item.expected,
  );
  const agreements = cases.filter(
    (item) => item.first !== 'error' && item.first === item.second,
  ).length;
  return {
    passed: failures.length === 0,
    cases,
    rounds,
    agreement: agreements / cases.length,
    unstable: unstable.map((item) => item.id),
    failures: failures.map((item) => item.id),
  };
}

function run(reverse: boolean): Run {
  const worker = fileURLToPath(new URL('observations.ts', import.meta.url));
  return JSON.parse(
    execFileSync(process.execPath, [worker, ...(reverse ? ['--reverse'] : [])], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    }),
  );
}

export function summary(report: ReturnType<typeof score>) {
  const lines = [
    `## Security evaluation · ${report.passed ? 'PASS' : 'FAIL'}`,
    '',
    '| Run | Group | TP | TN | FP | FN | Errors | Recall | False positive rate |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  const percent = (v: number) => `${(100 * v).toFixed(1)}%`;
  for (const [index, round] of report.rounds.entries()) {
    for (const [group, m] of Object.entries(round)) {
      lines.push(
        `| ${index + 1} | ${group} | ${m.tp} | ${m.tn} | ${m.fp} | ${m.fn} | ${m.errors} | ${percent(m.recall)} | ${percent(m.falsePositiveRate)} |`,
      );
    }
  }
  lines.push(
    '',
    `Agreement on ${report.cases.length} fixed observations was ${percent(report.agreement)}.`,
  );
  if (report.failures.length) lines.push(`Review failed cases ${report.failures.join(', ')}.`);
  if (report.unstable.length) lines.push(`Inconsistent cases were ${report.unstable.join(', ')}.`);
  lines.push(
    'Historical cases replay recorded outcomes with inert data. These rates apply only to this corpus.',
  );
  return lines.join('\n') + '\n';
}

if (import.meta.main) {
  const dir = new URL('../../dist/security/', import.meta.url);
  const path = new URL('evaluation.json', dir);
  mkdirSync(dir, { recursive: true });
  rmSync(path, { force: true });
  function fingerprint(files: string[]) {
    const hash = createHash('sha256');
    for (const file of files) hash.update(read(file).replaceAll('\r\n', '\n'));
    return hash.digest('hex');
  }
  const report = score(run(false), run(true));
  const evidence = {
    schemaVersion: 1,
    corpusSha256: fingerprint(['expectations.json', 'observations.ts']),
    checksSha256: fingerprint(['controls.ts', '../release-digest.ts', 'evaluate.ts']),
    ...report,
  };
  writeFileSync(path, JSON.stringify(evidence, null, 2) + '\n');
  const text = summary(report);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  if (!report.passed) process.exitCode = 1;
}
