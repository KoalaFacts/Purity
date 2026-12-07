#!/usr/bin/env node
// SV2-012: Install candidate @purityjs/* tarballs outside the monorepo, build an
// app with lazy file-system routes + lazy/streamed islands + SSR under default
// strictAot, reject actionable negative builds, audit every emitted client chunk,
// and exercise the production server under restrictive CSP policies.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { parseSync } from 'oxc-parser';
import type { BrowserType, Page } from 'playwright';
import { browserEngines } from '../../../benchmark/tools/browser-engines.ts';

const repo = resolve(import.meta.dirname, '../../..');
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('Run through npm run test:browser:strict-aot-csp');

const COMPILER_REFS = [
  '@purityjs/compiler',
  '@purityjs/core/jit-client',
  '@purityjs/core/jit',
  '@purityjs/ssr',
] as const;

const CLIENT_PACKAGES = [
  '@purityjs/core',
  '@purityjs/platform',
  '@purityjs/router',
  '@purityjs/signals',
] as const;
const SERVER_PACKAGES = ['@purityjs/compiler', '@purityjs/ssr'] as const;
const ALL_PACKAGES = [...CLIENT_PACKAGES, ...SERVER_PACKAGES, '@purityjs/vite-plugin'] as const;

const STRICT_BUFFERED_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

const npmEnv: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(npmEnv)) {
  if (key.toLowerCase().startsWith('npm_config_')) delete npmEnv[key];
}

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

function collectOutput(child: ChildProcess, fullStdout: boolean) {
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout = fullStdout ? stdout + chunk.toString() : (stdout + chunk.toString()).slice(-16_000);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-16_000);
  });
  return { stdout: () => stdout, stderr: () => stderr };
}

async function stopTree(child: ChildProcess, force = false): Promise<void> {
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
      process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
    } catch {
      child.kill(force ? 'SIGKILL' : 'SIGTERM');
    }
  }
  await closed;
}

async function execCmd(
  bin: string,
  args: string[],
  cwd: string,
  allowFailure = false,
  fullStdout = false,
): Promise<CommandResult> {
  const child = spawn(bin, args, {
    cwd,
    env: npmEnv,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const out = collectOutput(child, fullStdout);
  const timeout = new AbortController();
  let code: number;
  try {
    code = await Promise.race([
      new Promise<number>((done, reject) => {
        child.once('close', (value) => done(value ?? 1));
        child.once('error', reject);
      }),
      delay(300_000, undefined, { signal: timeout.signal }).then(async () => {
        await stopTree(child, true);
        throw new Error(
          `Command timed out: ${bin} ${args.join(' ')}\n${out.stdout()}\n${out.stderr()}`,
        );
      }),
    ]);
  } finally {
    timeout.abort();
  }
  if (!allowFailure && code !== 0) {
    throw new Error(
      `Command failed (${code}): ${bin} ${args.join(' ')}\n${out.stdout()}\n${out.stderr()}`,
    );
  }
  return { code, stdout: out.stdout(), stderr: out.stderr() };
}

async function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('No free port'));
      server.close(() => done(address.port));
    });
  });
}

async function collectFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await collectFiles(full)));
    else files.push(full);
  }
  return files;
}

function walkAst(node: unknown, visit: (obj: Record<string, unknown>) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj.type === 'string') visit(obj);
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') walkAst(val, visit);
  }
}

function auditClientChunkAst(file: string, code: string) {
  const { program } = parseSync(file, code, { preserveParens: false });
  let functionCalls = 0;
  let evalCalls = 0;
  const compilerRefs: string[] = [];
  walkAst(program, (node) => {
    const callee = node.callee as Record<string, unknown> | undefined;
    if (
      (node.type === 'NewExpression' || node.type === 'CallExpression') &&
      callee?.type === 'Identifier'
    ) {
      if (callee.name === 'Function') functionCalls++;
      if (callee.name === 'eval') evalCalls++;
    }
    const text =
      node.type === 'Literal' && typeof node.value === 'string'
        ? node.value
        : node.type === 'TemplateLiteral' &&
            Array.isArray(node.expressions) &&
            node.expressions.length === 0 &&
            Array.isArray(node.quasis) &&
            node.quasis.length === 1
          ? ((node.quasis[0] as { value?: { cooked?: unknown } })?.value?.cooked as
              | string
              | undefined)
          : undefined;
    if (typeof text === 'string') {
      for (const ref of COMPILER_REFS) {
        if (text.includes(ref)) compilerRefs.push(text);
      }
    }
  });
  return { functionCalls, evalCalls, compilerRefs };
}

