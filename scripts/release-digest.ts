import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';

const names = ['signals', 'compiler', 'core', 'router', 'platform', 'ssr', 'vite-plugin', 'cli'];

interface Packed {
  name: string;
  version: string;
  integrity: string;
}

// npm 11 returns an array, npm 12 keys workspace results by package name.
export function releaseDigest(report: Packed[] | Record<string, Packed>, version: string) {
  assert(version, 'Missing release version');
  const entries = Object.values(report);
  assert.equal(entries.length, names.length, 'Unexpected package count');
  const manifest = names.map((short) => {
    const name = `@purityjs/${short}`;
    const entry = entries.find((pkg) => pkg.name === name);
    assert(entry, `Missing ${name}`);
    assert.equal(entry.version, version, `Unexpected version for ${name}`);
    assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, `Missing integrity for ${name}`);
    return [name, version, entry.integrity];
  });
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

export function verifyDigest(actual: string, expected: string | undefined) {
  assert(expected && actual === expected, 'Packed npm content does not match the verified build');
}

if (import.meta.main) {
  const digest = releaseDigest(
    JSON.parse(readFileSync(0, 'utf8')),
    process.env.RELEASE_VERSION ?? '',
  );
  if (process.argv[2] === '--verify') {
    verifyDigest(digest, process.env.EXPECTED_DIGEST);
  } else {
    assert.equal(process.argv.length, 2);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `digest=${digest}\n`);
  }
  console.log(`Release digest: ${digest}`);
}
