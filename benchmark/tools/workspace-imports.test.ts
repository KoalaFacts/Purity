import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { test, expect } from 'vitest';
import { workspaceAliases, workspaceTestAliases } from '../../scripts/workspace-aliases.ts';

const root = resolve(import.meta.dirname, '../..');
const packages = new Set(
  readdirSync(resolve(root, 'packages')).filter((name) =>
    existsSync(resolve(root, 'packages', name, 'package.json')),
  ),
);

// Include literal dynamic imports and re-exports in examples and test fixtures.
// Keep relative imports within a package and file access for artifact checks.
function violations(file: string, source: string) {
  const relative =
    /\b(?:from\s*|import\s*|(?:import|require|import\.meta\.resolve)\s*\(\s*)(['"`])((?:\.\.?\/|@purity-test\/|@purityjs\/)[^'"`\s]+)\1/g;
  const owner = /^packages\/([^/]+)\//.exec(file)?.[1];
  const failures = [];
  for (const [, , specifier] of source.matchAll(relative)) {
    if (specifier.startsWith('@purity-test/')) {
      if (!file.includes('/tests/') && !file.endsWith('.test.ts')) failures.push(specifier);
    } else if (specifier.startsWith('@purityjs/')) {
      if (/^@purityjs\/[^/]+\/(src|dist|tests)(?:\/|$)/.test(specifier)) failures.push(specifier);
    } else {
      const target = posix.join(posix.dirname(file), specifier);
      const pkg = /^packages\/([^/]+)(?:\/|$)/.exec(target)?.[1];
      if (pkg && packages.has(pkg) && pkg !== owner) failures.push(specifier);
    }
  }
  return failures;
}

test('workspace consumers use package imports and tests keep private aliases local', () => {
  const files = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8' },
  ).split('\0');
  const errors = [];
  for (const file of files) {
    if (!/\.(?:[cm]?[jt]sx?|vue|svelte|html)$/.test(file) || !existsSync(resolve(root, file)))
      continue;
    const source = readFileSync(resolve(root, file), 'utf8');
    for (const name of violations(file, source)) errors.push(`${file} imports ${name}`);
  }
  expect(errors).toEqual([]);
});

test('rejects sibling sources, build internals and private helpers in apps', () => {
  const file = 'packages/platform/src/index.ts';
  for (const name of [
    '../../core/src/index.ts',
    '../../core/dist/index.js',
    '@purityjs/core/src/index.ts',
    '@purity-test/core/helpers',
  ]) {
    expect(violations(file, `export * from '${name}'`)).toEqual([name]);
    expect(violations(file, `import('${name}')`)).toEqual([name]);
  }
  expect(violations(file, "import { state } from '@purityjs/core'")).toEqual([]);
  expect(violations(file, "export * from '../src/local.ts'")).toEqual([]);
});

test('public source aliases match exact exported paths and exclude test helpers', () => {
  const entries = workspaceAliases();
  expect(entries.every(({ replacement }) => existsSync(replacement))).toBe(true);
  expect(entries.filter(({ find }) => find.test('@purityjs/core/jit'))).toHaveLength(1);
  expect(entries.some(({ find }) => find.test('@purity-test/core/helpers'))).toBe(false);
  expect(workspaceTestAliases().some(({ find }) => find.test('@purity-test/core/helpers'))).toBe(
    true,
  );
  expect(() => workspaceAliases('@purityjs/core/private')).toThrow(/Missing workspace/);
  expect(() => workspaceAliases('@purity-test/core/helpers')).toThrow(/Missing workspace/);
});
