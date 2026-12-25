#!/usr/bin/env node
// Exercise the published CLI and packages from outside the monorepo.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import type { BrowserType } from 'playwright';
import { browserEngines } from '../../../benchmark/tools/browser-engines.ts';
import { releaseDigest, verifyDigest } from '../../../scripts/release-digest.ts';

const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('Run this check through npm run test:published-cli');

type Mode = 'client' | 'ssr' | 'app';
const basePackages = ['@purityjs/cli', '@purityjs/core', '@purityjs/ssr', '@purityjs/vite-plugin'];
const splitPackages = [
  '@purityjs/signals',
  '@purityjs/compiler',
  '@purityjs/router',
  '@purityjs/platform',
];
const maxOutput = 16_000;
const requestedVersion = process.env.PURITY_SMOKE_VERSION;
if (requestedVersion) {
  assert.match(requestedVersion, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
}

const npmEnv = { ...process.env };
for (const key of Object.keys(npmEnv)) {
  if (key.toLowerCase().startsWith('npm_config_')) delete npmEnv[key];
}

function collect(child: ChildProcess): { output: () => string; stdout: () => string } {
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout = (stdout + chunk.toString()).slice(-maxOutput);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-maxOutput);
  });
  return { output: () => `${stdout}\n${stderr}`, stdout: () => stdout };
}

async function runNpm(args: string[], cwd: string, timeoutMs = 300_000): Promise<string> {
  const child = spawn(process.execPath, [npmCli!, ...args], {
    cwd,
    env: npmEnv,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const log = collect(child);
  const timeout = new AbortController();
  try {
    const code = await Promise.race([
      new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (result) => resolve(result ?? 1));
      }),
      delay(timeoutMs, undefined, { signal: timeout.signal }).then(async () => {
        await stopProcessTree(child, true);
        throw new Error(`npm ${args.join(' ')} timed out\n${log.output()}`);
      }),
    ]);
    if (code !== 0) {
      throw new Error(`npm ${args.join(' ')} exited ${code}\n${log.output()}`);
    }
    return log.stdout();
  } finally {
    timeout.abort();
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not allocate a preview port'));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

async function waitForPreview(url: string, child: ChildProcess, log: () => string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (child.exitCode !== null) throw new Error(`Preview exited early\n${log()}`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return;
    } catch {
      // The server may still be starting.
    }
    await delay(250);
  }
  throw new Error(`Preview did not become ready: ${url}\n${log()}`);
}

async function stopProcessTree(child: ChildProcess, force = false): Promise<void> {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 10_000,
    });
    await new Promise<void>((resolve) => {
      killer.once('error', () => resolve());
      killer.once('close', () => resolve());
    });
  } else {
    try {
      process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
    } catch {
      child.kill();
    }
  }
}

async function checkBrowser(
  browserType: BrowserType,
  mode: Mode,
  url: string,
  expectNodeRetention: boolean,
): Promise<void> {
  const browser = await browserType.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    if (mode === 'app') {
      const aboutRes = await page.goto(new URL('about', url).href, { waitUntil: 'networkidle' });
      assert.equal(aboutRes?.status(), 200);
      await page.locator('h1').filter({ hasText: 'About' }).waitFor();
      const greetingRes = await page.goto(new URL('greeting', url).href, {
        waitUntil: 'networkidle',
      });
      assert.equal(greetingRes?.status(), 200);
      await page.getByLabel('Your name').fill('   ');
      const invalidRes = page.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().endsWith('/actions/greet'),
      );
      await page.getByRole('button', { name: 'Send greeting' }).click();
      assert.equal((await invalidRes).status(), 422);
      await page.getByRole('alert').waitFor();
      assert.equal(await page.getByLabel('Your name').getAttribute('aria-invalid'), 'true');
      await page.getByLabel('Your name').fill('Ada');
      await page.getByRole('button', { name: 'Send greeting' }).click();
      await page.waitForFunction(
        () => document.querySelector('[data-purity-form-status]')?.textContent === 'Hello, Ada!',
      );
      assert.equal(await page.getByRole('status').textContent(), 'Hello, Ada!');
      assert.deepEqual(errors, []);
      console.log(
        `${mode} ${browserType.name()}: mixed-delivery --app greeting enhancement passed`,
      );
      return;
    }
    let releaseScripts: (() => void) | undefined;
    if (expectNodeRetention) {
      const scriptsReleased = new Promise<void>((resolve) => {
        releaseScripts = resolve;
      });
      await page.route(
        (requestUrl) => requestUrl.pathname.endsWith('.js'),
        async (route) => {
          await scriptsReleased;
          await route.continue();
        },
      );
    }
    let originalHost;
    let originalButton;
    try {
      const response = await page.goto(url, {
        waitUntil: expectNodeRetention ? 'commit' : 'networkidle',
      });
      assert.equal(response?.status(), 200);
      if (expectNodeRetention) {
        originalHost = await page.locator('p-counter').elementHandle();
        originalButton = await page.locator('p-counter button').elementHandle();
        assert.ok(originalHost && originalButton, 'SSR must provide a button before hydration');
      }
    } finally {
      releaseScripts?.();
    }
    if (expectNodeRetention) {
      await page.waitForLoadState('networkidle');
      assert.deepEqual(
        await page.evaluate(
          ({ host, button }) => ({
            host: host === document.querySelector('p-counter'),
            button:
              button === document.querySelector('p-counter')?.shadowRoot?.querySelector('button'),
          }),
          { host: originalHost, button: originalButton },
        ),
        { host: true, button: true },
        'hydration must retain the server-rendered host and button',
      );
    }
    const counter = page.locator('p-counter p');
    await counter.waitFor();
    assert.match((await counter.textContent()) ?? '', /Count:\s*0/);
    const button = page.locator('p-counter button').first();
    await button.click();
    await page.waitForFunction(() =>
      document
        .querySelector('p-counter')
        ?.shadowRoot?.querySelector('p')
        ?.textContent?.includes('Count: 1'),
    );
    assert.match((await counter.textContent()) ?? '', /Count:\s*1/);
    assert.deepEqual(errors, []);
    console.log(`${mode} ${browserType.name()}: production preview and first click passed`);
  } finally {
    await browser.close();
  }
}

