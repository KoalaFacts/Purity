// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { verifySolidBuild, verifySolidTarget } from './solid-target.ts';

test('all comparator tools resolve the same locked Solid runtime and compiler', () => {
  const target = verifySolidTarget();
  const lock = JSON.parse(readFileSync('../package-lock.json', 'utf8')).packages;
  expect(Object.keys(target.packages).sort()).toEqual([
    '@solidjs/compiler',
    '@solidjs/signals',
    '@solidjs/vite-plugin',
    '@solidjs/web',
    'solid-js',
  ]);
  for (const [name, recorded] of Object.entries(target.packages)) {
    const versions = Object.entries(lock).filter(([path]) => path.endsWith('node_modules/' + name));
    expect(versions, name).toHaveLength(1);
    expect(versions[0][1]).toMatchObject(recorded);
  }
  expect(target.baseline).toBe('Solid ' + target.packages['solid-js'].version);
  expect(target.packages['@solidjs/web'].version).toBe(target.packages['solid-js'].version);
  expect(target.packages['@solidjs/signals'].version).toBe(target.packages['solid-js'].version);
});

test('production evidence rejects profile builds and stale comparator inputs', () => {
  const target = verifySolidTarget();
  const build = {
    mode: 'production',
    isProduction: true,
    minify: 'oxc',
    target: 'es2022',
    modulePreload: false,
  };
  const stamp = { ...target, build };
  expect(verifySolidBuild(stamp)).toEqual(stamp);
  expect(() => verifySolidBuild(target)).toThrow(/Rebuild the benchmark/);
  expect(() => verifySolidBuild({ ...stamp, lockSha256: 'stale' })).toThrow(
    /Rebuild the benchmark/,
  );
  for (const change of [
    { minify: false },
    { target: 'esnext' },
    { mode: 'development' },
    { isProduction: false },
    { modulePreload: true },
  ]) {
    expect(() => verifySolidBuild({ ...target, build: { ...build, ...change } })).toThrow(
      /Rebuild the benchmark/,
    );
  }
});
