#!/usr/bin/env node
// SV2-016 — Published consumer upgrade (live npm -> candidate tarballs), Node/Edge/Worker/Deno
// host compatibility verification, and multi-engine real --app accessibility acceptance.
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import axe from 'axe-core';
import type { Browser, Page } from 'playwright';
import { browserEngines } from '../../../benchmark/tools/browser-engines.ts';

const execFileAsync = promisify(execFile);
const repo = resolve(import.meta.dirname, '../../..');
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('Run through npm run test:browser:sv2-016');

const npmEnv = { ...process.env };
for (const key of Object.keys(npmEnv)) {
  if (key.toLowerCase().startsWith('npm_config_')) delete npmEnv[key];
}

const RUNTIME_AND_BUILD_PACKAGES = [
  '@purityjs/core',
  '@purityjs/signals',
  '@purityjs/compiler',
  '@purityjs/router',
  '@purityjs/platform',
  '@purityjs/ssr',
  '@purityjs/vite-plugin',
] as const;

const DIRECT_APP_DEPS = [
  '@purityjs/core',
  '@purityjs/router',
  '@purityjs/platform',
  '@purityjs/ssr',
] as const;

function launch(args: string[], cwd: string, env = npmEnv, captureStdout = false) {
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout = captureStdout ? stdout + chunk : (stdout + chunk).slice(-16_000);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk).slice(-16_000);
  });
  return { child, stdout: () => stdout, output: () => stdout.slice(-16_000) + stderr };
}

async function stop(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((done) => child.once('close', () => done()));
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 10_000,
    });
    await new Promise<void>((done) => {
      killer.once('close', () => done());
      killer.once('error', () => done());
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill();
    }
  }
  await closed;
}

async function run(args: string[], cwd: string): Promise<string> {
  const command = launch(args, cwd, npmEnv, true);
  const timeout = new AbortController();
  try {
    const code = await Promise.race([
      new Promise<number>((done, reject) => {
        command.child.once('close', (value) => done(value ?? 1));
        command.child.once('error', reject);
      }),
      delay(300_000, undefined, { signal: timeout.signal }).then(async () => {
        await stop(command.child);
        throw new Error(`Command timed out\n${command.output()}`);
      }),
    ]);
    assert.equal(code, 0, command.output());
    return command.stdout();
  } finally {
    timeout.abort();
  }
}

async function sha256File(filePath: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(filePath))
    .digest('hex');
}

async function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      server.close(() => done(address.port));
    });
  });
}

