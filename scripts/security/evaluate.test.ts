import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { score, summary, validateKey } from './evaluate.ts';
import { observe, type Verdict } from './observations.ts';

const labels: Parameters<typeof validateKey>[0] = JSON.parse(
  readFileSync(new URL('expectations.json', import.meta.url), 'utf8'),
);

// Deliberately feed the scorer known verdicts, independently of the worker.
const reference: Record<string, Verdict> = {};
for (const [id, { flag }] of Object.entries(labels)) {
  reference[`${id}.a`] = flag === 'a' ? 'flag' : 'clear';
  reference[`${id}.b`] = flag === 'b' ? 'flag' : 'clear';
}

test('consistent but wrong results still fail, with separate rates for good and bad outcomes', () => {
  const correct = score(reference, reference);
  assert(correct.passed);
  const allClear = { ...reference };
  const allFlag = { ...reference };
  for (const id of Object.keys(reference)) {
    allClear[id] = 'clear';
    allFlag[id] = 'flag';
  }
  const misses = score(allClear, allClear);
  assert(!misses.passed);
  assert.equal(misses.agreement, 1);
  assert.equal(misses.rounds[0].historical.recall, 0);
  assert.equal(misses.rounds[0].all.fn, Object.keys(labels).length);
  const noise = score(allFlag, allFlag);
  assert(!noise.passed);
  assert.equal(noise.rounds[0].all.falsePositiveRate, 1);
  assert.equal(noise.rounds[0].all.fp, Object.keys(labels).length);
});

test('one miss and one false alarm are attributed to the correct run, group and case', () => {
  const changed = { ...reference, 'dispatch.b': 'clear', 'release.a': 'flag' } as const;
  const report = score(reference, changed);
  assert(!report.passed);
  assert.deepEqual(report.unstable.sort(), ['dispatch.b', 'release.a']);
  assert.equal(report.agreement, (report.cases.length - 2) / report.cases.length);
  const [before, after] = report.rounds;
  assert.equal(before.all.fn + before.all.fp, 0);
  assert.equal(after.historical.fn, 1);
  assert.equal(after.historical.fp, 0);
  assert.equal(after.synthetic.fp, 1);
  assert.equal(after.synthetic.fn, 0);
  assert.equal(after.historical.recall, after.historical.tp / (after.historical.tp + 1));
  assert.equal(after.synthetic.falsePositiveRate, 1 / (after.synthetic.tn + 1));
  assert.match(summary(report), /FAIL[\s\S]*dispatch\.b/);
});

test('errors never count as detections or agreements, including identical errors', async () => {
  const wrong = /Checked condition/;
  assert.equal(
    await observe(() => {
      throw Error('Checked condition');
    }, wrong),
    'error',
  );
  assert.equal(await observe(() => assert.fail('Wrong reason'), wrong), 'error');
  assert.equal(await observe(() => Promise.reject(Error('Incomplete')), wrong), 'error');
  const errored = { ...reference, 'binding.a': 'error' } as const;
  const result = score(errored, errored);
  assert(!result.passed);
  assert.equal(result.rounds[0].all.errors, 1);
  assert(result.rounds[0].historical.recall < 1);
  assert(result.agreement < 1);
  assert.deepEqual(result.failures, ['binding.a']);
});

test('missing, extra, invalid and reclassified observations cannot silently change the denominator', () => {
  const partial = { ...reference };
  delete partial['binding.a'];
  assert.throws(() => score(reference, partial), /Missing or unexpected/);
  const incomplete = { ...labels };
  delete incomplete['file-body'];
  assert.throws(() => validateKey(incomplete), /Missing synthetic case/);
  assert.throws(() => score({ ...reference, extra: 'clear' }, reference), /Missing or unexpected/);
  assert.throws(
    () => score({ ...reference, 'binding.a': 'skip' as Verdict }, reference),
    /Unknown verdict/,
  );
  assert.throws(
    () => validateKey({ ...labels, dispatch: { flag: 'b', source: 'synthetic' } }),
    /Historical coverage/,
  );
  assert.throws(
    () => validateKey({ ...labels, release: { flag: 'x' as 'a', source: 'synthetic' } }),
    /one flag/,
  );
});

test('the CLI fails with reviewable evidence for a wrong label and discards stale scores', () => {
  const root = mkdtempSync(join(tmpdir(), 'purity-evaluation-'));
  try {
    const dir = join(root, 'scripts/security');
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    for (const file of [
      'controls.ts',
      'observations.ts',
      'evaluate.ts',
      '../release-digest.ts',
      '../../docs/security-audit-2026-10-03.md',
    ]) {
      copyFileSync(new URL(file, import.meta.url), join(dir, file));
    }
    const report = join(root, 'dist/security/evaluation.json');
    const key = join(dir, 'expectations.json');
    const step = join(root, 'summary.md');
    const evaluate = () =>
      spawnSync(process.execPath, ['scripts/security/evaluate.ts'], {
        cwd: root,
        env: { ...process.env, GITHUB_STEP_SUMMARY: step },
        encoding: 'utf8',
        windowsHide: true,
      });
    writeFileSync(key, JSON.stringify({ ...labels, release: { flag: 'a', source: 'synthetic' } }));
    const mismatch = evaluate();
    assert.equal(mismatch.status, 1, mismatch.stderr);
    const evidence = JSON.parse(readFileSync(report, 'utf8'));
    assert.equal(evidence.passed, false);
    assert.deepEqual(evidence.failures, ['release.a', 'release.b']);
    assert.match(readFileSync(step, 'utf8'), /FAIL[\s\S]*release\.a/);
    writeFileSync(key, '{}');
    const invalid = evaluate();
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Historical coverage/);
    assert.throws(() => readFileSync(report), { code: 'ENOENT' });
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