async function scaffoldApp(project: string, pkgManifest: Record<string, unknown>): Promise<void> {
  await mkdir(join(project, 'src/pages/items'), { recursive: true });
  await mkdir(join(project, 'src/islands'), { recursive: true });
  await mkdir(join(project, 'src/utils'), { recursive: true });

  await writeFile(join(project, 'package.json'), JSON.stringify(pkgManifest, null, 2) + '\n');

  await writeFile(
    join(project, 'vite.config.ts'),
    [
      "import { purity } from '@purityjs/vite-plugin';",
      "import { defineConfig } from 'vite';",
      '',
      'export default defineConfig({',
      "  plugins: [purity({ hydratable: true, routes: { dir: 'src/pages' } })],",
      '  build: {',
      '    manifest: true,',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'index.html'),
    [
      '<!doctype html>',
      '<html lang="en">',
      '  <head>',
      '    <meta charset="utf-8" />',
      '    <title>SV2-012 Strict AOT CSP App</title>',
      '  </head>',
      '  <body>',
      '    <script type="module" src="/src/entry-client.ts"></script>',
      '  </body>',
      '</html>',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/utils/format.ts'),
    'export const formatCount = (label: string, n: number): string => `${label}: ${n}`;\n',
  );

  await writeFile(
    join(project, 'src/pages/index.ts'),
    [
      "import { state } from '@purityjs/core';",
      "import { html } from '@purityjs/core/jit';",
      "import { formatCount } from '../utils/format.ts';",
      '',
      'export default function HomePage() {',
      '  const hits = state(0);',
      '  return html`<section id="home-page">',
      '    <h2>Home Route</h2>',
      '    <button id="home-btn" @click=${() => hits(hits() + 1)}>${() => formatCount("Home hits", hits())}</button>',
      '  </section>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/pages/about.ts'),
    [
      "import { state } from '@purityjs/core';",
      "import { html } from '@purityjs/core/jit';",
      "import { formatCount } from '../utils/format.ts';",
      '',
      'export default function AboutPage() {',
      '  const clicks = state(0);',
      '  return html`<section id="about-page">',
      '    <h2>About Route</h2>',
      '    <button id="about-btn" @click=${() => clicks(clicks() + 1)}>${() => formatCount("About clicks", clicks())}</button>',
      '  </section>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/pages/items/[id].ts'),
    [
      "import { state } from '@purityjs/core';",
      "import { html } from '@purityjs/core/jit';",
      "import { currentPath, matchRoute } from '@purityjs/router';",
      '',
      'export default function ItemPage(params?: { id?: string }) {',
      '  const likes = state(0);',
      '  const itemId = params?.id ?? matchRoute("/items/:id", currentPath())?.params.id ?? "unknown";',
      '  return html`<section id="item-page">',
      '    <h2>Item ${itemId}</h2>',
      '    <button id="item-btn" @click=${() => likes(likes() + 1)}>${() => `Item #${itemId} likes: ${likes()}`}</button>',
      '  </section>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/islands/counter.ts'),
    [
      "import { state } from '@purityjs/core';",
      "import { html } from '@purityjs/core/jit';",
      "import { island } from '@purityjs/platform/islands';",
      "import { formatCount } from '../utils/format.ts';",
      '',
      'export const LazyCounter = island(',
      '  () => {',
      '    const count = state(0);',
      '    return html`<button id="lazy-counter-btn" @click=${() => count(count() + 1)}>${() => formatCount("Lazy counter", count())}</button>`;',
      '  },',
      "  { name: 'lazy-counter', hydrate: 'interact' },",
      ');',
      '',
      'export default LazyCounter;',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/islands/stream-badge.ts'),
    [
      "import { resource, state } from '@purityjs/core';",
      "import { html } from '@purityjs/core/jit';",
      "import { island } from '@purityjs/platform/islands';",
      '',
      'export const StreamBadge = island(',
      '  () => {',
      '    const count = state(0);',
      '    const data = resource(',
      '      () => {',
      '        (globalThis as { __badgeFetches?: number }).__badgeFetches =',
      '          ((globalThis as { __badgeFetches?: number }).__badgeFetches ?? 0) + 1;',
      "        return Promise.resolve('client-refetch');",
      '      },',
      "      { key: 'stream-badge-data' },",
      '    );',
      '    return html`<button id="stream-badge-btn" @click=${() => count(count() + 1)}>${() => `${data() ?? ""}:${count()}`}</button>`;',
      '  },',
      "  { name: 'stream-badge', hydrate: 'load' },",
      ');',
      '',
      'export default StreamBadge;',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/app.ts'),
    [
      "import { match, state } from '@purityjs/core';",
      "import { html } from '@purityjs/core/jit';",
      "import { asyncRoute, currentPath, matchRoute } from '@purityjs/router';",
      "import { routes } from 'purity:routes';",
      '',
      'export function App() {',
      '  const shellClicks = state(0);',
      '  const routeCases: Record<string, () => unknown> = {};',
      '  for (const entry of routes) {',
      '    routeCases[entry.pattern] = () => {',
      '      const m = matchRoute(entry.pattern, currentPath());',
      '      return html`<div class="route-view">${asyncRoute(entry, m?.params ?? {})}</div>`;',
      '    };',
      '  }',
      '  const activePattern = () => {',
      '    const p = currentPath();',
      '    for (const entry of routes) {',
      '      if (matchRoute(entry.pattern, p)) return entry.pattern;',
      '    }',
      "    return '__404__';",
      '  };',
      '  return html`<div id="shell">',
      '    <input id="shell-input" value="initial" />',
      '    <button id="shell-btn" @click=${() => shellClicks(shellClicks() + 1)}>${() => shellClicks()}</button>',
      '    <nav>',
      '      <a id="nav-home" href="/">Home</a>',
      '      <a id="nav-about" href="/about">About</a>',
      '      <a id="nav-item" href="/items/42">Item 42</a>',
      '    </nav>',
      '    <main id="route-outlet">${match(activePattern, routeCases, () => html`<p id="not-found">404</p>`)}</main>',
      '  </div>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/stream-main.ts'),
    [
      "import { resource, state, suspense } from '@purityjs/core';",
      "import { html } from '@purityjs/core/jit';",
      '',
      'export function StreamMain() {',
      '  const clicks = state(0);',
      '  return html`<main id="stream-main">',
      '    <button id="stream-shell-btn" @click=${() => clicks(clicks() + 1)}>${() => clicks()}</button>',
      '    ${suspense(',
      '      () => {',
      '        const slow = resource(() => Promise.resolve("slow-ready"), { key: "slow-res" });',
      '        const c = state(0);',
      '        return html`<section id="slow-sec"><button id="slow-btn" @click=${() => c(c() + 1)}>${() => `${slow() ?? ""}:${c()}`}</button></section>`;',
      '      },',
      '      () => html`<span id="slow-fb">Pending Slow</span>`,',
      '    )}',
      '  </main>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/entry-client.ts'),
    [
      "import { hydrate } from '@purityjs/core';",
      "import { observeIslands } from '@purityjs/platform/islands';",
      "import { hydrateStream } from '@purityjs/platform/streaming';",
      "import { interceptLinks } from '@purityjs/router';",
      "import { App } from './app.ts';",
      "import { StreamMain } from './stream-main.ts';",
      '',
      'const win = globalThis as {',
      '  __cspViolations?: number;',
      '  __badgeFetches?: number;',
      '  __badgeMounted?: boolean;',
      '  __appReady?: boolean;',
      '};',
      'win.__cspViolations = 0;',
      'win.__badgeFetches = 0;',
      'win.__badgeMounted = false;',
      "document.addEventListener('securitypolicyviolation', () => {",
      '  win.__cspViolations = (win.__cspViolations ?? 0) + 1;',
      '});',
      '',
      "if (window.location.pathname === '/stream') {",
      "  const host = document.getElementById('stream-app');",
      '  if (host) hydrateStream(host, StreamMain);',
      "  const islandRoot = document.getElementById('stream-islands');",
      '  if (islandRoot) {',
      '    observeIslands(',
      "      { 'stream-badge': () => import('./islands/stream-badge.ts') },",
      '      {',
      '        root: islandRoot,',
      '        onMount: () => {',
      '          win.__badgeMounted = true;',
      '        },',
      '      },',
      '    );',
      '  }',
      '} else {',
      "  const appHost = document.getElementById('app');",
      '  if (appHost) hydrate(appHost, App);',
      '  interceptLinks();',
      "  const islandsHost = document.getElementById('islands');",
      '  if (islandsHost) {',
      "    observeIslands({ 'lazy-counter': () => import('./islands/counter.ts') }, { root: islandsHost });",
      '  }',
      '}',
      'win.__appReady = true;',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/entry-server.ts'),
    [
      "import { resource, suspense } from '@purityjs/core';",
      "import { html, renderToStream, renderToString } from '@purityjs/ssr';",
      "import { boundaryConcurrency } from '@purityjs/ssr/concurrency';",
      "import { App } from './app.ts';",
      "import { LazyCounter } from './islands/counter.ts';",
      "import { StreamBadge } from './islands/stream-badge.ts';",
      '',
      'export async function renderPage(request: Request, entrySrc: string): Promise<string> {',
      '  const appHtml = await renderToString(App, { request });',
      '  const islandsHtml = await renderToString(LazyCounter, { request });',
      '  return `<!doctype html><html><head><meta charset="utf-8" /><script type="module" src="${entrySrc}"></script></head><body><div id="app">${appHtml}</div><div id="islands">${islandsHtml}</div></body></html>`;',
      '}',
      '',
      'export function renderStreamPage(',
      '  request: Request,',
      '  entrySrc: string,',
      '  nonce: string,',
      '  slowPromise: Promise<string>,',
      '): ReadableStream<Uint8Array> {',
      '  return renderToStream(',
      '    () =>',
      '      html`<div id="stream-app"><main id="stream-main"><button id="stream-shell-btn">${() => 0}</button>${suspense(',
      '        () => html`<section id="slow-sec"><button id="slow-btn">${`${resource(() => slowPromise, { key: "slow-res" })()}:0`}</button></section>`,',
      '        () => html`<span id="slow-fb">Pending Slow</span>`,',
      '      )}</main></div><div id="stream-islands">${suspense(',
      '        () => html`<div id="fast-isl">${resource(() => new Promise<string>((r) => setTimeout(() => r("badge-primed"), 25)), { key: "stream-badge-data" })() && StreamBadge()}</div>`,',
      '        () => html`<span id="fast-fb">Pending Island</span>`,',
      '      )}</div>`,',
      '    {',
      '      request,',
      '      nonce,',
      '      timeout: 30_000,',
      '      boundaries: boundaryConcurrency(2),',
      '      bootstrapModules: [entrySrc],',
      '    },',
      '  );',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'server.mjs'),
    [
      "import { randomBytes } from 'node:crypto';",
      "import { readFile, realpath, stat } from 'node:fs/promises';",
      "import { createServer } from 'node:http';",
      "import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';",
      "import { fileURLToPath, pathToFileURL } from 'node:url';",
      '',
      'const __dirname = dirname(fileURLToPath(import.meta.url));',
      'const clientDir = resolve(__dirname, "dist/client");',
      'const realClientDir = await realpath(clientDir);',
      'const manifest = JSON.parse(await readFile(join(realClientDir, ".vite/manifest.json"), "utf8"));',
      'const entrySrc = "/" + manifest["index.html"].file;',
      'const { renderPage, renderStreamPage } = await import(',
      '  pathToFileURL(resolve(__dirname, "dist/server/entry-server.js")).href',
      ');',
      '',
      'const MIME = {',
      '  ".css": "text/css; charset=utf-8",',
      '  ".js": "text/javascript; charset=utf-8",',
      '  ".json": "application/json; charset=utf-8",',
      '  ".mjs": "text/javascript; charset=utf-8",',
      '};',
      '',
      'let releaseSlow = null;',
      'const makeSlow = () => new Promise((r) => { releaseSlow = r; });',
      '',
      'const server = createServer(async (req, res) => {',
      '  try {',
      '    const url = new URL(req.url ?? "/", "http://127.0.0.1");',
      '    if (url.pathname === "/release-slow") {',
      '      releaseSlow?.("slow-ready");',
      '      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("ok");',
      '      return;',
      '    }',
      '    if (url.pathname.startsWith("/assets/")) {',
      '      const candidate = resolve(realClientDir, "." + decodeURIComponent(url.pathname));',
      '      const rel = relative(realClientDir, candidate);',
      '      if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {',
      '        res.writeHead(400).end("Bad Request");',
      '        return;',
      '      }',
      '      const realFile = await realpath(candidate).catch(() => null);',
      '      const info = realFile ? await stat(realFile).catch(() => null) : null;',
      '      if (!realFile || !info?.isFile()) {',
      '        res.writeHead(404).end("Not Found");',
      '        return;',
      '      }',
      '      res.writeHead(200, { "content-type": MIME[extname(realFile)] ?? "application/octet-stream" });',
      '      res.end(await readFile(realFile));',
      '      return;',
      '    }',
      '    if (url.pathname === "/stream") {',
      '      const nonce = randomBytes(12).toString("base64url");',
      "      const csp = `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`;",
      '      res.writeHead(200, {',
      '        "content-type": "text/html; charset=utf-8",',
      '        "x-content-type-options": "nosniff",',
      '        "cache-control": "no-store",',
      '        "content-security-policy": csp,',
      '      });',
      '      res.flushHeaders();',
      '      res.write("<!doctype html><html><head><meta charset=\\"utf-8\\" /><!-- " + " ".repeat(1024) + " --></head><body>");',
      '      const slowPromise = makeSlow();',
      '      const stream = renderStreamPage(new Request(url.href), entrySrc, nonce, slowPromise);',
      '      const reader = stream.getReader();',
      '      res.on("close", () => {',
      '        if (!res.writableEnded) {',
      '          releaseSlow?.("aborted");',
      '          reader.cancel().catch(() => {});',
      '        }',
      '      });',
      '      while (true) {',
      '        const { value, done } = await reader.read();',
      '        if (done) break;',
      '        res.write(value);',
      '      }',
      '      res.end("</body></html>");',
      '      return;',
      '    }',
      '    const html = await renderPage(new Request(url.href), entrySrc);',
      '    res.writeHead(200, {',
      '      "content-type": "text/html; charset=utf-8",',
      `      "content-security-policy": ${JSON.stringify(STRICT_BUFFERED_CSP)},`,
      '    });',
      '    res.end(html);',
      '  } catch (err) {',
      '    console.error(err);',
      '    if (!res.headersSent) res.writeHead(500);',
      '    res.end("Internal Server Error");',
      '  }',
      '});',
      '',
      'const port = Number(process.env.PORT ?? 0);',
      'server.listen(port, "127.0.0.1", () => {',
      '  const addr = server.address();',
      '  console.log(`SV2_012_LISTENING:${addr.port}`);',
      '});',
      '',
    ].join('\n'),
  );
}

async function runNegativeBuildChecks(project: string, viteBin: string) {
  await writeFile(
    join(project, 'src/neg-jit-lazy.ts'),
    "import { html as jitTag } from '@purityjs/core/jit';\nexport const bad = () => jitTag`<p>jit</p>`;\n",
  );
  await writeFile(
    join(project, 'src/neg-jit-entry.ts'),
    "import { html } from '@purityjs/core/jit';\ndocument.body.append(html`<main>ok</main>`);\n(globalThis as { __neg?: unknown }).__neg = () => import('./neg-jit-lazy.ts').then((m) => m.bad());\n",
  );
  await writeFile(
    join(project, 'vite.neg-jit.config.ts'),
    "import { purity } from '@purityjs/vite-plugin';\nimport { defineConfig } from 'vite';\nexport default defineConfig({ plugins: [purity({ hydratable: true })], build: { outDir: 'dist-neg-jit', rolldownOptions: { input: 'src/neg-jit-entry.ts' } } });\n",
  );
  const jitNeg = await execCmd(
    process.execPath,
    [viteBin, 'build', '-c', 'vite.neg-jit.config.ts'],
    project,
    true,
  );
  assert.notEqual(jitNeg.code, 0, 'Retained JIT compiler in lazy chunk must fail Vite build');
  const jitOutput = `${jitNeg.stdout}\n${jitNeg.stderr}`;
  assert.match(jitOutput, /strictAot[\s\S]*runtime compil/);
  assert.match(jitOutput, /neg-jit-lazy/);

  await writeFile(
    join(project, 'src/neg-syntax-lazy.ts'),
    "import { html } from '@purityjs/core/jit';\nexport const broken = () => html`<my:component/>`;\n",
  );
  await writeFile(
    join(project, 'src/neg-syntax-entry.ts'),
    "import { html } from '@purityjs/core/jit';\ndocument.body.append(html`<main>ok</main>`);\n(globalThis as { __neg?: unknown }).__neg = () => import('./neg-syntax-lazy.ts').then((m) => m.broken());\n",
  );
  await writeFile(
    join(project, 'vite.neg-syntax.config.ts'),
    "import { purity } from '@purityjs/vite-plugin';\nimport { defineConfig } from 'vite';\nexport default defineConfig({ plugins: [purity({ hydratable: true })], build: { outDir: 'dist-neg-syntax', rolldownOptions: { input: 'src/neg-syntax-entry.ts' } } });\n",
  );
  const syntaxNeg = await execCmd(
    process.execPath,
    [viteBin, 'build', '-c', 'vite.neg-syntax.config.ts'],
    project,
    true,
  );
  assert.notEqual(syntaxNeg.code, 0, 'Invalid template in lazy chunk must fail Vite build');
  const syntaxOutput = `${syntaxNeg.stdout}\n${syntaxNeg.stderr}`;
  assert.match(syntaxOutput, /neg-syntax-lazy\.ts:\d+:\d+/);
  assert.match(syntaxOutput, /strictAot/);

  for (const temp of [
    'vite.neg-jit.config.ts',
    'vite.neg-syntax.config.ts',
    'src/neg-jit-entry.ts',
    'src/neg-jit-lazy.ts',
    'src/neg-syntax-entry.ts',
    'src/neg-syntax-lazy.ts',
    'dist-neg-jit',
    'dist-neg-syntax',
  ]) {
    await rm(join(project, temp), { recursive: true, force: true });
  }

  return {
    retainedLazyJitRejected: true,
    invalidLazyTemplateRejected: true,
  };
}

interface LazyChunkPaths {
  about: string;
  item: string;
  counter: string;
  badge: string;
}

async function exerciseBrowser(
  browserType: BrowserType,
  origin: string,
  lazyChunks: LazyChunkPaths,
) {
  const browser = await browserType.launch();
  const page: Page = await browser.newPage();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const requestedAssets: string[] = [];
  let allowCspProbe = false;
  try {
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !allowCspProbe) consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      if (!allowCspProbe) pageErrors.push(err.message);
    });
    page.on('response', (res) => {
      const path = new URL(res.url()).pathname;
      if (path.startsWith('/assets/')) {
        assert.equal(res.status(), 200, `Unexpected HTTP status ${res.status()} for ${path}`);
        requestedAssets.push(path);
      }
    });

    // Journey 1: / buffered SSR under script-src 'self', preserve #shell-input,
    // verify lazy chunks do NOT preload before interaction/navigation.
    let releaseScripts!: () => void;
    const scriptsHeld = new Promise<void>((done) => {
      releaseScripts = done;
    });
    const gateMatcher = (u: URL) => u.pathname.endsWith('.js');
    const gateHandler = async (route: { continue: () => Promise<void> }) => {
      await scriptsHeld;
      await route.continue();
    };
    await page.route(gateMatcher, gateHandler);

    let inputHandle;
    let homeCsp: string | undefined;
    try {
      const res = await page.goto(`${origin}/`, { waitUntil: 'commit' });
      assert.equal(res?.status(), 200);
      homeCsp = res?.headers()['content-security-policy'];
      assert.equal(homeCsp, STRICT_BUFFERED_CSP);
      const htmlText = await page.content();
      assert.ok(
        !/<script(?![^>]*\bsrc=)(?![^>]*type=(?:"application\/json"|'application\/json'))[^>]*>/i.test(
          htmlText,
        ),
        'Buffered SSR HTML must not contain executable inline scripts',
      );
      inputHandle = await page.locator('#shell-input').elementHandle();
      assert.ok(inputHandle, 'Expected SSR #shell-input');
      await page.fill('#shell-input', 'edited');
    } finally {
      releaseScripts();
    }

    await page.waitForFunction(() => (window as { __appReady?: boolean }).__appReady === true);
    await page.locator('#home-page').waitFor();
    await page.unroute(gateMatcher, gateHandler);

    const sameInput = await page.evaluate(
      (orig) => ({
        sameNode: orig === document.querySelector('#shell-input'),
        value: (document.querySelector('#shell-input') as HTMLInputElement | null)?.value,
      }),
      inputHandle,
    );
    assert.deepEqual(sameInput, { sameNode: true, value: 'edited' });

    await page.click('#shell-btn');
    await page.waitForFunction(() => document.querySelector('#shell-btn')?.textContent === '1');
    await page.click('#home-btn');
    await page.waitForFunction(
      () => document.querySelector('#home-btn')?.textContent === 'Home hits: 1',
    );

    const aboutChunk = lazyChunks.about;
    const itemChunk = lazyChunks.item;
    const counterChunk = lazyChunks.counter;
    const badgeChunk = lazyChunks.badge;

    assert.ok(
      !requestedAssets.includes(aboutChunk),
      'about chunk must stay lazy before /about navigation',
    );
    assert.ok(
      !requestedAssets.includes(itemChunk),
      'item chunk must stay lazy before /items/42 navigation',
    );
    assert.ok(
      !requestedAssets.includes(counterChunk),
      'interact island chunk must stay lazy before click',
    );

    // Click interact-triggered island: loads lazy chunk & replays click.
    await page.click('#lazy-counter-btn');
    await page.waitForFunction(
      () => document.querySelector('#lazy-counter-btn')?.textContent === 'Lazy counter: 1',
    );
    assert.ok(
      requestedAssets.includes(counterChunk),
      'counter island chunk must fetch on first interaction',
    );

    // Navigate to lazy /about route.
    await page.click('#nav-about');
    await page.locator('#about-page').waitFor();
    assert.ok(requestedAssets.includes(aboutChunk), 'about chunk must fetch on /about navigation');
    await page.click('#about-btn');
    await page.waitForFunction(
      () => document.querySelector('#about-btn')?.textContent === 'About clicks: 1',
    );

    // Navigate to lazy dynamic /items/42 route.
    await page.click('#nav-item');
    await page.locator('#item-page').waitFor();
    assert.ok(requestedAssets.includes(itemChunk), 'item chunk must fetch on /items/42 navigation');
    await page.click('#item-btn');
    await page.waitForFunction(
      () => document.querySelector('#item-btn')?.textContent === 'Item #42 likes: 1',
    );

    // Confirm #shell-input preserved across SPA lazy navigation & 0 CSP violations.
    const navCheck = await page.evaluate(
      (orig) => ({
        sameNode: orig === document.querySelector('#shell-input'),
        value: (document.querySelector('#shell-input') as HTMLInputElement | null)?.value,
        cspViolations: (window as { __cspViolations?: number }).__cspViolations,
      }),
      inputHandle,
    );
    assert.deepEqual(navCheck, { sameNode: true, value: 'edited', cspViolations: 0 });

    // Positive CSP enforcement probe: page-context inline script MUST be blocked
    // by script-src 'self' (without relying on CDP page.evaluate where Chromium
    // exempts DevTools new Function from unsafe-eval).
    allowCspProbe = true;
    const violationsBeforeProbe = await page.evaluate(
      () => (window as { __cspViolations?: number }).__cspViolations ?? 0,
    );
    await page.evaluate(() => {
      const s = document.createElement('script');
      s.textContent = 'window.__cspProbeExecuted = true;';
      document.head.appendChild(s);
      s.remove();
    });
    await new Promise((r) => setTimeout(r, 50));
    const probeResult = await page.evaluate(() => ({
      executed: Boolean((window as { __cspProbeExecuted?: boolean }).__cspProbeExecuted),
      violations: (window as { __cspViolations?: number }).__cspViolations ?? 0,
    }));
    allowCspProbe = false;
    assert.equal(probeResult.executed, false, 'CSP must block injected inline script');
    assert.ok(
      probeResult.violations > violationsBeforeProbe,
      'CSP positive probe must trigger securitypolicyviolation',
    );
    await page.evaluate((prev) => {
      (window as { __cspViolations?: number }).__cspViolations = prev;
    }, violationsBeforeProbe);

    // Journey 2: Direct SSR load on /about under script-src 'self'.
    const directRes = await page.goto(`${origin}/about`, { waitUntil: 'networkidle' });
    assert.equal(directRes?.status(), 200);
    assert.equal(directRes?.headers()['content-security-policy'], STRICT_BUFFERED_CSP);
    await page.waitForFunction(() => (window as { __appReady?: boolean }).__appReady === true);
    await page.locator('#about-btn').waitFor();
    await page.click('#about-btn');
    await page.waitForFunction(
      () => document.querySelector('#about-btn')?.textContent === 'About clicks: 1',
    );
    assert.equal(
      await page.evaluate(() => (window as { __cspViolations?: number }).__cspViolations),
      0,
    );

    // Journey 3: /stream progressive SSR under script-src 'self' 'nonce-...'.
    requestedAssets.length = 0;
    const streamRes = await page.goto(`${origin}/stream`, { waitUntil: 'commit' });
    assert.equal(streamRes?.status(), 200);
    const streamCsp = streamRes?.headers()['content-security-policy'] ?? '';
    assert.match(streamCsp, /^default-src 'self'; script-src 'self' 'nonce-[^']+';/);
    assert.ok(!streamCsp.includes('unsafe-eval'));
    assert.ok(
      !streamCsp.includes("'unsafe-inline'") ||
        streamCsp.indexOf("'unsafe-inline'") > streamCsp.indexOf('style-src'),
    );

    await page.waitForFunction(() => (window as { __appReady?: boolean }).__appReady === true);
    assert.equal(await page.textContent('#slow-fb'), 'Pending Slow');

    // Headless WebKit defers Playwright's pre-paint stability wait while
    // document.readyState === 'loading' on an open chunked response.
    await page.click('#stream-shell-btn', { force: true });
    await page.waitForFunction(
      () => document.querySelector('#stream-shell-btn')?.textContent === '1',
    );

    // Fast boundary 2 + streamed lazy island hydrate and respond while slow boundary 1 stays pending.
    await page.locator('#stream-badge-btn').waitFor({ state: 'attached' });
    await page.waitForFunction(
      () => (window as { __badgeMounted?: boolean }).__badgeMounted === true,
    );
    assert.ok(
      requestedAssets.includes(badgeChunk),
      'stream-badge chunk must load for streamed island',
    );
    await page.click('#stream-badge-btn', { force: true });
    await page.waitForFunction(
      () => document.querySelector('#stream-badge-btn')?.textContent === 'badge-primed:1',
    );
    assert.equal(await page.textContent('#slow-fb'), 'Pending Slow');
    assert.equal(
      await page.evaluate(() => (window as { __badgeFetches?: number }).__badgeFetches),
      0,
    );
    assert.equal(await page.evaluate(() => document.readyState), 'loading');

    await page.evaluate(() => fetch('/release-slow'));
    await page.locator('#slow-btn').waitFor();
    await page.click('#slow-btn');
    await page.waitForFunction(
      () => document.querySelector('#slow-btn')?.textContent === 'slow-ready:1',
    );
    assert.equal(
      await page.evaluate(() => (window as { __cspViolations?: number }).__cspViolations),
      0,
    );

    assert.deepEqual(
      consoleErrors,
      [],
      `Console errors in ${browserType.name()}: ${consoleErrors.join('; ')}`,
    );
    assert.deepEqual(
      pageErrors,
      [],
      `Page errors in ${browserType.name()}: ${pageErrors.join('; ')}`,
    );

    console.log(
      `${browserType.name()}: SV2-012 strict-AOT lazy routes/islands + restrictive CSP passed`,
    );
    return {
      engine: browserType.name(),
      bufferedCsp: homeCsp,
      streamCsp,
      cspProbeBlocked: !probeResult.executed,
    };
  } catch (err) {
    console.error('SV2-012 browser failure:', {
      engine: browserType.name(),
      url: page.url(),
      consoleErrors,
      pageErrors,
      requestedAssets,
      appHtml: await page
        .evaluate(() => document.querySelector('#app')?.innerHTML ?? 'none')
        .catch(() => 'none'),
      streamAppHtml: await page
        .evaluate(() => document.querySelector('#stream-app')?.innerHTML ?? 'none')
        .catch(() => 'none'),
      badgeMounted: await page
        .evaluate(() => Boolean((window as { __badgeMounted?: boolean }).__badgeMounted))
        .catch(() => null),
      badgeText: await page
        .evaluate(() => document.querySelector('#stream-badge-btn')?.textContent ?? 'none')
        .catch(() => 'none'),
      swapPending: await page
        .evaluate(() => [
          ...((window as { __purity_swap?: { p?: Set<number> } }).__purity_swap?.p ?? []),
        ])
        .catch(() => null),
    });
    throw err;
  } finally {
    await fetch(`${origin}/release-slow`).catch(() => {});
    await browser.close();
  }
}

const scratch = await mkdtemp(join(tmpdir(), 'purity-sv2-012-'));
const target = realpathSync.native(scratch);
const tempRoot = realpathSync.native(tmpdir());
assert.ok(
  dirname(target) === tempRoot && basename(target).startsWith('purity-sv2-012-'),
  `Unexpected temporary directory: ${target}`,
);
npmEnv.npm_config_cache = join(target, 'npm-cache');

try {
  const { version: releaseVersion } = JSON.parse(
    await readFile(join(repo, 'package.json'), 'utf8'),
  ) as { version: string };

  const tarballs = new Map<string, string>();
  for (const pkg of ALL_PACKAGES) {
    const out = await execCmd(
      process.execPath,
      [npmCli, 'pack', '--json', '--pack-destination', target, '-w', pkg],
      repo,
      false,
      true,
    );
    const parsed = JSON.parse(out.stdout) as
      | Array<{ filename: string; version: string }>
      | Record<string, { filename: string; version: string }>;
    const entry = Array.isArray(parsed) ? parsed[0] : parsed[pkg];
    assert.ok(entry?.filename, `Missing tarball for ${pkg}`);
    assert.equal(entry.version, releaseVersion, `Version mismatch for ${pkg}`);
    tarballs.set(pkg, entry.filename);
  }

  const project = join(target, 'app');
  const deps = Object.fromEntries(
    [...CLIENT_PACKAGES, ...SERVER_PACKAGES].map((pkg) => [
      pkg,
      `file:${join(target, tarballs.get(pkg)!)}`,
    ]),
  );
  await scaffoldApp(project, {
    name: 'sv2-012-strict-aot-csp-app',
    version: '0.0.1',
    private: true,
    type: 'module',
    scripts: {
      'build:client': 'vite build --outDir dist/client',
      'build:server': 'vite build --ssr src/entry-server.ts --outDir dist/server',
      build: 'npm run build:client && npm run build:server',
    },
    dependencies: deps,
    devDependencies: {
      '@purityjs/vite-plugin': `file:${join(target, tarballs.get('@purityjs/vite-plugin')!)}`,
      vite: '^8.3.1',
    },
  });

  await execCmd(process.execPath, [npmCli, 'install', '--no-audit', '--no-fund'], project);

  const lock = JSON.parse(await readFile(join(project, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, { version?: string; resolved?: string }>;
  };
  for (const pkg of ALL_PACKAGES) {
    const matches = Object.entries(lock.packages).filter(([p]) =>
      p.endsWith(`node_modules/${pkg}`),
    );
    assert.ok(matches.length > 0, `${pkg} missing from consumer lockfile`);
    for (const [lockPath, info] of matches) {
      assert.equal(info.version, releaseVersion, `${lockPath} version mismatch`);
      assert.ok(
        info.resolved?.startsWith('file:') && info.resolved.endsWith(tarballs.get(pkg)!),
        `${lockPath} must resolve to candidate tarball`,
      );
    }
  }

  const viteBin = join(project, 'node_modules/vite/bin/vite.js');
  const negativeChecks = await runNegativeBuildChecks(project, viteBin);

  await execCmd(process.execPath, [npmCli, 'run', 'build'], project);

  // Deploy prod-only artifacts (--omit=dev) so build-time compiler/vite stay absent in prod.
  const deployDir = join(target, 'deployed');
  await mkdir(deployDir, { recursive: true });
  await cp(join(project, 'dist'), join(deployDir, 'dist'), { recursive: true });
  await cp(join(project, 'server.mjs'), join(deployDir, 'server.mjs'));
  await cp(join(project, 'package.json'), join(deployDir, 'package.json'));
  await cp(join(project, 'package-lock.json'), join(deployDir, 'package-lock.json'));
  await execCmd(
    process.execPath,
    [npmCli, 'ci', '--omit=dev', '--no-audit', '--no-fund'],
    deployDir,
  );
  assert.equal(existsSync(join(deployDir, 'node_modules/vite')), false);
  assert.equal(existsSync(join(deployDir, 'node_modules/@purityjs/vite-plugin')), false);

  const clientDist = join(deployDir, 'dist/client');
  const manifestPath = join(clientDist, '.vite/manifest.json');
  const manifestBytes = await readFile(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as Record<
    string,
    { file: string; dynamicImports?: string[] }
  >;
  const allClientFiles = await collectFiles(clientDist);
  const jsFiles = allClientFiles.filter((f) => f.endsWith('.js') || f.endsWith('.mjs')).sort();

  const chunks: Array<{
    file: string;
    sha256: string;
    rawBytes: number;
    gzipBytes: number;
    brotliBytes: number;
    functionCalls: number;
    evalCalls: number;
    compilerRefCount: number;
  }> = [];
  for (const full of jsFiles) {
    const rel = relative(clientDist, full).split(sep).join('/');
    const buf = await readFile(full);
    const ast = auditClientChunkAst(rel, buf.toString('utf8'));
    assert.equal(ast.functionCalls, 0, `Retained Function() call in ${rel}`);
    assert.equal(ast.evalCalls, 0, `Retained eval() call in ${rel}`);
    assert.deepEqual(ast.compilerRefs, [], `Retained compiler ref in ${rel}: ${ast.compilerRefs}`);
    chunks.push({
      file: rel,
      sha256: createHash('sha256').update(buf).digest('hex'),
      rawBytes: buf.length,
      gzipBytes: gzipSync(buf, { level: 9 }).length,
      brotliBytes: brotliCompressSync(buf, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
      }).length,
      functionCalls: ast.functionCalls,
      evalCalls: ast.evalCalls,
      compilerRefCount: ast.compilerRefs.length,
    });
  }
  assert.ok(chunks.length >= 5, `Expected >= 5 split client JS chunks, got ${chunks.length}`);
  const entryManifestFile = manifest['index.html']?.file;
  assert.ok(
    entryManifestFile && chunks.some((c) => c.file === entryManifestFile),
    'Client entry missing from chunk inventory',
  );

  const lazyChunkFor = (key: string): string => {
    const file = manifest[key]?.file;
    assert.ok(
      file && file !== entryManifestFile && chunks.some((c) => c.file === file),
      `Missing distinct lazy chunk for ${key} (got ${file})`,
    );
    return `/${file}`;
  };
  const lazyChunks: LazyChunkPaths = {
    about: lazyChunkFor('src/pages/about.ts'),
    item: lazyChunkFor('src/pages/items/[id].ts'),
    counter: lazyChunkFor('src/islands/counter.ts'),
    badge: lazyChunkFor('src/islands/stream-badge.ts'),
  };

  const serverBundle = await readFile(join(deployDir, 'dist/server/entry-server.js'), 'utf8');
  assert.match(serverBundle, /@purityjs\/ssr\/runtime/);
  assert.ok(!serverBundle.includes('html`'), 'Server bundle must compile SSR html`` templates');

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['server.mjs'], {
    cwd: deployDir,
    env: { ...npmEnv, PORT: String(port) },
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let serverLog = '';
  server.stdout?.on('data', (c: Buffer) => (serverLog += c.toString()));
  server.stderr?.on('data', (c: Buffer) => (serverLog += c.toString()));

  const browserResults: Array<{
    engine: string;
    bufferedCsp: string | undefined;
    streamCsp: string;
    cspProbeBlocked: boolean;
  }> = [];
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      if (server.exitCode !== null) throw new Error(`Server exited early:\n${serverLog}`);
      try {
        const res = await fetch(`${origin}/`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // Server still booting.
      }
      await delay(200);
    }
    assert.ok(ready, `Production server did not respond:\n${serverLog}`);

    for (const [, browserType] of browserEngines) {
      browserResults.push(await exerciseBrowser(browserType, origin, lazyChunks));
    }
  } finally {
    await stopTree(server, true);
  }

  const reportPath = process.env.PURITY_SV2_012_REPORT;
  if (reportPath) {
    const absReport = resolve(repo, reportPath);
    const sourceRef = (
      await execCmd('git', ['rev-parse', 'HEAD'], repo, false, true)
    ).stdout.trim();
    const report = {
      schemaVersion: 1,
      gap: 'SV2-012',
      scope:
        'Outside-monorepo installed candidate tarballs: strict-AOT multi-chunk lazy routes + lazy/streamed islands + SSR under restrictive CSP',
      sourceRef,
      node: process.version,
      candidateVersion: releaseVersion,
      packages: [...ALL_PACKAGES],
      cspPolicies: {
        bufferedRoutes: STRICT_BUFFERED_CSP,
        streamingRoute:
          "default-src 'self'; script-src 'self' 'nonce-<per-request>'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
      },
      negativeChecks,
      serverCompiledCheck: {
        serverEntry: 'dist/server/entry-server.js',
        usesCompiledSsrRuntime: true,
        retainedRawHtmlTemplateLiterals: false,
      },
      manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
      chunkCount: chunks.length,
      chunks,
      summedChunkRawBytes: chunks.reduce((s, c) => s + c.rawBytes, 0),
      summedChunkGzipBytes: chunks.reduce((s, c) => s + c.gzipBytes, 0),
      summedChunkBrotliBytes: chunks.reduce((s, c) => s + c.brotliBytes, 0),
      browserEngines: browserResults.map((r) => r.engine),
      journeys: [
        'GET / buffered SSR (script-src self): #shell-input identity & edited value retained across hydration + SPA navigation; lazy about/item/counter chunks deferred until trigger; interact replay + inline-script CSP block probe passed',
        'GET /about direct SSR (script-src self): hydrated cleanly with 0 CSP violations',
        'GET /stream progressive SSR (script-src self nonce-...): fast boundary + streamed lazy island hydrated with 0 client refetches while slow boundary pending, then slow boundary settled cleanly with 0 CSP violations',
      ],
      notClaimed: [
        'Does not audit or whitelist arbitrary third-party runtime dependencies added by user apps',
        'style-src allows unsafe-inline solely for framework <purity-island style="display:contents"> wrappers until CSP style hashes/classes are adopted',
      ],
    };
    await writeFile(absReport, JSON.stringify(report, null, 2) + '\n');
    console.log(`Archived SV2-012 report to ${relative(repo, absReport)}`);
  }
} finally {
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