async function waitForServer(
  origin: string,
  child: ChildProcess,
  log: () => string,
): Promise<void> {
  for (let i = 0; i < 80; i++) {
    assert.equal(child.exitCode, null, `Server exited early:\n${log()}`);
    try {
      const res = await fetch(`${origin}/`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return;
    } catch {
      // Server still starting.
    }
    await delay(250);
  }
  throw new Error(`Server failed to become ready at ${origin}\n${log()}`);
}

async function runAxe(page: Page, contextLabel: string): Promise<{ passes: number }> {
  await page.addScriptTag({ content: axe.source });
  const report = await page.evaluate(async () => {
    const checker = (globalThis as unknown as { axe: typeof axe }).axe;
    const res = await checker.run(document, {
      runOnly: {
        type: 'tag',
        values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'],
      },
    });
    return {
      passes: res.passes.length,
      violations: res.violations.map((v) => ({
        id: v.id,
        impact: v.impact,
        help: v.help,
        targets: v.nodes.map((n) => n.target.join(' > ')),
      })),
    };
  });
  assert.deepEqual(
    report.violations,
    [],
    `axe-core violations on ${contextLabel}: ${JSON.stringify(report.violations)}`,
  );
  return { passes: report.passes };
}

async function checkAccessibilityOnEngine(
  engineName: string,
  browser: Browser,
  origin: string,
): Promise<{
  engine: string;
  version: string;
  axeRoutesChecked: string[];
  minAxePasses: number;
  reflow320HorizontalOverflowPx: number;
  textResize200LabelScale: number;
  textResize200HeadingScale: number;
  forcedColorsOutlinePx: number;
}> {
  const pageErrors: string[] = [];
  let minAxePasses = Number.POSITIVE_INFINITY;
  const axeRoutesChecked: string[] = [];

  const page = await browser.newPage();
  page.on('pageerror', (err) => pageErrors.push(err.message));
  try {
    for (const [path, heading] of [
      ['/', 'Purity app'],
      ['/about', 'About'],
      ['/greeting', 'Send a greeting'],
    ] as const) {
      const res = await page.goto(`${origin}${path}`, { waitUntil: 'networkidle' });
      assert.equal(res?.status(), 200, `${engineName} expected 200 on ${path}`);
      await page.locator('h1').filter({ hasText: heading }).waitFor();
      const axeRes = await runAxe(page, `${engineName} ${path}`);
      minAxePasses = Math.min(minAxePasses, axeRes.passes);
      axeRoutesChecked.push(path);
    }

    // Keyboard-only invalid submit -> 422, focus kept on #name, role="alert", 0 axe violations.
    let reachedInput = false;
    for (let step = 0; step < 8; step++) {
      await page.keyboard.press('Tab');
      if (await page.evaluate(() => document.activeElement?.id === 'name')) {
        reachedInput = true;
        break;
      }
    }
    assert.ok(reachedInput, `${engineName}: Tab must reach #name on /greeting`);
    await page.keyboard.type('   ');
    const invalidRes = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/actions/greet'),
    );
    await page.keyboard.press('Enter');
    assert.equal((await invalidRes).status(), 422);
    await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('#name').getAttribute('aria-invalid'), 'true');
    assert.equal(
      await page.evaluate(() => document.activeElement?.id),
      'name',
      `${engineName}: focus must remain on invalid #name`,
    );
    const invalidAxe = await runAxe(page, `${engineName} /greeting (invalid 422)`);
    minAxePasses = Math.min(minAxePasses, invalidAxe.passes);

    // Keyboard-only retry -> valid submit -> role="status" announcement, 0 axe violations.
    await page.locator('#name').fill('Ada');
    await page.locator('#name').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => document.querySelector('[data-purity-form-status]')?.textContent === 'Hello, Ada!',
    );
    assert.equal(await page.getByRole('status').textContent(), 'Hello, Ada!');
    assert.equal(await page.locator('#name').getAttribute('aria-invalid'), null);
    const validAxe = await runAxe(page, `${engineName} /greeting (valid status)`);
    minAxePasses = Math.min(minAxePasses, validAxe.passes);
  } finally {
    await page.close();
  }

  // 320 CSS px reflow & 200% root text-size proxy on /greeting.
  const reflowPage = await browser.newPage({ viewport: { width: 320, height: 800 } });
  reflowPage.on('pageerror', (err) => pageErrors.push(err.message));
  let reflow320HorizontalOverflowPx = 0;
  let textResize200LabelScale = 0;
  let textResize200HeadingScale = 0;
  try {
    await reflowPage.goto(`${origin}/greeting`, { waitUntil: 'networkidle' });
    const measureLayout = () =>
      reflowPage.evaluate(() => {
        const overflow = Math.max(
          0,
          document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        return {
          overflow,
          labelFontPx: parseFloat(getComputedStyle(document.querySelector('label')!).fontSize),
          headingFontPx: parseFloat(getComputedStyle(document.querySelector('h1')!).fontSize),
        };
      });
    const before = await measureLayout();
    reflow320HorizontalOverflowPx = before.overflow;
    assert.equal(before.overflow, 0, `${engineName}: 320px viewport overflowed`);

    await reflowPage.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    const after = await measureLayout();
    assert.equal(after.overflow, 0, `${engineName}: 200% text-size at 320px overflowed`);
    textResize200LabelScale = Number((after.labelFontPx / before.labelFontPx).toFixed(2));
    textResize200HeadingScale = Number((after.headingFontPx / before.headingFontPx).toFixed(2));
    assert.ok(textResize200LabelScale >= 1.95 && textResize200HeadingScale >= 1.95);
  } finally {
    await reflowPage.close();
  }

  // Emulated forced-colors: active focus indicator visibility check.
  const fcPage = await browser.newPage({
    viewport: { width: 320, height: 800 },
    forcedColors: 'active',
  });
  fcPage.on('pageerror', (err) => pageErrors.push(err.message));
  let forcedColorsOutlinePx = 0;
  try {
    await fcPage.goto(`${origin}/greeting`, { waitUntil: 'networkidle' });
    for (let step = 0; step < 8; step++) {
      await fcPage.keyboard.press('Tab');
      if (await fcPage.evaluate(() => document.activeElement?.id === 'name')) break;
    }
    const focusState = await fcPage.evaluate(() => {
      const input = document.getElementById('name')!;
      const style = getComputedStyle(input);
      const rect = input.getBoundingClientRect();
      return {
        active: matchMedia('(forced-colors: active)').matches,
        focused: document.activeElement === input,
        outlineStyle: style.outlineStyle,
        outlineWidthPx: parseFloat(style.outlineWidth),
        inViewport:
          rect.right > 0 && rect.left < innerWidth && rect.bottom > 0 && rect.top < innerHeight,
      };
    });
    assert.equal(focusState.active, true);
    assert.equal(focusState.focused, true);
    assert.notEqual(focusState.outlineStyle, 'none');
    assert.ok(focusState.outlineWidthPx > 0);
    assert.equal(focusState.inViewport, true);
    forcedColorsOutlinePx = focusState.outlineWidthPx;
  } finally {
    await fcPage.close();
  }

  assert.deepEqual(pageErrors, [], `${engineName} page errors: ${pageErrors.join('; ')}`);
  console.log(
    `${engineName}: SV2-016 --app axe (${axeRoutesChecked.length} routes + 422/valid states, min ${minAxePasses} passes), keyboard, 320px/200%, forced-colors passed`,
  );
  return {
    engine: engineName,
    version: browser.version(),
    axeRoutesChecked,
    minAxePasses,
    reflow320HorizontalOverflowPx,
    textResize200LabelScale,
    textResize200HeadingScale,
    forcedColorsOutlinePx,
  };
}

