import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { verifySolidTarget } from './solid-target.ts';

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