async function checkProject(
  root: string,
  mode: Mode,
  versions: Map<string, string>,
  lockfiles: Map<Mode, string>,
): Promise<void> {
  const name = `purity-smoke-${mode}`;
  await runNpm(
    [
      'exec',
      '--yes',
      `--package=@purityjs/cli@${versions.get('@purityjs/cli')}`,
      '--',
      'purity',
      name,
      ...(mode === 'ssr' ? ['--ssr'] : mode === 'app' ? ['--app'] : []),
    ],
    root,
  );
  const project = join(root, name);
  const manifest = JSON.parse(await readFile(join(project, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  const directPackages =
    mode === 'app'
      ? [
          '@purityjs/core',
          '@purityjs/router',
          '@purityjs/platform',
          '@purityjs/ssr',
          '@purityjs/vite-plugin',
        ]
      : ['@purityjs/core', '@purityjs/vite-plugin', ...(mode === 'ssr' ? ['@purityjs/ssr'] : [])];
  for (const pkg of directPackages) {
    const spec = manifest.dependencies[pkg] ?? manifest.devDependencies[pkg];
    assert.ok(spec && !spec.startsWith('file:'), `${pkg} must come from npm`);
  }
  await runNpm(['install', '--no-audit', '--no-fund'], project);
  const lockBytes = await readFile(join(project, 'package-lock.json'));
  lockfiles.set(mode, createHash('sha256').update(lockBytes).digest('hex'));
  for (const pkg of directPackages) {
    const installed = JSON.parse(
      await readFile(join(project, 'node_modules', ...pkg.split('/'), 'package.json'), 'utf8'),
    ) as { version: string };
    assert.equal(
      installed.version,
      versions.get(pkg),
      `${pkg} does not match the checked published version`,
    );
  }
  if (versions.has('@purityjs/signals')) {
    const transitivePackages = ['@purityjs/signals', '@purityjs/compiler', '@purityjs/router'];
    const tree = JSON.parse(
      await runNpm(['ls', '--json', '--all', ...transitivePackages], project),
    ) as { dependencies?: Record<string, unknown> };
    const found = new Map<string, Set<string>>();
    const visit = (node: { dependencies?: Record<string, unknown> }): void => {
      for (const [dependencyName, value] of Object.entries(node.dependencies ?? {})) {
        if (!value || typeof value !== 'object') continue;
        const dependency = value as { version?: string; dependencies?: Record<string, unknown> };
        if (transitivePackages.includes(dependencyName) && dependency.version) {
          const installed = found.get(dependencyName) ?? new Set<string>();
          installed.add(dependency.version);
          found.set(dependencyName, installed);
        }
        visit(dependency);
      }
    };
    visit(tree);
    for (const pkg of transitivePackages) {
      assert.deepEqual([...(found.get(pkg) ?? [])], [versions.get(pkg)], `${pkg} version mismatch`);
    }
  }
  await runNpm(['run', 'build'], project);

  const port = await freePort();
  const url = `http://127.0.0.1:${port}/`;
  const args = [
    'run',
    mode !== 'client' && manifest.scripts.start ? 'start' : 'preview',
    ...(mode === 'client'
      ? ['--', '--host', '127.0.0.1', '--port', String(port), '--strictPort']
      : []),
  ];
  const preview = spawn(process.execPath, [npmCli!, ...args], {
    cwd: project,
    env: { ...npmEnv, ...(mode !== 'client' ? { PORT: String(port) } : {}) },
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const log = collect(preview);
  try {
    await waitForPreview(url, preview, log.output);
    if (mode === 'ssr') {
      const html = await (await fetch(url)).text();
      assert.match(html, /shadowrootmode="open"/);
      assert.match(html, /Count:\s*<!--\[-->0<!--\]-->/);
      assert.match(html, /<button[^>]*>\+1<\/button>/);
    } else if (mode === 'app') {
      for (const [path, marker] of [
        ['/', 'Purity app'],
        ['/about', '<div id="app">'],
        ['/time', '<main'],
        ['/posts/hello', '<main'],
        ['/greeting', 'data-purity-enhance'],
      ] as const) {
        const res = await fetch(new URL(path, url));
        assert.equal(res.status, 200, `Expected 200 on ${path}`);
        const text = await res.text();
        assert.ok(text.includes(marker), `Expected "${marker}" in ${path}`);
      }
    }
    // 0.2.3 predates the AOT DSD fix; releases from 0.2.4 must retain nodes.
    const versionParts = /^(\d+)\.(\d+)\.(\d+)/.exec(versions.get('@purityjs/core')!);
    assert.ok(versionParts);
    const [, major, minor, patch] = versionParts.map(Number);
    const expectNodeRetention =
      mode === 'ssr' && (major > 0 || minor > 2 || (minor === 2 && patch >= 4));
    for (const [, browserType] of browserEngines) {
      await checkBrowser(browserType, mode, url, expectNodeRetention);
    }
  } finally {
    await stopProcessTree(preview);
  }
}

const root = await mkdtemp(join(tmpdir(), 'purity-published-smoke-'));
const target = await realpath(root);
const tempRoot = await realpath(tmpdir());
assert.ok(
  dirname(target) === tempRoot && basename(target).startsWith('purity-published-smoke-'),
  `Unexpected smoke directory: ${target}`,
);
try {
  const versions = new Map<string, string>();
  const integrities = new Map<string, string>();
  const lockfiles = new Map<Mode, string>();
  for (const pkg of basePackages) {
    const spec = requestedVersion ? `${pkg}@${requestedVersion}` : pkg;
    const version = (await runNpm(['view', spec, 'version', '--prefer-online'], root)).trim();
    assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/, `Invalid npm version for ${pkg}`);
    const integrity = (
      await runNpm(['view', `${pkg}@${version}`, 'dist.integrity', '--prefer-online'], root)
    ).trim();
    assert.ok(integrity.startsWith('sha'), `Missing dist.integrity for ${pkg}@${version}`);
    versions.set(pkg, version);
    integrities.set(pkg, integrity);
  }
  // Releases before the package split have no separate signals/compiler/router/platform.
  const cliVersion = versions.get('@purityjs/cli')!;
  const [major, minor] = cliVersion.split('.').map(Number);
  if (major > 0 || minor >= 5) {
    for (const pkg of splitPackages) {
      const spec = requestedVersion ? `${pkg}@${requestedVersion}` : pkg;
      const version = (await runNpm(['view', spec, 'version', '--prefer-online'], root)).trim();
      assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/, `Invalid npm version for ${pkg}`);
      const integrity = (
        await runNpm(['view', `${pkg}@${version}`, 'dist.integrity', '--prefer-online'], root)
      ).trim();
      assert.ok(integrity.startsWith('sha'), `Missing dist.integrity for ${pkg}@${version}`);
      versions.set(pkg, version);
      integrities.set(pkg, integrity);
    }
  }
  if (process.env.PURITY_RELEASE_DIGEST !== undefined) {
    assert(requestedVersion, 'Missing release version');
    const report = [...versions].map(([name, version]) => ({
      name,
      version,
      integrity: integrities.get(name)!,
    }));
    verifyDigest(releaseDigest(report, requestedVersion), process.env.PURITY_RELEASE_DIGEST);
  }
  console.log(
    `Published packages: ${[...versions].map(([pkg, version]) => `${pkg}@${version} (${integrities.get(pkg)!.slice(0, 18)}...)`).join(', ')}`,
  );
  await checkProject(root, 'client', versions, lockfiles);
  await checkProject(root, 'ssr', versions, lockfiles);
  if (major > 0 || minor >= 5) {
    await checkProject(root, 'app', versions, lockfiles);
  }
  console.log(
    `Published lockfile SHA-256: ${[...lockfiles].map(([m, sha]) => `${m}=${sha.slice(0, 16)}`).join(', ')}`,
  );
} finally {
  // Only remove the specific directory created by mkdtemp under the OS temp root.
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
