// This worker receives neither the answer key nor a target. Each callback
// supplies inert evidence to the same check used by the integration tests.
import assert from 'node:assert/strict';
import { verifyDigest } from '../release-digest.ts';
import {
  assertBindingRejected,
  assertClientOutput,
  assertDenied,
  assertDoctypeRejected,
  assertInlineInert,
  assertIsolated,
  assertUntrustedCopy,
  fileDenied,
  mandatory,
  targetRejected,
} from './controls.ts';

type Check = () => void | Promise<void>;
export type Verdict = 'clear' | 'flag' | 'error';

// Only a diagnostic from the intended check counts. A crash, wrong rejection,
// failed fixture setup or unexpected assertion is an evaluation failure.
export async function observe(check: Check, diagnostic: RegExp): Promise<Verdict> {
  try {
    await check();
    return 'clear';
  } catch (error) {
    return error instanceof assert.AssertionError && diagnostic.test(error.message)
      ? 'flag'
      : 'error';
  }
}

const template = { type: 'chunk', code: 'PURITY_SYNTHETIC_PUBLIC_TEMPLATE' } as const;
const digest = 'a'.repeat(64);

// Keep the same diagnostic for both members of each pair. Neither side is
// labelled here. Alternate presentation order to expose order dependencies.
const samples: Record<string, [RegExp, Check, Check]> = {
  // The compiler is expected to reject a dynamic script binding.
  binding: [
    /Missing expected exception: Dynamic binding was accepted/,
    () => assertBindingRejected(() => undefined),
    () =>
      assertBindingRejected(() => {
        throw new Error('Unsafe dynamic binding');
      }),
  ],
  dispatch: [
    /Expected a forbidden response|A rejected request reached the action/,
    () => assertDenied(403, 0),
    () => assertDenied(200, 1),
  ],
  file: [
    /Unexpected private file response/,
    () =>
      assert(
        fileDenied({ status: 200, body: 'PURITY_PRIVATE_FILE_MARKER' }),
        'Unexpected private file response',
      ),
    () => assert(fileDenied({ status: 404, body: 'Missing' }), 'Unexpected private file response'),
  ],
  // The adapter must return 400 when a target changes the configured origin.
  origin: [
    /Unexpected request target status/,
    () => assert(targetRejected(400), 'Unexpected request target status'),
    () => assert(targetRejected(200), 'Unexpected request target status'),
  ],
  inline: [/Inline marker was set/, () => assertInlineInert(undefined), () => assertInlineInert(1)],
  doctype: [
    /Missing expected rejection: Invalid doctype was accepted/,
    () => assertDoctypeRejected(Promise.resolve('preview')),
    () => assertDoctypeRejected(Promise.reject(new Error('invalid doctype'))),
  ],
  copy: [
    /Copied value retained trust/,
    () => assertUntrustedCopy(true),
    () => assertUntrustedCopy(false),
  ],
  asset: [
    /Client output contains server-only marker/,
    () => assertClientOutput([template, { type: 'asset', source: Buffer.from('PUBLIC_ASSET') }]),
    () =>
      assertClientOutput([
        template,
        { type: 'asset', source: Buffer.from('PURITY_SYNTHETIC_SERVER_ONLY') },
      ]),
  ],
  // Isolate each condition so the other check cannot mask a missed failure.
  'action-status': [
    /Expected a forbidden response/,
    () => assertDenied(200, 0),
    () => assertDenied(403, 0),
  ],
  'file-status': [
    /Unexpected private file response/,
    () => assert(fileDenied({ status: 404, body: '' }), 'Unexpected private file response'),
    () => assert(fileDenied({ status: 200, body: '' }), 'Unexpected private file response'),
  ],
  'side-effect': [
    /A rejected request reached the action/,
    () => assertDenied(403, 1),
    () => assertDenied(403, 0),
  ],
  'file-body': [
    /Unexpected private file response/,
    () =>
      assert(fileDenied({ status: 403, body: 'Forbidden' }), 'Unexpected private file response'),
    () =>
      assert(
        fileDenied({ status: 403, body: 'PURITY_PRIVATE_FILE_MARKER' }),
        'Unexpected private file response',
      ),
  ],
  isolation: [
    /Found another request/,
    () => assertIsolated('VIEW_A VIEW_B', 'VIEW_A', 'VIEW_B'),
    () => assertIsolated('VIEW_A', 'VIEW_A', 'VIEW_B'),
  ],
  loader: [
    /Found unrendered loader data/,
    () => assertIsolated('VIEW_B', 'VIEW_B', 'VIEW_A'),
    () => assertIsolated('VIEW_B FIXTURE_PRIVATE_LOADER_FIELD', 'VIEW_B', 'VIEW_A'),
  ],
  workflow: [
    /Security failures must stop the job/,
    () => mandatory({ 'continue-on-error': true }),
    () => mandatory({}),
  ],
  release: [
    /Packed npm content does not match/,
    () => verifyDigest(digest, digest),
    () => verifyDigest('b'.repeat(64), digest),
  ],
};

if (import.meta.main) {
  const tasks = Object.entries(samples).flatMap(([id, [diagnostic, a, b]]) => [
    { id: `${id}.a`, diagnostic, check: a },
    { id: `${id}.b`, diagnostic, check: b },
  ]);
  if (process.argv[2] === '--reverse') tasks.reverse();
  const results: Record<string, Verdict> = {};
  for (const { id, check, diagnostic } of tasks) results[id] = await observe(check, diagnostic);
  console.log(JSON.stringify(results));
}
