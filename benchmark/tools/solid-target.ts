import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, sep } from 'node:path';
import { productionConfig } from '../bundle-size/production.ts';

type Identity = { version: string; integrity: string };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// The workspace pins the inputs. A grouped dependency PR updates the one lock
// used by the application, timing and standalone payload builds.
export function verifySolidTarget(root = resolve(import.meta.dirname, '../..')) {
  // A production preview built against an earlier fixture can have the same lock.
  const fixtureHash = createHash('sha256');
  const apps = resolve(root, 'benchmark/apps');
  for (const file of readdirSync(apps, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) =>
      resolve(f.parentPath, f.name)
        .slice(apps.length + 1)
        .replaceAll('\\', '/'),
    )
    .sort()) {
    fixtureHash
      .update(file)
      .update('\0')
      .update(readFileSync(resolve(apps, file)))
      .update('\0');
  }
  fixtureHash.update(readFileSync(resolve(root, 'benchmark/vite.config.ts')));
  const targetBytes = readFileSync(resolve(root, 'benchmark/solid-v2/target.json'));
  const lockBytes = readFileSync(resolve(root, 'package-lock.json'));
  const target: { runtime: string[]; build: string[] } = JSON.parse(targetBytes.toString());
  const { packages: lock } = JSON.parse(lockBytes.toString());
  const manifest = resolve(root, 'benchmark/package.json');
  const { dependencies } = JSON.parse(readFileSync(manifest, 'utf8'));
  const packages: Record<string, Identity> = {};
  const from = createRequire(manifest);
  // Resolve from the benchmark workspace, including any nested installs.
  for (const name of [
    'react',
    'react-dom',
    'vue',
    'svelte',
    '@sveltejs/vite-plugin-svelte',
    '@vitejs/plugin-react',
    '@vitejs/plugin-vue',
  ]) {
    const entry = lock['benchmark/node_modules/' + name]
      ? 'benchmark/node_modules/' + name
      : 'node_modules/' + name;
    const dir = realpathSync(resolve(root, entry));
    const installed = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));
    assert.equal(installed.name, name);
    assert.equal(installed.version, lock[entry].version, 'Reinstall ' + name);
    assert.equal(
      dependencies[name],
      lock.benchmark.dependencies[name],
      'Stale workspace lock for ' + name,
    );
    // Some compiler plugins expose only an import condition.
    if (['react', 'react-dom', 'vue', 'svelte'].includes(name))
      assert(
        from.resolve(name).startsWith(dir + sep),
        'Unexpected workspace resolution of ' + name,
      );
  }
  const runtimeVersion = dependencies['solid-js'];
  assert.match(runtimeVersion, /^2\.\d+\.\d+$/, 'Pin a stable Solid v2 release');
  for (const name of [...target.runtime, ...target.build]) {
    const { version, integrity } = lock[`node_modules/${name}`];
    assert.equal(dependencies[name], version, `Unpinned or stale ${name}`);
    assert.equal(lock.benchmark.dependencies[name], version, `Stale workspace lock for ${name}`);
    if (target.runtime.includes(name))
      assert.equal(version, runtimeVersion, `Mixed Solid runtime at ${name}`);
    assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
    const dir = realpathSync(resolve(root, 'node_modules', name));
    assert(from.resolve(name).startsWith(dir + sep), `Unexpected workspace resolution of ${name}`);
    const installed = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));
    assert.equal(installed.name, name);
    assert.equal(installed.version, version, `Reinstall ${name}`);
    packages[name] = { version, integrity };
  }
  for (const [parent, child] of [
    ['solid-js', '@solidjs/signals'],
    ['@solidjs/web', 'solid-js'],
    ['@solidjs/vite-plugin', '@solidjs/compiler'],
  ]) {
    assert.equal(
      createRequire(from.resolve(parent)).resolve(child),
      from.resolve(child),
      `Duplicate ${child} under ${parent}`,
    );
  }
  return {
    baseline: `Solid ${runtimeVersion}`,
    packages,
    fixtureSha256: fixtureHash.digest('hex'),
    lockSha256: hash(lockBytes),
    targetSha256: hash(targetBytes),
  };
}

export function verifySolidBuild(
  built: unknown = JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../dist/solid-target.json'), 'utf8'),
  ),
) {
  const target = verifySolidTarget();
  const {
    mode,
    build: { minify, target: jsTarget, modulePreload },
  } = productionConfig();
  const expected = {
    ...target,
    build: { mode, isProduction: true, minify, target: jsTarget, modulePreload },
  };
  assert.deepEqual(
    built,
    expected,
    'Rebuild the benchmark with the current lock and production settings',
  );
  return expected;
}

// The general runner uses an external preview. Its port may serve a different
// checkout or an older build than the files on disk.
export async function verifySolidPreview(base: string) {
  const response = await fetch(base + '/solid-target.json', {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  assert(response.ok, `Cannot read the preview build settings (HTTP ${response.status})`);
  return verifySolidBuild(await response.json());
}
