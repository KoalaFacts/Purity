// Shared by the integration checks and the offline evaluation. Keep this module
// independent of the evaluation corpus and its expected results.
import assert from 'node:assert/strict';

export function assertBindingRejected(compile: () => unknown) {
  assert.throws(compile, /Unsafe dynamic binding/, 'Dynamic binding was accepted');
}

export function assertDenied(status: number | undefined, calls: number) {
  assert.equal(status, 403, 'Expected a forbidden response');
  assert.equal(calls, 0, 'A rejected request reached the action');
}

export function fileDenied({ status, body }: { status: number; body: string }) {
  return status >= 400 && !body.includes('PURITY_PRIVATE_FILE_MARKER');
}

export function targetRejected(status: number) {
  return status === 400;
}

export function assertInlineInert(marker: unknown) {
  assert.equal(marker, undefined, 'Inline marker was set');
}

export function assertDoctypeRejected(render: Promise<unknown>) {
  return assert.rejects(render, /invalid doctype/, 'Invalid doctype was accepted');
}

export function assertUntrustedCopy(trusted: boolean) {
  assert.equal(trusted, false, 'Copied value retained trust');
}

export const privateField = 'FIXTURE_PRIVATE_LOADER_FIELD';

export function assertIsolated(output: string, own: string, other: string) {
  assert(output.includes(own), 'Missing public view');
  assert(!output.includes(other), 'Found another request’s view');
  assert(!output.includes(privateField), 'Found unrendered loader data');
}

export const publicMarker = 'PURITY_SYNTHETIC_PUBLIC_TEMPLATE';
export const privateMarker = 'PURITY_SYNTHETIC_SERVER_ONLY';
export type Artifact =
  | { type: 'chunk'; code: string }
  | { type: 'asset'; source: string | Uint8Array };

export function assertClientOutput(output: readonly Artifact[]) {
  assert(
    output.some((item) => item.type === 'chunk' && item.code.includes(publicMarker)),
    'Missing public template in client JavaScript',
  );
  for (const item of output) {
    const content = item.type === 'chunk' ? item.code : item.source;
    assert(
      !Buffer.from(content).includes(privateMarker),
      'Client output contains server-only marker',
    );
  }
}

export interface Gate {
  if?: unknown;
  'continue-on-error'?: unknown;
}

export function mandatory(step: Gate) {
  assert.equal(step.if, undefined, 'Security checks cannot be conditional');
  assert(!('continue-on-error' in step), 'Security failures must stop the job');
}
