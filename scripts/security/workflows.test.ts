import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { type Gate, mandatory } from './controls.ts';

type Permissions = Record<string, string>;
interface Step extends Gate {
  id?: string;
  shell?: string;
  env?: Record<string, string>;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Job extends Gate {
  name?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  environment?: string;
  permissions?: Permissions;
  steps: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions: Permissions;
  jobs: Record<string, Job>;
}

const readOnly = { contents: 'read' };
const audit = 'npm run check:security:dependencies';
const controls = 'npm run test:security:built';
const pack =
  'npm pack -w packages --dry-run --ignore-scripts --json | node scripts/release-digest.ts';

function workflow(name: 'ci' | 'publish'): Workflow {
  return parse(
    readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'),
  );
}

function requireStep(job: Job, command: string) {
  const index = job.steps.findIndex((step) => step.run === command);
  assert(index >= 0, `Missing required step: ${command}`);
  mandatory(job.steps[index]);
  return index;
}

function checkSecuritySteps(job: Job) {
  const evaluation = requireStep(job, 'npm run evaluate:security');
  const dependencies = requireStep(job, audit);
  assert(evaluation < dependencies && dependencies < requireStep(job, controls));
  const save = job.steps[evaluation + 1];
  assert.equal(job.steps[evaluation].id, 'security_evaluation');
  assert(save.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(
    save.if,
    "${{ !cancelled() && steps.security_evaluation.outcome != 'skipped' }}",
    'Save scored failures',
  );
  assert(!('continue-on-error' in save), 'Missing reports must fail the job');
  assert.equal(save.with?.path, 'dist/security/evaluation.json');
  assert.equal(save.with?.['if-no-files-found'], 'error');
}

function checkDefaults(flow: Workflow) {
  assert.deepEqual(flow.permissions, readOnly);
  for (const [name, job] of Object.entries(flow.jobs)) {
    mandatory(job);
    for (const step of job.steps) {
      if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/, 'Pin actions to full commit IDs');
      if (step.uses?.startsWith('actions/checkout@') && name !== 'release') {
        assert.equal(step.with?.['persist-credentials'], false);
      }
    }
  }
}

function checkPublish(flow: Workflow) {
  checkDefaults(flow);
  assert.deepEqual(Object.keys(flow.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(flow.jobs).sort(), ['publish', 'release', 'smoke', 'verify']);
  const { verify, publish, smoke, release } = flow.jobs;
  for (const job of [verify, smoke]) {
    assert.deepEqual(job.permissions ?? flow.permissions, readOnly, 'Tests must be read-only');
    assert.equal(job.environment, undefined);
  }
  assert.equal(publish.needs, 'verify');
  assert.equal(publish.environment, 'production');
  assert.deepEqual(publish.permissions, { ...readOnly, 'id-token': 'write' });
  assert.deepEqual(smoke.needs, ['verify', 'publish']);
  assert.equal(release.needs, 'smoke');
  assert.deepEqual(release.permissions, { contents: 'write' });
  checkSecuritySteps(verify);
  const record = requireStep(verify, pack);
  assert(requireStep(verify, controls) < record);
  assert(requireStep(verify, 'npm run check:licenses') < record);
  assert.equal(verify.steps[record].shell, 'bash');
  assert.equal(verify.steps[record].id, 'packages');
  assert.deepEqual(verify.outputs, {
    digest: '${{ steps.packages.outputs.digest }}',
    artifact: '${{ steps.upload.outputs.artifact-id }}',
  });
  const store = verify.steps.findIndex((s) => s.id === 'upload');
  assert(store > record && verify.steps[store].uses?.startsWith('actions/upload-artifact@'));
  mandatory(verify.steps[store]);
  const download = publish.steps.findIndex((s) => s.uses?.startsWith('actions/download-artifact@'));
  const match = requireStep(publish, `${pack} --verify`);
  assert(download >= 0 && download < match);
  mandatory(publish.steps[download]);
  assert.equal(
    publish.steps[download].with?.['artifact-ids'],
    '${{ needs.verify.outputs.artifact }}',
  );
  assert.equal(publish.steps[match].shell, 'bash');
  assert.equal(publish.steps[match].env?.EXPECTED_DIGEST, '${{ needs.verify.outputs.digest }}');
  const upload = publish.steps.findIndex((step) => step.run?.includes('npm publish'));
  assert(upload > match, 'Verify package contents before publishing');
  mandatory(publish.steps[upload]);
  assert.match(publish.steps[upload].run!, /npm publish --ignore-scripts /);
  const check = smoke.steps[requireStep(smoke, 'npm run test:published-cli')];
  assert.equal(check.env?.PURITY_RELEASE_DIGEST, '${{ needs.verify.outputs.digest }}');
  assert.equal(check.env?.PURITY_SMOKE_VERSION, '${{ env.RELEASE_VERSION }}');
  requireStep(release, 'node scripts/finalize-release.mjs');
}

test('CI and release require the same security gates with scoped privileges', () => {
  const ci = workflow('ci');
  assert('pull_request' in ci.on && !('pull_request_target' in ci.on));
  checkDefaults(ci);
  for (const job of Object.values(ci.jobs))
    assert.deepEqual(job.permissions ?? ci.permissions, readOnly);
  const required = ci.jobs.ci;
  assert.equal(required.name, 'Lint → Test → Build');
  checkSecuritySteps(required);
  checkPublish(workflow('publish'));
});

test('the shared commands retain dependency, synthetic, browser, request and CSP checks', () => {
  const { scripts } = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  );
  assert.equal(scripts['evaluate:security'], 'node scripts/security/evaluate.ts');
  assert.equal(scripts['check:security'].split(' && ')[0], 'npm run evaluate:security');
  assert.deepEqual(scripts['check:security:dependencies'].split(' && '), [
    'npm audit --audit-level=low',
    'node benchmark/tools/svelte-merge-security.ts',
  ]);
  assert.equal(scripts['test:security'], 'node --test scripts/security/*.test.ts');
  assert.deepEqual(scripts['test:security:built'].split(' && '), [
    'npm run test:security',
    'node packages/ssr/tests/browser-security.ts',
    'node packages/cli/scripts/request-security-check.ts',
    'node packages/vite-plugin/tests/strict-aot-csp-smoke.ts',
  ]);
});

test('the evaluation and its report cannot be skipped or made advisory', () => {
  const job = workflow('ci').jobs.ci;
  const check = requireStep(job, 'npm run evaluate:security');
  job.steps[check].if = false;
  assert.throws(() => checkSecuritySteps(job), /cannot be conditional/);
  delete job.steps[check].if;
  const save = job.steps[check + 1];
  save['continue-on-error'] = true;
  assert.throws(() => checkSecuritySteps(job), /Missing reports/);
  delete save['continue-on-error'];
  save.if = false;
  assert.throws(() => checkSecuritySteps(job), /Save scored failures/);
});

test('simulated gate removal, ignored failures, privilege drift and mutable actions fail closed', () => {
  const flow = workflow('publish');
  const { verify, publish } = flow.jobs;
  const step = verify.steps[requireStep(verify, controls)];
  step.run = 'echo skipped';
  assert.throws(() => checkPublish(flow), /Missing required step/);
  step.run = controls;
  step['continue-on-error'] = true;
  assert.throws(() => checkPublish(flow), /must stop/);
  delete step['continue-on-error'];
  verify.permissions = { 'id-token': 'write' };
  assert.throws(() => checkPublish(flow), /read-only/);
  delete verify.permissions;
  const check = publish.steps[requireStep(publish, `${pack} --verify`)];
  check.if = false;
  assert.throws(() => checkPublish(flow), /cannot be conditional/);
  delete check.if;
  verify.steps.push({ uses: 'actions/checkout@main' });
  assert.throws(() => checkPublish(flow), /Pin actions/);
});
