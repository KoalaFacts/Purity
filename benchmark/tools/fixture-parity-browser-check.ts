import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { preview } from 'vite';
import { browserEngines } from './browser-engines.ts';
import { checkFixtureParity, checkFixtureStyles } from './fixture-parity.ts';
import { collectBenchProvenance } from './run-evidence.ts';
import { verifySolidBuild } from './solid-target.ts';

const target = verifySolidBuild();
const output = resolve(import.meta.dirname, '../dist/fixture-parity');
await mkdir(output, { recursive: true });
const server = await preview({
  configFile: false,
  root: resolve(import.meta.dirname, '..'),
  base: '/Purity/',
  preview: { host: '127.0.0.1', port: 0, open: false },
});

try {
  for (const [engine, launcher] of browserEngines) {
    const browser = await launcher.launch();
    try {
      const pages = await Promise.all(['purity', 'solid'].map(() => browser.newPage()));
      const errors: string[] = [];
      pages.forEach((page) => page.on('pageerror', (error) => errors.push(error.message)));
      for (const scene of ['index', 'binding'] as const) {
        for (const [index, framework] of ['purity', 'solid'].entries()) {
          await pages[index].goto(
            `${server.resolvedUrls!.local[0]}apps/${framework}/${scene}.html`,
          );
        }
        await checkFixtureParity(engine, scene, pages, errors, output);
      }
      // A broken stylesheet can still have a CSSStyleSheet object. Exercise
      // the rejection after collecting the unmodified production snapshots.
      const probe = pages[0]!;
      await probe.route('**/missing.css', (route) => route.fulfill({ status: 404 }));
      const [failed] = await Promise.all([
        probe.waitForResponse('**/missing.css'),
        probe.setContent('<link rel="stylesheet" href="/missing.css">'),
      ]);
      assert.equal(failed.status(), 404);
      await assert.rejects(checkFixtureStyles(probe), /external stylesheets/);
    } finally {
      await browser.close();
    }
  }
  await writeFile(
    resolve(output, 'provenance.json'),
    JSON.stringify(
      {
        schemaVersion: 2,
        complete: true,
        check: 'Semantic row and binding DOM parity',
        engines: browserEngines.map(([name]) => name),
        provenance: collectBenchProvenance(),
        target,
      },
      null,
      2,
    ) + '\n',
  );
} finally {
  await new Promise<void>((resolve, reject) =>
    server.httpServer.close((error) => (error ? reject(error) : resolve())),
  );
}
