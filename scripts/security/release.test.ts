import assert from 'node:assert/strict';
import { test } from 'node:test';
import { releaseDigest, verifyDigest } from '../release-digest.ts';

const version = '1.2.3';
const packages = [
  'cli',
  'signals',
  'core',
  'compiler',
  'vite-plugin',
  'ssr',
  'router',
  'platform',
].map((short, index) => ({
  name: `@purityjs/${short}`,
  version,
  integrity: `sha512-${Buffer.alloc(64, index).toString('base64')}`,
}));

test('package identity survives npm output formats and workspace ordering', () => {
  const report = Object.fromEntries(packages.toReversed().map((pkg) => [pkg.name, pkg]));
  verifyDigest(releaseDigest(report, version), releaseDigest(packages, version));
});

test('missing evidence, a changed package, duplicate names and mixed versions block release', () => {
  const digest = releaseDigest(packages, version);
  const candidate = (change: Partial<(typeof packages)[number]>) =>
    releaseDigest([{ ...packages[0], ...change }, ...packages.slice(1)], version);
  assert.throws(() => verifyDigest(digest, undefined), /does not match/);
  assert.throws(
    () => verifyDigest(candidate({ integrity: packages[1].integrity }), digest),
    /does not match/,
  );
  assert.throws(() => releaseDigest(packages.slice(1), version), /count/);
  assert.throws(() => candidate({ name: packages[1].name }), /Missing @purityjs\/cli/);
  assert.throws(() => candidate({ version: '1.2.2' }), /Unexpected version/);
  assert.throws(() => candidate({ integrity: '' }), /Missing integrity/);
});