const scratch = await mkdtemp(join(tmpdir(), 'purity-sv2-016-'));
const target = await realpath(scratch);
assert.equal(dirname(target), await realpath(tmpdir()));
assert.ok(basename(target).startsWith('purity-sv2-016-'));

try {
  // Phase A: Live npm published registry lookup + scaffold -> build -> verify -> upgrade to candidate tarballs.
  const publishedPackages: Record<string, { version: string; integrity: string }> = {};
  for (const pkg of [...RUNTIME_AND_BUILD_PACKAGES, '@purityjs/cli'] as const) {
    const version = (await run([npmCli!, 'view', pkg, 'version', '--prefer-online'], repo)).trim();
    assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/, `Invalid npm version for ${pkg}`);
    const integrity = (
      await run([npmCli!, 'view', `${pkg}@${version}`, 'dist.integrity', '--prefer-online'], repo)
    ).trim();
    assert.ok(integrity.startsWith('sha'), `Missing dist.integrity for ${pkg}@${version}`);
    publishedPackages[pkg] = { version, integrity };
  }

  await run(
    [
      npmCli!,
      'exec',
      '--yes',
      `--package=@purityjs/cli@${publishedPackages['@purityjs/cli'].version}`,
      '--',
      'purity',
      'app',
      '--app',
    ],
    target,
  );
  const project = join(target, 'app');
  await run([npmCli!, 'install', '--no-audit', '--no-fund'], project);
  const publishedLockSha256 = await sha256File(join(project, 'package-lock.json'));
  await run([npmCli!, 'run', 'build'], project);

  const prePort = await freePort();
  const preOrigin = `http://127.0.0.1:${prePort}`;
  const preServer = launch([npmCli!, 'start'], project, { ...npmEnv, PORT: String(prePort) });
  try {
    await waitForServer(preOrigin, preServer.child, preServer.output);
    for (const path of ['/', '/about', '/time', '/greeting']) {
      const res = await fetch(`${preOrigin}${path}`);
      assert.equal(res.status, 200, `Pre-upgrade published app expected 200 on ${path}`);
    }
    console.log(
      `Published npm @purityjs/cli@${publishedPackages['@purityjs/cli'].version} --app baseline passed`,
    );
  } finally {
    await stop(preServer.child);
  }

  // Pack candidate tarballs from workspace and upgrade the existing consumer project in place.
  const { version: candidateVersion } = JSON.parse(
    await readFile(join(repo, 'package.json'), 'utf8'),
  ) as { version: string };
  const candidateTarballs: Record<string, { filename: string; sha256: string; path: string }> = {};
  for (const pkg of RUNTIME_AND_BUILD_PACKAGES) {
    const out = await run(
      [npmCli!, 'pack', '--json', '--pack-destination', target, '-w', pkg],
      repo,
    );
    const packed = JSON.parse(out) as
      | Array<{ filename: string }>
      | Record<string, { filename: string }>;
    const info = Array.isArray(packed) ? packed[0] : packed[pkg];
    assert.ok(info?.filename, `Failed to pack ${pkg}`);
    const tgzPath = join(target, info.filename);
    candidateTarballs[pkg] = {
      filename: info.filename,
      sha256: await sha256File(tgzPath),
      path: tgzPath,
    };
  }

  const pkgJsonPath = join(project, 'package.json');
  const pkgJson = JSON.parse(await readFile(pkgJsonPath, 'utf8')) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    overrides?: Record<string, string>;
  };
  for (const dep of DIRECT_APP_DEPS) {
    pkgJson.dependencies[dep] = `file:${candidateTarballs[dep].path}`;
  }
  pkgJson.devDependencies['@purityjs/vite-plugin'] =
    `file:${candidateTarballs['@purityjs/vite-plugin'].path}`;
  pkgJson.overrides = Object.fromEntries(
    RUNTIME_AND_BUILD_PACKAGES.map((pkg) => [pkg, `file:${candidateTarballs[pkg].path}`]),
  );
  await writeFile(pkgJsonPath, JSON.stringify(pkgJson, null, 2) + '\n');

  await run([npmCli!, 'install', '--no-audit', '--no-fund'], project);
  const upgradedLockSha256 = await sha256File(join(project, 'package-lock.json'));
  for (const pkg of RUNTIME_AND_BUILD_PACKAGES) {
    const installed = JSON.parse(
      await readFile(join(project, 'node_modules', ...pkg.split('/'), 'package.json'), 'utf8'),
    ) as { version: string };
    assert.equal(
      installed.version,
      candidateVersion,
      `${pkg} did not upgrade to ${candidateVersion}`,
    );
  }
  await run([npmCli!, 'run', 'build'], project);

  const postPort = await freePort();
  const origin = `http://127.0.0.1:${postPort}`;
  const server = launch([npmCli!, 'start'], project, { ...npmEnv, PORT: String(postPort) });
  const a11yResults = [];
  try {
    await waitForServer(origin, server.child, server.output);

    // Phase B: Upgraded Node host HTTP/security/No-JS checks.
    for (const [path, marker] of [
      ['/', 'Purity app'],
      ['/about', '<div id="app">'],
      ['/time', '<main'],
      ['/posts/hello', '<main'],
      ['/greeting', 'data-purity-enhance'],
    ] as const) {
      const res = await fetch(`${origin}${path}`);
      assert.equal(res.status, 200);
      assert.ok((await res.text()).includes(marker));
    }
    assert.equal(
      (await fetch(`${origin}/actions/greet`, { method: 'POST', body: 'name=NoOrigin' })).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${origin}/actions/missing`, {
          method: 'POST',
          headers: { Origin: origin },
        })
      ).status,
      404,
    );
    const noJsInvalid = await fetch(`${origin}/actions/greet`, {
      method: 'POST',
      headers: { Origin: origin },
      body: new URLSearchParams({ name: '   ' }),
      redirect: 'manual',
    });
    assert.equal(noJsInvalid.status, 303);
    assert.match(noJsInvalid.headers.get('location') ?? '', /error=1/);

    // Phase C: Multi-engine real --app accessibility acceptance.
    for (const [, browserType] of browserEngines) {
      const browser = await browserType.launch();
      try {
        a11yResults.push(await checkAccessibilityOnEngine(browserType.name(), browser, origin));
      } finally {
        await browser.close();
      }
    }
  } finally {
    await stop(server.child);
  }

  // Phase D: Host adapter local compatibility checks (Vercel Edge isolate, CF Workers bundle, Deno bundle).
  for (const examplePkg of [
    'examples/ssr-stream-vercel-edge',
    'examples/ssr-stream-cf-workers',
    'examples/ssr-stream-deno',
  ] as const) {
    await run([npmCli!, 'run', 'build', '-w', examplePkg], repo);
    await run([npmCli!, 'run', 'test:compat', '-w', examplePkg], repo);
  }

  // Phase E: Archive optional report.
  const reportPath = process.env.PURITY_SV2_016_REPORT;
  if (reportPath) {
    const absReport = resolve(repo, reportPath);
    const { stdout: gitHead } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repo });
    const report = {
      schemaVersion: 1,
      gap: 'SV2-016',
      scope:
        'Live npm published --app baseline & integrity check, in-place consumer upgrade to candidate tarballs, Node/Vercel Edge/Cloudflare Workers/Deno local host compatibility checks, and multi-engine real --app accessibility acceptance (axe-core, keyboard, 320px reflow, 200% text-resize, forced-colors)',
      sourceRef: gitHead.trim(),
      node: process.version,
      publishedRegistry: {
        packages: publishedPackages,
        appLockfileSha256: publishedLockSha256,
      },
      candidateUpgrade: {
        version: candidateVersion,
        tarballs: Object.fromEntries(
          Object.entries(candidateTarballs).map(([k, v]) => [
            k,
            { filename: v.filename, sha256: v.sha256 },
          ]),
        ),
        appLockfileSha256: upgradedLockSha256,
      },
      hosts: {
        node: {
          verified: true,
          liveDeploymentVerified: false,
          checks: ['GET static/SSR', '403 Origin', '404 action', 'No-JS 303/422'],
        },
        vercelEdge: {
          verified: true,
          liveDeploymentVerified: false,
          runtime: '@vercel/node EdgeFunction + edge-runtime v8 isolate',
          checks: ['build', 'test:compat (/, /stream, /missing-path, mid-stream cancel)'],
        },
        cloudflareWorkers: {
          verified: true,
          liveDeploymentVerified: false,
          checks: [
            'build',
            'test:compat (0 node: imports, fetch /, /stream chunks, /missing-path, Request.signal mid-stream cancel)',
          ],
        },
        deno: {
          verified: true,
          liveDeploymentVerified: false,
          checks: [
            'build',
            'test:compat (0 node: imports, Deno.serve present; deno binary execution not run)',
          ],
        },
      },
      accessibility: a11yResults,
      notClaimed: [
        'Post-publish npm registry verification of candidate 0.6.0 tarballs (npm registry still serves 0.5.2 at measurement time)',
        'Live cloud deployment runs on Cloudflare Workers, Vercel Edge, or Deno Deploy (local isolate/bundle compat only)',
        'Actual NVDA, VoiceOver, OS High Contrast, and native 400% browser zoom verification (simulated 320px/200%/forced-colors + axe-core only)',
      ],
    };
    await writeFile(absReport, JSON.stringify(report, null, 2) + '\n');
    console.log(`Archived SV2-016 report to ${relative(repo, absReport)}`);
  }
} finally {
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
