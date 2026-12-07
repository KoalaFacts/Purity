#!/usr/bin/env node
// SV2-011 — Installed --app composition acceptance across real SSR, SPA navigation,
// back/forward, same-pattern params/search, stale-loader cancellation, route errors/404s,
// HTTP status/headers/cookies, no-JS POST, enhanced forms, query invalidation & server stripping.
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import type { BrowserType, Page } from 'playwright';
import { browserEngines } from '../../../benchmark/tools/browser-engines.ts';

const repo = resolve(import.meta.dirname, '../../..');
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('Run through npm run test:browser:app-composition');

const npmEnv = { ...process.env };
for (const key of Object.keys(npmEnv)) {
  if (key.toLowerCase().startsWith('npm_config_')) delete npmEnv[key];
}

const APP_PACKAGES = [
  '@purityjs/core',
  '@purityjs/signals',
  '@purityjs/compiler',
  '@purityjs/platform',
  '@purityjs/router',
  '@purityjs/ssr',
  '@purityjs/vite-plugin',
] as const;

const SERVER_SECRET_MARKER = 'SV2_011_SERVER_SECRET_MARKER';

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

async function writeFixtureFiles(project: string): Promise<void> {
  await rm(join(project, 'src/pages/about.ts'), { force: true });
  await rm(join(project, 'src/pages/greeting.ts'), { force: true });
  await rm(join(project, 'src/pages/time.ts'), { force: true });
  await rm(join(project, 'src/pages/posts'), { recursive: true, force: true });
  await mkdir(join(project, 'src/pages/items'), { recursive: true });
  await mkdir(join(project, 'src/pages/admin'), { recursive: true });
  await mkdir(join(project, 'src/actions'), { recursive: true });

  await writeFile(
    join(project, 'src/static-paths.ts'),
    'export const staticPaths: Record<string, (() => readonly string[] | Promise<readonly string[]>) | undefined> = {};\n',
  );

  await writeFile(
    join(project, 'src/app.ts'),
    [
      "import { each } from '@purityjs/core';",
      "import { html } from '@purityjs/core/jit';",
      "import { asyncNotFound, asyncRoute, currentPath, currentSearch, matchRoute } from '@purityjs/router';",
      "import { notFoundChain, routes } from 'purity:routes';",
      '',
      'function routeKey(): string {',
      '  const q = currentSearch().toString();',
      '  return q ? `${currentPath()}?${q}` : currentPath();',
      '}',
      '',
      'function renderMatchedRoute() {',
      '  const p = currentPath();',
      '  for (const entry of routes) {',
      '    const matched = matchRoute(entry.pattern, p);',
      '    if (matched) return html`<div class="route-view">${asyncRoute(entry, matched.params)}</div>`;',
      '  }',
      '  return html`<div class="route-view">${asyncNotFound(notFoundChain)}</div>`;',
      '}',
      '',
      'export function App(): unknown {',
      '  return html`<div id="app-shell">',
      '    <label for="shell-note">Shell draft</label>',
      '    <input id="shell-note" value="initial" />',
      '    <nav>',
      '      <a id="nav-home" href="/">Home</a>',
      '      <a id="nav-item-1" href="/items/1">Item 1</a>',
      '      <a id="nav-item-2" href="/items/2">Item 2</a>',
      '      <a id="nav-item-2-tab" href="/items/2?tab=details">Item 2 details</a>',
      '      <a id="nav-slow" href="/slow">Slow</a>',
      '      <a id="nav-broken" href="/broken">Broken</a>',
      '      <a id="nav-admin-404" href="/admin/missing">Admin 404</a>',
      '    </nav>',
      '    <main id="route-outlet">',
      '      ${each(() => [routeKey()], () => renderMatchedRoute(), (k) => k)}',
      '    </main>',
      '  </div>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/entry.client.ts'),
    [
      "import { enhanceForms } from '@purityjs/platform/actions';",
      "import { hydrate, mount } from '@purityjs/core';",
      "import { configureNavigation } from '@purityjs/router';",
      "import { App } from './app.ts';",
      '',
      "const root = document.getElementById('app');",
      'if (root) {',
      '  const component = App as () => Node | DocumentFragment;',
      '  if (root.hasChildNodes()) hydrate(root, component);',
      '  else mount(component, root);',
      '  // Explicit SPA mode over the --app document-navigation default.',
      '  const stopNav = configureNavigation({ scroll: false, transitions: false });',
      '  const forms = enhanceForms(root);',
      '  import.meta.hot?.dispose(() => {',
      '    forms.dispose();',
      '    stopNav();',
      '  });',
      '}',
      '(globalThis as { __appReady?: boolean }).__appReady = true;',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/actions/notes.server.ts'),
    [
      "import { serverAction } from '@purityjs/platform/actions';",
      '',
      `const SERVER_PRIVATE_MARKER = '${SERVER_SECRET_MARKER}';`,
      'const savedNotes: string[] = [];',
      '',
      'export const notesRead = serverAction("/actions/notes-read", () =>',
      '  Response.json(',
      '    { count: savedNotes.length, latest: savedNotes.at(-1) ?? "", marker: SERVER_PRIVATE_MARKER.slice(0, 0) },',
      '    { headers: { "Cache-Control": "no-store" } },',
      '  ),',
      ');',
      '',
      'export const otherRead = serverAction("/actions/other-read", () =>',
      '  Response.json({ topic: "unrelated" }, { headers: { "Cache-Control": "no-store" } }),',
      ');',
      '',
      'export const notesSave = serverAction("/actions/notes-save", async (request) => {',
      '  if (request.method !== "POST") {',
      '    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });',
      '  }',
      '  const form = await request.formData();',
      '  const raw = form.get("note");',
      '  const note = typeof raw === "string" ? raw.trim() : "";',
      '  const valid = note.length > 0 && note.length <= 80;',
      '  const error = "Enter a note between 1 and 80 characters.";',
      '  const isJson = request.headers.get("accept")?.includes("application/json");',
      '  if (valid) savedNotes.push(`${note}:${SERVER_PRIVATE_MARKER.length > 0 ? "ok" : ""}`);',
      '  if (isJson) {',
      '    return Response.json(',
      '      valid',
      '        ? { message: "Saved note.", invalidate: [["notes"]] }',
      '        : { message: error, fieldErrors: { note: error } },',
      '      { status: valid ? 200 : 422, headers: { "Cache-Control": "no-store" } },',
      '    );',
      '  }',
      '  const dest = new URL("/", request.url);',
      '  dest.searchParams.set("draft", note.slice(0, 80));',
      '  dest.searchParams.set(valid ? "saved" : "error", "1");',
      '  return new Response(null, {',
      '    status: 303,',
      '    headers: { Location: dest.href, "Cache-Control": "no-store" },',
      '  });',
      '});',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/actions/slow-gate.server.ts'),
    [
      "import { serverAction } from '@purityjs/platform/actions';",
      '',
      'const pendingReleases = new Set<() => void>();',
      '',
      'export const slowGate = serverAction("/actions/slow-gate", async (request) => {',
      '  await new Promise<void>((resolve) => {',
      '    const finish = () => {',
      '      pendingReleases.delete(finish);',
      '      request.signal.removeEventListener("abort", finish);',
      '      resolve();',
      '    };',
      '    pendingReleases.add(finish);',
      '    request.signal.addEventListener("abort", finish, { once: true });',
      '    if (request.signal.aborted) finish();',
      '  });',
      '  return Response.json({ ready: true });',
      '});',
      '',
      'export const slowRelease = serverAction("/actions/slow-release", () => {',
      '  for (const fn of [...pendingReleases]) fn();',
      '  return Response.json({ released: true });',
      '});',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/pages/_layout.ts'),
    [
      "import { html } from '@purityjs/core/jit';",
      "import { routeData, type LoaderContext } from '@purityjs/router';",
      '',
      'export function loader(_ctx: LoaderContext) {',
      '  return routeData(',
      "    { layoutName: 'root' },",
      '    {',
      '      headers: {',
      "        'X-Layout': 'root',",
      "        'X-Shared': 'from-layout',",
      "        'Set-Cookie': 'layout_ck=1; Path=/',",
      '      },',
      '    },',
      '  );',
      '}',
      '',
      'export default function RootLayout(children: () => unknown): unknown {',
      '  return html`<div class="layout-wrap" data-layout="root">${children()}</div>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/pages/_error.ts'),
    [
      "import { html } from '@purityjs/core/jit';",
      '',
      'export default function RouteError(err: unknown): unknown {',
      '  const msg = err instanceof Error ? err.message : String(err);',
      '  return html`<section id="route-error" role="alert">${msg}</section>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/pages/_404.ts'),
    [
      "import { html } from '@purityjs/core/jit';",
      '',
      'export default function RootNotFound(): unknown {',
      '  return html`<section id="root-404">Root 404</section>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/pages/admin/_404.ts'),
    [
      "import { html } from '@purityjs/core/jit';",
      '',
      'export default function AdminNotFound(): unknown {',
      '  return html`<section id="admin-404">Admin 404</section>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/pages/index.ts'),
    [
      "import { state, watch } from '@purityjs/core';",
      "import { html } from '@purityjs/core/jit';",
      "import { query } from '@purityjs/platform/query';",
      "import { routeData, type LoaderContext } from '@purityjs/router';",
      '',
      'type HomeData = { count: number; latest: string; draft: string; error: boolean; saved: boolean };',
      '',
      'let noteFetchCount = 0;',
      'let otherFetchCount = 0;',
      '',
      'export async function loader({ request, signal }: LoaderContext) {',
      '  const url = new URL(request.url);',
      '  const error = url.searchParams.get("error") === "1";',
      '  const saved = url.searchParams.get("saved") === "1";',
      '  const draft = (url.searchParams.get("draft") ?? "").slice(0, 80);',
      '  const res = await fetch(new URL("/actions/notes-read", url.origin), {',
      '    method: "POST",',
      '    headers: { Origin: url.origin },',
      '    signal,',
      '  });',
      '  const payload = (await res.json()) as { count: number; latest: string };',
      '  return routeData(',
      '    { count: payload.count, latest: payload.latest, draft, error, saved },',
      '    { status: error ? 422 : 200, headers: { "Cache-Control": "no-store" } },',
      '  );',
      '}',
      '',
      'export default function HomePage(_params: Record<string, string>, data: HomeData): unknown {',
      '  const notesCount = state(data.count);',
      '  const notesReads = state(noteFetchCount);',
      '  const otherReads = state(otherFetchCount);',
      '',
      '  if (typeof window !== "undefined") {',
      '    const notesQuery = query<{ count: number; latest: string }>({',
      '      key: ["notes"],',
      '      staleTime: 60_000,',
      '      revalidateOnVisible: false,',
      '      revalidateOnReconnect: false,',
      '      revalidateOnBfcacheRestore: false,',
      '      fetcher: async (_k, { signal }) => {',
      '        notesReads(++noteFetchCount);',
      '        const r = await fetch("/actions/notes-read", { method: "POST", signal });',
      '        if (!r.ok) throw new Error("Notes read failed");',
      '        return (await r.json()) as { count: number; latest: string };',
      '      },',
      '    });',
      '    const otherQuery = query<{ topic: string }>({',
      '      key: ["other"],',
      '      staleTime: 60_000,',
      '      revalidateOnVisible: false,',
      '      revalidateOnReconnect: false,',
      '      revalidateOnBfcacheRestore: false,',
      '      fetcher: async (_k, { signal }) => {',
      '        otherReads(++otherFetchCount);',
      '        const r = await fetch("/actions/other-read", { method: "POST", signal });',
      '        return (await r.json()) as { topic: string };',
      '      },',
      '    });',
      '    watch(() => {',
      '      const val = notesQuery();',
      '      if (val) notesCount(val.count);',
      '    });',
      '    watch(() => {',
      '      void otherQuery();',
      '    });',
      '  }',
      '',
      '  return html`<section id="home-page">',
      '    <h1 id="home-heading">Workspace Notes</h1>',
      '    <p>Persisted notes: <span id="notes-count">${() => notesCount()}</span></p>',
      '    <p>Notes reads: <span id="notes-reads">${() => notesReads()}</span></p>',
      '    <p>Other reads: <span id="other-reads">${() => otherReads()}</span></p>',
      '    <form id="notes-form" action="/actions/notes-save" method="post" data-purity-enhance>',
      '      <label for="note-input">Note</label>',
      '      <input',
      '        id="note-input"',
      '        name="note"',
      '        value=${data.draft}',
      '        aria-invalid=${data.error ? "true" : "false"}',
      '        aria-describedby=${data.error ? "note-help note-error" : "note-help"}',
      '      />',
      '      <p id="note-help">1 to 80 characters</p>',
      '      ${data.error ? html`<p id="note-error" data-purity-field-error="note" role="alert">Enter a note between 1 and 80 characters.</p>` : null}',
      '      <button type="submit">Save note</button>',
      '      <p data-purity-form-status role="status">${data.saved ? "Saved note." : ""}</p>',
      '    </form>',
      '  </section>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/pages/items/[id].ts'),
    [
      "import { html } from '@purityjs/core/jit';",
      "import { routeData, type LoaderContext } from '@purityjs/router';",
      '',
      'export function loader({ params, request }: LoaderContext) {',
      '  const tab = new URL(request.url).searchParams.get("tab") ?? "overview";',
      '  const headers = new Headers({',
      "    'Cache-Control': 'private, max-age=30',",
      "    'X-Shared': 'from-page',",
      '  });',
      "  headers.append('Set-Cookie', 'page_ck=2; Path=/');",
      '  return routeData(',
      '    { id: params.id, tab },',
      '    {',
      "      status: params.id === 'missing' ? 404 : 200,",
      '      headers,',
      '    },',
      '  );',
      '}',
      '',
      'export default function ItemPage(_params: Record<string, string>, data: { id: string; tab: string }): unknown {',
      '  return html`<section id="item-page"><h1 id="item-heading">${`Item ${data.id} (${data.tab})`}</h1></section>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/pages/legacy.ts'),
    [
      "import { html } from '@purityjs/core/jit';",
      "import type { LoaderContext } from '@purityjs/router';",
      '',
      'export function loader({ request }: LoaderContext) {',
      "  return Response.redirect(new URL('/items/42', request.url), 302);",
      '}',
      '',
      'export default function LegacyPage(): unknown {',
      '  return html`<p>Legacy</p>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/pages/broken.ts'),
    [
      "import { html } from '@purityjs/core/jit';",
      '',
      'export function loader(): never {',
      "  throw new Error('Route loader failed');",
      '}',
      '',
      'export default function BrokenPage(): unknown {',
      '  return html`<p>Unreachable</p>`;',
      '}',
      '',
    ].join('\n'),
  );

  await writeFile(
    join(project, 'src/pages/slow.ts'),
    [
      "import { html } from '@purityjs/core/jit';",
      "import type { LoaderContext } from '@purityjs/router';",
      '',
      'export async function loader({ signal }: LoaderContext) {',
      '  const win = globalThis as { __slowStarted?: boolean; __slowAborted?: boolean };',
      '  win.__slowStarted = true;',
      '  win.__slowAborted = false;',
      '  signal.addEventListener("abort", () => { win.__slowAborted = true; }, { once: true });',
      '  await fetch("/actions/slow-gate", { method: "POST", signal });',
      '  return { ready: true };',
      '}',
      '',
      'export default function SlowPage(): unknown {',
      '  return html`<section id="slow-page"><h1 id="slow-ready">Slow Loaded</h1></section>`;',
      '}',
      '',
    ].join('\n'),
  );
}

async function checkHttpContracts(origin: string): Promise<Record<string, unknown>> {
  const item1 = await fetch(`${origin}/items/1`);
  assert.equal(item1.status, 200);
  assert.equal(item1.headers.get('x-layout'), 'root');
  assert.equal(item1.headers.get('x-shared'), 'from-page');
  assert.equal(item1.headers.get('cache-control'), 'private, max-age=30');
  const cookies = item1.headers.getSetCookie();
  assert.ok(cookies.includes('layout_ck=1; Path=/'), `Missing layout_ck in ${cookies.join(', ')}`);
  assert.ok(cookies.includes('page_ck=2; Path=/'), `Missing page_ck in ${cookies.join(', ')}`);
  const item1Html = await item1.text();
  assert.ok(item1Html.includes('Item 1 (overview)'));

  const itemMissing = await fetch(`${origin}/items/missing`);
  assert.equal(itemMissing.status, 404);
  assert.equal(itemMissing.headers.get('x-layout'), 'root');
  assert.equal(itemMissing.headers.get('x-shared'), 'from-page');

  const legacy = await fetch(`${origin}/legacy`, { redirect: 'manual' });
  assert.equal(legacy.status, 302);
  assert.match(legacy.headers.get('location') ?? '', /\/items\/42$/);

  const broken = await fetch(`${origin}/broken`);
  assert.equal(broken.status, 500);
  const brokenHtml = await broken.text();
  assert.ok(brokenHtml.includes('Route loader failed'));

  const root404 = await fetch(`${origin}/nope`);
  assert.equal(root404.status, 404);
  assert.ok((await root404.text()).includes('Root 404'));

  const admin404 = await fetch(`${origin}/admin/nope`);
  assert.equal(admin404.status, 404);
  assert.ok((await admin404.text()).includes('Admin 404'));

  for (const badOrigin of [undefined, 'https://other.example']) {
    const headers: Record<string, string> = {};
    if (badOrigin) headers.Origin = badOrigin;
    const forbidden = await fetch(`${origin}/actions/notes-save`, {
      method: 'POST',
      headers,
      body: 'note=bad',
    });
    assert.equal(forbidden.status, 403);
  }

  return {
    layoutAndPageHeaderMerge: true,
    itemMissing404: true,
    loaderRedirect302: true,
    loaderError500: true,
    nestedNotFound404: true,
    crossOriginAction403: true,
  };
}

async function exerciseBrowser(
  engine: BrowserType,
  origin: string,
  expectedInitialCount: number,
): Promise<{ engine: string; initialCount: number; finalCount: number }> {
  const browser = await engine.launch();
  try {
    // Part A: No-JS native document POST (PRG redirect, 422 error state, persisted count).
    const native = await browser.newContext({ javaScriptEnabled: false });
    const nativePage = await native.newPage();
    const homeRes = await nativePage.goto(`${origin}/`);
    assert.equal(homeRes?.status(), 200);
    await nativePage.getByLabel('Note').fill('   ');
    const invalidGet = nativePage.waitForResponse(
      (r) => r.request().method() === 'GET' && r.url().includes('error=1'),
    );
    await nativePage.getByRole('button', { name: 'Save note' }).click();
    assert.equal((await invalidGet).status(), 422);
    await nativePage.locator('#note-error').waitFor();
    assert.equal(await nativePage.getByLabel('Note').getAttribute('aria-invalid'), 'true');

    await nativePage.getByLabel('Note').fill('No-JS note');
    const validPost = nativePage.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/actions/notes-save'),
    );
    const savedPage = nativePage.waitForResponse(
      (r) => r.request().method() === 'GET' && r.url().includes('saved=1'),
    );
    await nativePage.getByRole('button', { name: 'Save note' }).click();
    assert.equal((await validPost).status(), 303);
    assert.equal((await savedPage).status(), 200);
    await nativePage.locator('[data-purity-form-status]').waitFor();
    assert.equal(
      await nativePage.locator('[data-purity-form-status]').textContent(),
      'Saved note.',
    );
    const afterNoJsCount = Number(await nativePage.locator('#notes-count').textContent());
    assert.equal(afterNoJsCount, expectedInitialCount + 1);
    await native.close();

    // Part B: Enhanced SPA navigation, forms, query invalidation, back/forward, errors & cancellation.
    const page: Page = await browser.newPage();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    try {
      await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
      await page.waitForFunction(() => (window as { __appReady?: boolean }).__appReady === true);
      await page.waitForFunction(
        () =>
          document.querySelector('#notes-reads')?.textContent === '1' &&
          document.querySelector('#other-reads')?.textContent === '1',
      );
      assert.equal(Number(await page.locator('#notes-count').textContent()), afterNoJsCount);

      await page.fill('#shell-note', 'draft-note');
      const shellInput = await page.locator('#shell-note').elementHandle();
      assert.ok(shellInput);

      // Invalid enhanced submission: 422, focus kept on #note-input, whitespace retained, no invalidation.
      await page.getByLabel('Note').fill('   ');
      const invalidEnhanced = page.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().endsWith('/actions/notes-save'),
      );
      await page.getByRole('button', { name: 'Save note' }).click();
      assert.equal((await invalidEnhanced).status(), 422);
      await page.locator('[data-purity-field-error="note"]').waitFor();
      assert.equal(await page.getByLabel('Note').inputValue(), '   ');
      assert.equal(await page.getByLabel('Note').getAttribute('aria-invalid'), 'true');
      assert.equal(
        await page.getByLabel('Note').evaluate((el) => el === document.activeElement),
        true,
      );
      assert.equal(await page.locator('#notes-reads').textContent(), '1');

      // Network failure + retry with input preservation, followed by write invalidation.
      await page.route('**/actions/notes-save', (route) => route.abort('failed'));
      await page.getByLabel('Note').fill('SPA note');
      await page.getByRole('button', { name: 'Save note' }).click();
      await page.waitForFunction(
        () => (document.querySelector('[data-purity-form-status]')?.textContent ?? '').length > 0,
      );
      assert.equal(await page.getByLabel('Note').inputValue(), 'SPA note');
      await page.unroute('**/actions/notes-save');

      await page.getByRole('button', { name: 'Save note' }).click();
      await page.waitForFunction(
        (nextCount) =>
          document.querySelector('#notes-count')?.textContent === String(nextCount) &&
          document.querySelector('#notes-reads')?.textContent === '2',
        afterNoJsCount + 1,
      );
      assert.equal(await page.locator('#other-reads').textContent(), '1');
      assert.equal(await page.locator('[data-purity-form-status]').textContent(), 'Saved note.');

      // Dynamic params, same-pattern param update, search-param update, back/forward history.
      await page.click('#nav-item-1');
      await page.waitForFunction(
        () => document.querySelector('#item-heading')?.textContent === 'Item 1 (overview)',
      );
      await page.click('#nav-item-2');
      await page.waitForFunction(
        () => document.querySelector('#item-heading')?.textContent === 'Item 2 (overview)',
      );
      await page.click('#nav-item-2-tab');
      await page.waitForFunction(
        () => document.querySelector('#item-heading')?.textContent === 'Item 2 (details)',
      );

      await page.goBack();
      await page.waitForFunction(
        () => document.querySelector('#item-heading')?.textContent === 'Item 2 (overview)',
      );
      await page.goBack();
      await page.waitForFunction(
        () => document.querySelector('#item-heading')?.textContent === 'Item 1 (overview)',
      );
      await page.goForward();
      await page.waitForFunction(
        () => document.querySelector('#item-heading')?.textContent === 'Item 2 (overview)',
      );

      // Route error boundary + back recovery + nested 404.
      await page.click('#nav-broken');
      await page.waitForFunction(
        () => document.querySelector('#route-error')?.textContent === 'Route loader failed',
      );
      await page.goBack();
      await page.waitForFunction(
        () => document.querySelector('#item-heading')?.textContent === 'Item 2 (overview)',
      );
      await page.click('#nav-admin-404');
      await page.waitForFunction(
        () => document.querySelector('#admin-404')?.textContent === 'Admin 404',
      );

      // Return home — query cache hit avoids unnecessary refetch.
      await page.click('#nav-home');
      await page.waitForFunction(() => document.querySelector('#home-page') !== null);
      assert.equal(await page.locator('#notes-reads').textContent(), '2');

      // Stale navigation cancellation on real manifest routes.
      const slowStarted = page.waitForRequest((r) => r.url().endsWith('/actions/slow-gate'));
      await page.click('#nav-slow');
      await slowStarted;
      await page.waitForFunction(
        () => (window as { __slowStarted?: boolean }).__slowStarted === true,
      );
      await page.click('#nav-item-1');
      await page.waitForFunction(
        () => document.querySelector('#item-heading')?.textContent === 'Item 1 (overview)',
      );
      await page.evaluate(() => fetch('/actions/slow-release', { method: 'POST' }));
      await delay(50);
      assert.equal(
        await page.evaluate(() => (window as { __slowAborted?: boolean }).__slowAborted),
        true,
      );
      assert.equal(await page.locator('#slow-ready').count(), 0);

      // Outer shell input node identity and unsaved draft preserved across all SPA journeys.
      const preserved = await page.evaluate(
        (orig) => ({
          sameNode: orig === document.querySelector('#shell-note'),
          value: (document.querySelector('#shell-note') as HTMLInputElement | null)?.value,
        }),
        shellInput,
      );
      assert.deepEqual(preserved, { sameNode: true, value: 'draft-note' });

      // Direct 302 loader redirect document load.
      const redirectRes = await page.goto(`${origin}/legacy`, { waitUntil: 'networkidle' });
      assert.equal(redirectRes?.status(), 200);
      assert.equal(await page.locator('#item-heading').textContent(), 'Item 42 (overview)');

      const unexpectedConsoleErrors = consoleErrors.filter(
        (msg) =>
          !/Failed to load resource|net::ERR_FAILED|Load failed|NetworkError|cancelled/i.test(msg),
      );
      assert.deepEqual(
        unexpectedConsoleErrors,
        [],
        `Console errors: ${unexpectedConsoleErrors.join('; ')}`,
      );
      assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
    } catch (err) {
      const appHtml = await page
        .locator('#app')
        .innerHTML()
        .catch(() => 'Unavailable');
      console.error(
        `[${engine.name()}] SV2-011 failure at ${page.url()}\n` +
          `consoleErrors: ${JSON.stringify(consoleErrors)}\n` +
          `pageErrors: ${JSON.stringify(pageErrors)}\n` +
          `#app snippet: ${appHtml.slice(0, 800)}`,
      );
      throw err;
    }

    console.log(
      `${engine.name()}: SV2-011 installed --app composition (no-JS PRG, enhanced retry/invalidation, SPA params/search, back/forward, error/404, stale cancellation) passed`,
    );
    return {
      engine: engine.name(),
      initialCount: afterNoJsCount,
      finalCount: afterNoJsCount + 1,
    };
  } finally {
    await fetch(`${origin}/actions/slow-release`, { method: 'POST' }).catch(() => {});
    await browser.close();
  }
}

const scratch = await mkdtemp(join(tmpdir(), 'purity-sv2-011-'));
const target = realpathSync.native(scratch);
assert.equal(dirname(target), realpathSync.native(tmpdir()));
assert.ok(basename(target).startsWith('purity-sv2-011-'));

try {
  const { version: candidateVersion } = JSON.parse(
    await readFile(join(repo, 'package.json'), 'utf8'),
  ) as { version: string };

  const tarballs = new Map<string, string>();
  for (const pkg of [...APP_PACKAGES, '@purityjs/cli'] as const) {
    const out = await run(
      [npmCli!, 'pack', '--json', '--pack-destination', target, '-w', pkg],
      repo,
    );
    const parsed = JSON.parse(out) as
      | Array<{ filename: string }>
      | Record<string, { filename: string }>;
    const info = Array.isArray(parsed) ? parsed[0] : parsed[pkg];
    assert.ok(info?.filename, `Missing tarball for ${pkg}`);
    tarballs.set(pkg, join(target, info.filename));
  }

  await run(
    [
      npmCli!,
      'exec',
      '--yes',
      `--package=${tarballs.get('@purityjs/cli')}`,
      '--',
      'purity',
      'app',
      '--app',
    ],
    target,
  );
  const project = join(target, 'app');
  const manifestPath = join(project, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  for (const pkg of APP_PACKAGES) {
    const deps = pkg === '@purityjs/vite-plugin' ? manifest.devDependencies : manifest.dependencies;
    deps[pkg] = `file:${tarballs.get(pkg)}`;
  }
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  await writeFixtureFiles(project);
  await run([npmCli!, 'install', '--no-audit', '--no-fund'], project);
  await run([npmCli!, 'run', 'build'], project);

  const clientAssetsDir = join(project, 'dist/client/assets');
  const clientFiles = (await readdir(clientAssetsDir)).filter((f) => f.endsWith('.js'));
  assert.ok(clientFiles.length > 0, 'Expected emitted client JS bundles');
  for (const file of clientFiles) {
    const code = await readFile(join(clientAssetsDir, file), 'utf8');
    assert.ok(!code.includes(SERVER_SECRET_MARKER), `Server secret leaked into ${file}`);
  }

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = launch([npmCli!, 'start'], project, {
    ...npmEnv,
    PORT: String(port),
    PUBLIC_ORIGIN: origin,
    TRUST_PROXY: '0',
  });
  let serverLog = '';
  server.child.stdout.on('data', (c: Buffer) => (serverLog += c.toString()));
  server.child.stderr.on('data', (c: Buffer) => (serverLog += c.toString()));

  const browserResults: Array<{ engine: string; initialCount: number; finalCount: number }> = [];
  let httpChecks: Record<string, unknown> = {};
  try {
    for (let i = 0; !server.output().includes('Purity app listening'); i++) {
      assert.ok(i < 120 && server.child.exitCode === null, `Server failed to boot:\n${serverLog}`);
      await delay(100);
    }

    httpChecks = await checkHttpContracts(origin);
    let expectedCount = 0;
    for (const [, browserType] of browserEngines) {
      const result = await exerciseBrowser(browserType, origin, expectedCount);
      browserResults.push(result);
      expectedCount = result.finalCount;
    }
  } finally {
    await stop(server.child);
  }

  const reportPath = process.env.PURITY_SV2_011_REPORT;
  if (reportPath) {
    const absReport = resolve(repo, reportPath);
    const { stdout: gitHead } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repo });
    const sourceRef = gitHead.trim();
    const targetJson = JSON.parse(
      await readFile(join(repo, 'benchmark/solid-v2/target.json'), 'utf8'),
    ) as {
      baseline: string;
      benchmarkWorkspaceComparator: { packages: Record<string, { version: string }> };
    };
    const appFixturePkg = JSON.parse(
      await readFile(join(repo, 'benchmark/solid-v2/app-fixture/package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> };

    const report = {
      schemaVersion: 1,
      gap: 'SV2-011',
      scope:
        'Outside-monorepo CLI --app installed-tarball composition: explicit opt-in SPA navigation, back/forward, same-pattern param/search updates, stale-loader abort, nested error/404, HTTP header/cookie merge, no-JS POST, enhanced form retry/invalidation & server stripping',
      sourceRef,
      node: process.version,
      candidateVersion,
      packages: [...APP_PACKAGES, '@purityjs/cli'],
      navigationMode: {
        starterDefault: 'document',
        verifiedAppChoice: 'spa',
        note: 'Scaffolded --app starter defaults to document navigation; this app explicitly opts into configureNavigation() + keyed each() routeKey() outlet for in-app navigation and cancellation.',
      },
      pinnedSolidV2Comparator: {
        baseline: targetJson.baseline,
        appFixturePackages: appFixturePkg.dependencies,
        benchmarkComparatorPackages: Object.fromEntries(
          Object.entries(targetJson.benchmarkWorkspaceComparator.packages).map(([k, v]) => [
            k,
            v.version,
          ]),
        ),
        excluded: ['@solidjs/start@2.1.0 (targets Solid 1, excluded from v2 baseline)'],
      },
      serverOnlyStrippingPassed: true,
      clientAssetCount: clientFiles.length,
      httpChecks,
      browserEngines: browserResults.map((r) => r.engine),
      journeys: [
        'HTTP/SSR: layout + page header/cookie merge (Set-Cookie multi-append, X-Shared page override), status 404 from routeData, 302 Response redirect, 500 error boundary, root vs nested /admin/_404, 403 cross-origin POST guard',
        'No-JS: invalid POST -> 303/?error=1 -> status 422 role=alert + aria-invalid=true; valid POST -> 303 PRG redirect + persisted count increment',
        'Enhanced SPA: outer #shell-note DOM identity & unsaved draft preserved; invalid 422 retains focus & input; aborted action retries with preserved input and invalidates only [notes] query; /items/1 -> /items/2 -> /items/2?tab=details + goBack/goForward + /broken -> back + /admin/missing + stale /slow cancellation; zero console/page errors',
      ],
      notClaimed: [
        'Does not run a side-by-side Solid 2.0.0-rc.18 + @solidjs/router@2.0.0-next.42 server-function runtime comparison; pinned versions are recorded here for matched W4 benchmarking',
      ],
    };
    await writeFile(absReport, JSON.stringify(report, null, 2) + '\n');
    console.log(`Archived SV2-011 report to ${relative(repo, absReport)}`);
  }
} finally {
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
