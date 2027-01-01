import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser } from 'playwright';
import { purity } from '@purityjs/vite-plugin';
import solid from '@solidjs/vite-plugin';
import {
  build,
  normalizePath,
  version,
  productionConfig,
  settings,
  sizes,
} from '../bundle-size/production.ts';
import { browserEngines } from './browser-engines.ts';
import { checkFixtureParity } from './fixture-parity.ts';
import { collectBenchProvenance } from './run-evidence.ts';
import { verifySolidTarget } from './solid-target.ts';

const root = resolve(import.meta.dirname, '..');
const target = verifySolidTarget();
const provenance = collectBenchProvenance();
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const modules = normalizePath(resolve(root, '../node_modules')) + '/';
const packages = normalizePath(resolve(root, '../packages')) + '/';
const plugin = normalizePath(fileURLToPath(import.meta.resolve('@solidjs/vite-plugin')));
assert(plugin.startsWith(modules + '@solidjs/vite-plugin/'), 'Use the workspace Solid plugin');
const inputs = [
  ['counter', 'bundle-size/counter.ts', 'apps/solid/counter.tsx'],
  ['index', 'apps/purity/app.ts', 'apps/solid/app.tsx'],
  ['binding', 'apps/purity/binding.ts', 'apps/solid/binding.tsx'],
] as const;

async function bundle(input: string, framework: 'purity' | 'solid') {
  const config = productionConfig();
  const plugins =
    framework === 'purity' ? [purity({ strictAot: true, hydratable: false })] : [solid()];
  const result = await build({
    ...config,
    root,
    plugins,
    build: {
      ...config.build,
      rollupOptions: { input: resolve(root, input), output: { entryFileNames: 'entry.js' } },
    },
  });
  assert(!Array.isArray(result) && 'output' in result);
  // Reject a new chunk or external dependency instead of undercounting it.
  assert.equal(result.output.length, 1, input);
  const [chunk] = result.output;
  assert(chunk.type === 'chunk' && chunk.isEntry && chunk.code.length, input);
  assert.deepEqual([...chunk.imports, ...chunk.dynamicImports], [], input);
  const ids = Object.entries(chunk.modules)
    .filter(([, info]) => info.renderedLength > 0)
    .map(([id]) => normalizePath(id));
  if (framework === 'solid') {
    assert(
      ids.every((id) => !id.includes('/node_modules/') || id.startsWith(modules)),
      'Dependency outside the workspace fixture',
    );
    for (const entry of [
      'solid-js/dist/solid.js',
      '@solidjs/web/dist/web.js',
      '@solidjs/signals/dist/prod/',
    ])
      assert(
        ids.some((id) => id.startsWith(modules + entry)),
        `Missing workspace ${entry}`,
      );
  } else {
    assert(
      ids.some((id) => id.startsWith(packages + 'core/dist/browser/')),
      'Missing built browser core',
    );
    assert(
      ids.some((id) => id.startsWith(packages + 'signals/dist/prod/')),
      'Missing built production signals',
    );
    assert(
      !ids.some((id) => id.startsWith(packages) && id.slice(packages.length).includes('/src/')),
      'Unexpected Purity source export',
    );
  }
  const { code } = chunk;
  return {
    code,
    measurement: {
      input,
      sourceSha256: hash(readFileSync(resolve(root, input))),
      file: chunk.fileName,
      sha256: hash(code),
      ...sizes(code),
    },
  };
}

const results = [];
const browsers: { engine: string; browser: Browser }[] = [];
try {
  for (const [engine, launcher] of browserEngines) {
    const browser = await launcher.launch();
    browsers.push({ engine, browser });
  }
  for (const [scene, purityInput, solidInput] of inputs) {
    const pair = [await bundle(purityInput, 'purity'), await bundle(solidInput, 'solid')];
    // Both clients get the same DOM and exactly one measured module.
    const table = scene === 'index' ? '<table><tbody id="tbody"></tbody></table>' : '';
    const html =
      '<!doctype html><div id="main"><div class="container"><div id="app"></div>' +
      table +
      '</div></div><script type="module" src="/entry.js"></script>';
    const parity = [];
    for (const { engine, browser } of browsers) {
      const errors: string[] = [];
      const pages = await Promise.all(
        pair.map(async ({ code }) => {
          const page = await browser.newPage();
          page.on('pageerror', (error) => errors.push(error.message));
          await page.route('**/*', (route) => {
            switch (route.request().url()) {
              case 'https://fixture.test/':
                return route.fulfill({ contentType: 'text/html', body: html });
              case 'https://fixture.test/entry.js':
                return route.fulfill({ contentType: 'text/javascript', body: code });
              default:
                return route.abort();
            }
          });
          await page.goto('https://fixture.test/');
          return page;
        }),
      );
      if (scene === 'counter') {
        for (const page of pages) {
          const button = page.locator('#app button');
          assert.equal(await button.getAttribute('type'), 'button');
          assert.equal((await button.textContent())?.trim(), 'Count: 0');
          for (const n of [1, 2]) {
            await button.click();
            await page.waitForFunction(
              (value) =>
                document.querySelector('#app button')?.textContent?.trim() === 'Count: ' + value,
              n,
            );
          }
        }
        assert.deepEqual(errors, []);
        parity.push({ engine, counterClicks: 2 });
      } else {
        const snapshots = await checkFixtureParity(engine, scene, pages, errors);
        parity.push({ engine, snapshots });
      }
      await Promise.all(pages.map((page) => page.close()));
    }
    results.push({
      scene: scene === 'index' ? 'rows' : scene,
      htmlSha256: hash(html),
      purity: pair[0].measurement,
      solid: pair[1].measurement,
      parity,
    });
  }
  const packageVersion = (name: string) =>
    JSON.parse(readFileSync(resolve(packages, name, 'package.json'), 'utf8')).version;
  console.log(
    JSON.stringify(
      {
        scope:
          'SV2-015 standalone client JS, one chunk per entry. Excludes HTML, CSS, SSR, timing and memory.',
        provenance,
        node: process.version,
        zlib: process.versions.zlib,
        brotli: process.versions.brotli,
        vite: version,
        settings,
        browsers: Object.fromEntries(
          browsers.map(({ engine, browser }) => [engine, browser.version()]),
        ),
        purity: {
          core: packageVersion('core'),
          signals: packageVersion('signals'),
          plugin: packageVersion('vite-plugin'),
        },
        solid: target,
        results,
      },
      null,
      2,
    ),
  );
} finally {
  await Promise.all(browsers.map(({ browser }) => browser.close()));
}
