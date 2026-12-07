// Check the shipped ESM/CJS plugin, real Vite base handling, and browser interactions.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { browserEngines, chromium } from '../../../benchmark/tools/browser-engines.ts';
import { build, createServer, preview } from 'vite';
import { purity } from '../dist/index.js';

const require = createRequire(import.meta.url);
const cjsPurity: typeof purity = require('../dist/index.cjs').purity;
// Normalize Windows short/long temp path aliases for Vite's filesystem allow list.
const tempRoot = await realpath(tmpdir());
const dir = await realpath(await mkdtemp(join(tempRoot, 'purity-devtools-')));
const base = '/Purity/';
try {
  await writeFile(
    join(dir, 'index.html'),
    '<html><body><button id="increment">Increment</button><button id="mount-stale">Mount stale card</button><div id="stale-slot"></div><output></output><script type="module" src="/entry.ts"></script></body></html>',
  );
  await writeFile(
    join(dir, 'entry.ts'),
    `import { component, state, compute, watch } from '@purityjs/core';
import { html } from '@purityjs/core/jit';
const count = state(0);
const doubled = compute(() => count() * 2);
watch(() => { document.querySelector('output').textContent = String(doubled()); });
document.querySelector('#increment').addEventListener('click', () => count(count() + 1));

component('stale-card', () => {
  const live = state('fresh');
  const stale = state('stale-seed');
  return html\`<article><span class="live">\${() => live()}</span><span class="stale">\${stale.peek()}</span><button type="button" @click=\${() => stale('stale-seed')}>Keep</button></article>\`;
});
document.querySelector('#mount-stale').addEventListener('click', () => {
  const slot = document.querySelector('#stale-slot');
  if (slot.childElementCount === 0) slot.append(document.createElement('stale-card'));
});`,
  );
  const pkgRoot = resolve(import.meta.dirname, '../..');
  const config = {
    root: dir,
    configFile: false as const,
    base,
    logLevel: 'error' as const,
    resolve: {
      alias: {
        '@purityjs/core/csr-runtime': resolve(pkgRoot, 'core/dist/csr-runtime/index.js'),
        '@purityjs/core/hydration-bridge': resolve(pkgRoot, 'core/dist/hydration-bridge/index.js'),
        '@purityjs/core/runtime': resolve(pkgRoot, 'core/dist/runtime/index.js'),
        '@purityjs/core/jit': resolve(pkgRoot, 'core/dist/jit/index.js'),
        '@purityjs/core': resolve(pkgRoot, 'core/dist/index.js'),
        '@purityjs/signals': resolve(pkgRoot, 'signals/dist/index.js'),
        '@purityjs/router': resolve(pkgRoot, 'router/dist/index.js'),
      },
    },
    server: {
      host: '127.0.0.1',
      port: 0,
      // The fixture is immutable; avoid native file watcher races on Windows.
      watch: null,
      fs: {
        allow: [
          dir,
          resolve(pkgRoot, 'core/dist'),
          resolve(pkgRoot, 'signals/dist'),
          resolve(pkgRoot, 'router/dist'),
        ],
      },
    },
  };
  for (const [format, plugin] of [
    ['ESM', purity],
    ['CJS', cjsPurity],
  ] as const) {
    const server = await createServer({ ...config, plugins: [plugin({ devtools: true })] });
    try {
      await server.listen();
      const url = server.resolvedUrls!.local[0];
      const response = await fetch(new URL(`${base}@id/__x00__virtual:purity-devtools`, url));
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Purity DevTools/);
      for (const [name, engine] of browserEngines) {
        if (format === 'CJS' && name !== 'chromium') continue;
        const browser = await engine.launch();
        try {
          const page = await browser.newPage();
          const errors: string[] = [];
          page.on('pageerror', (error) => errors.push(error.message));
          page.on('console', (message) => {
            if (message.type() === 'error') errors.push(message.text());
          });
          await page.goto(url);
          await page.getByRole('button', { name: 'Open Purity DevTools' }).click();
          const host = page.locator('#purity-devtools');
          await host.getByRole('searchbox').fill('state');
          await host
            .locator('.row')
            .filter({ hasText: /state.*· 0$/ })
            .waitFor();
          await page.locator('#increment').click();
          await page.locator('output').filter({ hasText: /^2$/ }).waitFor();
          await host.getByRole('button', { name: 'Refresh', exact: true }).click();
          await host
            .locator('.row')
            .filter({ hasText: /state.*· 1$/ })
            .waitFor();
          await host.getByRole('searchbox').fill('computed');
          await host
            .locator('.row')
            .filter({ hasText: /computed clean.*· 2$/ })
            .click();
          assert.match(await host.locator('.detail').innerText(), /Sources: #\d+/);
          await page.keyboard.press('Escape');
          assert.equal(await host.locator('.row').count(), 0);
          assert.equal(
            await host
              .getByRole('button', { name: 'Open Purity DevTools' })
              .evaluate((node) => node === (node.getRootNode() as ShadowRoot).activeElement),
            true,
          );
          await host.getByRole('button', { name: 'Open Purity DevTools' }).click();
          await host.getByRole('searchbox').fill('state');
          await page.keyboard.press('Escape');
          assert.equal(await host.locator('.row').count(), 0);
          await host.getByRole('button', { name: 'Open Purity DevTools' }).click();
          await host.getByRole('searchbox').fill('');

          if (format === 'ESM') {
            // Transformed-app stale-binding trace: turn on source capture, mount <stale-card>, locate stale-seed.
            const toggle = host.locator('.sources-toggle');
            await toggle.waitFor();
            await toggle.click();
            assert.equal(await toggle.textContent(), 'Sources: On');
            await page.locator('#mount-stale').click();
            await page.locator('stale-card').waitFor();
            await host.getByRole('button', { name: 'Refresh', exact: true }).click();
            await host.getByRole('searchbox').fill('stale-seed');
            const staleRow = host
              .locator('.row')
              .filter({ hasText: /\[stale-card\].*"stale-seed"/ });
            try {
              await staleRow.waitFor({ timeout: 5000 });
            } catch (err) {
              const rowsText = await host.locator('.row').allTextContents();
              const rawNodes = await page.evaluate(() =>
                (
                  globalThis as {
                    __purity_inspect__?: {
                      nodes: () => Array<{
                        kind: string;
                        value: unknown;
                        owner?: string[];
                        source?: string;
                      }>;
                    };
                  }
                ).__purity_inspect__
                  ?.nodes()
                  .map((n) => ({
                    kind: n.kind,
                    value: String(n.value),
                    owner: n.owner,
                    source: n.source,
                  })),
              );
              console.error('Stale trace debug rows:', rowsText, 'rawNodes:', rawNodes);
              throw err;
            }
            await staleRow.click();
            const staleDetail = await host.locator('.detail').innerText();
            assert.match(staleDetail, /Owner: stale-card/);
            assert.match(staleDetail, /Source: .*entry\.ts/);
            assert.match(staleDetail, /Observers: none/);
            await toggle.click();
            assert.equal(await toggle.textContent(), 'Sources: Off');
            await host.getByRole('searchbox').fill('');
            await host.getByRole('button', { name: 'Refresh', exact: true }).click();
          }

          if (name === 'chromium') {
            // A snapshot value must be collectible even while its rendered row remains visible.
            await page.evaluate(() => {
              const target = globalThis as any;
              const value = { payload: new Array(100_000).fill('devtools-retention') };
              target.__devtoolsProbe = new WeakRef(value);
              target.__savedInspector = target.__purity_inspect__;
              target.__purity_inspect__ = {
                version: 1,
                nodes: () => [{ kind: 'state', value, version: 0, sources: [], observers: [] }],
              };
            });
            await host.getByRole('button', { name: 'Refresh', exact: true }).click();
            await host.locator('.row').focus();
            await page.evaluate(() => {
              const target = globalThis as any;
              target.__purity_inspect__ = target.__savedInspector;
              delete target.__savedInspector;
            });
            const cdp = await page.context().newCDPSession(page);
            try {
              await cdp.send('HeapProfiler.collectGarbage');
              assert.equal(
                await page.evaluate(
                  () => (globalThis as any).__devtoolsProbe.deref() === undefined,
                ),
                true,
                'panel retained a snapshot payload',
              );
            } finally {
              await cdp.detach();
            }
          }
          await host.getByRole('button', { name: 'Close', exact: true }).click();
          assert.equal(await host.locator('.row').count(), 0);
          assert.deepEqual(errors, []);
          console.log(
            `${format} ${name} ${browser.version()}: base, filter, connections, updates, close/focus${name === 'chromium' ? ', snapshot GC' : ''} passed`,
          );
        } finally {
          await browser.close();
        }
      }
    } finally {
      await server.close();
    }
  }
  const prodConfig = {
    ...config,
    resolve: {
      alias: {
        ...config.resolve.alias,
        '@purityjs/signals': resolve(pkgRoot, 'signals/dist/prod/index.js'),
      },
    },
  };
  await build({
    ...prodConfig,
    plugins: [purity({ hydratable: true, strictAot: false, ...{ devtools: true } })],
    build: { outDir: 'dist' },
  });
  assert.doesNotMatch(await readFile(join(dir, 'dist/index.html'), 'utf8'), /purity-devtools/);
  const production = await preview({
    ...prodConfig,
    plugins: [purity({ hydratable: true, strictAot: false, ...{ devtools: true } })],
    preview: { host: '127.0.0.1', port: 0 },
  });
  try {
    const url = production.resolvedUrls!.local[0];
    assert.doesNotMatch(await (await fetch(url)).text(), /purity-devtools/);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(url);
      await page.locator('#increment').click();
      await page.locator('output').filter({ hasText: /^2$/ }).waitFor();
      assert.equal(await page.locator('#purity-devtools').count(), 0);
      assert.equal(
        await page.evaluate(() => '__purity_inspect__' in globalThis),
        false,
        'production preview must omit __purity_inspect__',
      );
    } finally {
      await browser.close();
    }
    console.log('Production build and preview: app works without panel or inspector hook');
  } finally {
    await production.close();
  }

  // HMR preserve-state (view + shared state with active effect/listener/request) vs full reload (Custom Element) + route discovery.
  const hmrDir = await realpath(await mkdtemp(join(tempRoot, 'purity-hmr-')));
  try {
    await mkdir(join(hmrDir, 'src/pages'), { recursive: true });
    await writeFile(
      join(hmrDir, 'index.html'),
      '<html><body><div id="mount"></div><hmr-badge></hmr-badge><script type="module" src="/src/entry.ts"></script></body></html>',
    );
    const writeShared = (label: string) =>
      writeFile(
        join(hmrDir, 'src/shared.ts'),
        `import { state } from '@purityjs/core';
const hotData = import.meta.hot?.data as
  | { count?: ReturnType<typeof state<number>>; label?: ReturnType<typeof state<string>> }
  | undefined;
export const sharedCount = hotData?.count ?? state(0);
export const sharedLabel = hotData?.label ?? state(${JSON.stringify(label)});
sharedLabel(${JSON.stringify(label)});
if (import.meta.hot) {
  import.meta.hot.dispose((data) => {
    data.count = sharedCount;
    data.label = sharedLabel;
  });
  import.meta.hot.accept();
}
`,
      );
    const writeView = (tag: string) =>
      writeFile(
        join(hmrDir, 'src/view.ts'),
        `import { mount, onDispose, watch } from '@purityjs/core';
import { html } from '@purityjs/core/jit';
import { sharedCount, sharedLabel } from './shared.ts';

const stats = ((globalThis as { __hmrStats?: { aborted: number; mounted: number; effectRuns: number } }).__hmrStats ??= {
  aborted: 0,
  mounted: 0,
  effectRuns: 0,
});
stats.mounted++;

const controller = new AbortController();
controller.signal.addEventListener('abort', () => {
  stats.aborted++;
});
const onKey = () => {};
window.addEventListener('purity-hmr-probe', onKey);

const handle = mount(() => {
  watch(() => {
    void sharedCount();
    stats.effectRuns++;
  });
  onDispose(() => {
    controller.abort();
    window.removeEventListener('purity-hmr-probe', onKey);
  });
  return html\`<section id="hmr-view">
    <span id="view-tag">${tag}</span>
    <span id="shared-label">\${() => sharedLabel()}</span>
    <span id="shared-count">\${() => sharedCount()}</span>
    <button id="hmr-inc" @click=\${() => sharedCount((c) => c + 1)}>+1</button>
  </section>\`;
}, document.getElementById('mount')!);

if (import.meta.hot) {
  import.meta.hot.accept();
  import.meta.hot.dispose(() => {
    handle.unmount();
  });
}
`,
      );
    const writeBadge = (label: string) =>
      writeFile(
        join(hmrDir, 'src/custom-el.ts'),
        `import { component } from '@purityjs/core';
import { html } from '@purityjs/core/jit';
component('hmr-badge', () => html\`<span id="badge-text">${label}</span>\`);
`,
      );
    await writeShared('shared-v1');
    await writeView('view-v1');
    await writeBadge('badge-v1');
    await writeFile(
      join(hmrDir, 'src/pages/index.ts'),
      `import { html } from '@purityjs/core/jit';\nexport default function Home() { return html\`<main>Home</main>\`; }\n`,
    );
    await writeFile(
      join(hmrDir, 'src/entry.ts'),
      `import { routes } from 'purity:routes';\nimport './custom-el.ts';\nimport './view.ts';\nvoid routes;\n`,
    );

    const hmrServer = await createServer({
      root: hmrDir,
      configFile: false,
      logLevel: 'error',
      resolve: config.resolve,
      server: {
        host: '127.0.0.1',
        port: 0,
        fs: {
          allow: [
            hmrDir,
            resolve(pkgRoot, 'core/dist'),
            resolve(pkgRoot, 'signals/dist'),
            resolve(pkgRoot, 'router/dist'),
          ],
        },
      },
      plugins: [purity({ devtools: true, routes: { dir: 'src/pages' } })],
    });
    try {
      await hmrServer.listen();
      const hmrUrl = hmrServer.resolvedUrls!.local[0];
      for (const [name, engine] of browserEngines) {
        await writeShared('shared-v1');
        await writeView('view-v1');
        await writeBadge('badge-v1');
        await rm(join(hmrDir, 'src/pages/added.ts'), { force: true });

        const browser = await engine.launch();
        try {
          const page = await browser.newPage();
          const errors: string[] = [];
          page.on('pageerror', (err) => errors.push(err.message));
          page.on('console', (msg) => {
            if (msg.type() === 'error') errors.push(msg.text());
          });

          await page.goto(hmrUrl, { waitUntil: 'networkidle' });
          await page.locator('#view-tag').filter({ hasText: 'view-v1' }).waitFor();
          await page.evaluate(() => {
            (globalThis as { __bootToken?: string }).__bootToken = 'initial-doc';
          });
          await page.locator('#hmr-inc').click();
          await page.locator('#shared-count').filter({ hasText: '1' }).waitFor();

          // 1. View module edit: preserves shared count & document identity, disposes old effect/request once, no duplicate clicks.
          await delay(100);
          await writeView('view-v2');
          await page.locator('#view-tag').filter({ hasText: 'view-v2' }).waitFor();
          assert.equal(await page.locator('#shared-count').textContent(), '1');
          assert.equal(
            await page.evaluate(() => (globalThis as { __bootToken?: string }).__bootToken),
            'initial-doc',
          );
          await page.locator('#hmr-inc').click();
          await page.locator('#shared-count').filter({ hasText: '2' }).waitFor();
          assert.deepEqual(
            await page.evaluate(
              () =>
                (
                  globalThis as {
                    __hmrStats?: { aborted: number; mounted: number; effectRuns: number };
                  }
                ).__hmrStats,
            ),
            { aborted: 1, mounted: 2, effectRuns: 4 },
          );

          // 2. Shared state module edit: preserves live signal accessors & view without unmount or full reload.
          await delay(100);
          await writeShared('shared-v2');
          await page.locator('#shared-label').filter({ hasText: 'shared-v2' }).waitFor();
          assert.equal(await page.locator('#shared-count').textContent(), '2');
          assert.equal(
            await page.evaluate(() => (globalThis as { __bootToken?: string }).__bootToken),
            'initial-doc',
          );
          assert.deepEqual(
            await page.evaluate(
              () =>
                (globalThis as { __hmrStats?: { aborted: number; mounted: number } }).__hmrStats,
            ),
            { aborted: 1, mounted: 2, effectRuns: 4 },
          );

          // 3. Custom Element edit without HMR boundary: triggers clean full-page reload (new document, no duplicate customElements.define).
          await delay(100);
          await writeBadge('badge-v2');
          await page.waitForFunction(
            () =>
              document.querySelector('hmr-badge')?.shadowRoot?.querySelector('#badge-text')
                ?.textContent === 'badge-v2',
          );
          assert.equal(
            await page.evaluate(() => (globalThis as { __bootToken?: string }).__bootToken),
            undefined,
          );
          assert.equal(await page.locator('#shared-count').textContent(), '0');

          // 4. File-system route addition and removal invalidate purity:routes without manual server restart.
          const readRoutesModule = async () => {
            const routesRes = await fetch(new URL('@id/__x00__purity:routes', hmrUrl));
            assert.equal(routesRes.status, 200);
            return routesRes.text();
          };
          await writeFile(
            join(hmrDir, 'src/pages/added.ts'),
            `import { html } from '@purityjs/core/jit';\nexport default function Added() { return html\`<main>Added</main>\`; }\n`,
          );
          let addedSeen = false;
          for (let attempt = 0; attempt < 30; attempt++) {
            if (/\/added/.test(await readRoutesModule())) {
              addedSeen = true;
              break;
            }
            await delay(100);
          }
          assert.equal(addedSeen, true, 'expected /added in purity:routes after file add');

          await rm(join(hmrDir, 'src/pages/added.ts'), { force: true });
          let removedSeen = false;
          for (let attempt = 0; attempt < 30; attempt++) {
            if (!/\/added/.test(await readRoutesModule())) {
              removedSeen = true;
              break;
            }
            await delay(100);
          }
          assert.equal(
            removedSeen,
            true,
            'expected /added removed from purity:routes after unlink',
          );

          assert.deepEqual(errors, []);
          console.log(
            `${name} ${browser.version()}: HMR view/shared preserve+cleanup, Custom Element reload, and route invalidation passed`,
          );
        } finally {
          await browser.close();
        }
      }
    } finally {
      await hmrServer.close();
    }
  } finally {
    assert.equal(dirname(hmrDir), tempRoot, 'HMR cleanup must stay inside temp root');
    await rm(hmrDir, { recursive: true, force: true });
  }
} finally {
  assert.equal(dirname(dir), tempRoot, 'cleanup must stay inside the temporary directory');
  await rm(dir, { recursive: true, force: true });
}
