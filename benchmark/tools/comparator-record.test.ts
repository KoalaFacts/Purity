// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from 'vitest';
import { verifySolidBuild, verifySolidPreview, verifySolidTarget } from './solid-target.ts';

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

const build = {
  mode: 'production',
  isProduction: true,
  minify: 'oxc',
  target: 'es2022',
  modulePreload: false,
};

test('production evidence rejects profile builds and stale comparator inputs', () => {
  const target = verifySolidTarget();
  const stamp = { ...target, build };
  expect(verifySolidBuild(stamp)).toEqual(stamp);
  expect(() => verifySolidBuild(target)).toThrow(/Rebuild the benchmark/);
  expect(() => verifySolidBuild({ ...stamp, lockSha256: 'stale' })).toThrow(
    /Rebuild the benchmark/,
  );
  expect(() => verifySolidBuild({ ...stamp, fixtureSha256: 'stale' })).toThrow(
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

test('the external preview must serve the matching production build', async () => {
  const stamp = { ...verifySolidTarget(), build };
  let payload = JSON.stringify(stamp);
  const server = createServer((req, res) => {
    if (req.url !== '/Purity/solid-target.json') res.writeHead(404);
    res.end(payload);
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a local preview port');
    const base = `http://127.0.0.1:${address.port}/Purity`;
    await expect(verifySolidPreview(base)).resolves.toEqual(stamp);
    payload = JSON.stringify({ ...stamp, lockSha256: 'stale' });
    await expect(verifySolidPreview(base)).rejects.toThrow(/Rebuild the benchmark/);
    await expect(verifySolidPreview(base + '/wrong')).rejects.toThrow(/HTTP 404/);
  } finally {
    server.close();
  }
});
