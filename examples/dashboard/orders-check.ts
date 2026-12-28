// SV2-008 and SV2-015. Run against the built dashboard. No timing thresholds.
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import type { Response } from 'playwright';
import { preview } from 'vite';
import { browserEngines } from '../../benchmark/tools/browser-engines.ts';

const base = process.env.DEMO_BASE ?? '/Purity/dashboard/';
const server = await preview({
  root: import.meta.dirname,
  configFile: false,
  base,
  preview: { host: '127.0.0.1', port: 0, open: false },
});

try {
  const address = server.httpServer.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  for (const [engine, launcher] of browserEngines) {
    const browser = await launcher.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const errors: string[] = [];
      const scripts = new Map<string, Response>();
      page.on('pageerror', (error) => errors.push(error.message));
      await page.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      );
      page.on('response', (response) => {
        if (response.status() >= 400) errors.push(response.url());
        if (new URL(response.url()).pathname.endsWith('.js')) scripts.set(response.url(), response);
      });
      await page.goto(`${origin}${base}orders.html`);
      const viewport = page.locator('.viewport');
      const rows = viewport.locator('tr[data-order]');
      const order = (id: number) => viewport.locator(`[data-order="${id}"] button`);
      const search = page.locator('#search');
      const note = page.locator('#note');
      const feed = page.locator('#feed');
      await order(50000).waitFor();
      const mounted = await rows.count();
      assert(mounted > 1 && mounted < 100, `Mounted ${mounted} orders`);
      const extent = await viewport.evaluate((el) => el.scrollHeight);
      assert(extent >= 10_000 * 60);
      const stride = () =>
        rows.evaluateAll(([a, b]) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
      assert.equal(await stride(), 60);
      const statusFits = () =>
        rows
          .first()
          .locator('.status')
          .evaluate((el) => {
            const cell = el.parentElement!.getBoundingClientRect();
            const badge = el.getBoundingClientRect();
            return badge.width > 0 && badge.left >= cell.left && badge.right <= cell.right;
          });
      assert(await statusFits(), 'Status column clipped');
      assert(scripts.size > 0);
      let jsGzip = 0;
      for (const response of scripts.values())
        jsGzip += gzipSync(await response.body(), { level: 9 }).length;

      // One switch per frame, timed through the reactive flush and layout, excluding paint.
      const selectMs = await rows.evaluateAll(async (items) => {
        const buttons = items.slice(0, 5).map((row) => row.querySelector('button')!);
        const details = document.querySelector('#details h2')!;
        const samples: number[] = [];
        for (let i = 0; i < 105; i++) {
          await new Promise<void>((done) => requestAnimationFrame(() => done()));
          const next = buttons[(i + 1) % buttons.length];
          const start = performance.now();
          next.click();
          await Promise.resolve();
          void document.body.offsetHeight;
          const duration = performance.now() - start;
          const selected = document.querySelectorAll('tr.selected[aria-current="true"]');
          if (
            selected.length !== 1 ||
            !selected[0].contains(next) ||
            !details.textContent?.includes(next.textContent!)
          ) {
            throw new Error(`Selection did not follow ${next.textContent}`);
          }
          if (i >= 5) samples.push(duration);
        }
        samples.sort((a, b) => a - b);
        return { p50: samples[49], p95: samples[94] };
      });
      await order(49999).click();
      assert.match(await page.locator('#details').innerText(), /49999/);
      const selected = viewport.locator('tr.selected[aria-current="true"]');
      assert.equal(await selected.getAttribute('data-order'), '49999');
      const draft = '<b data-order-note>Leave by loading dock</b>';
      await note.fill(draft);
      await note.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 7));
      await viewport.evaluate((el) => (el.scrollTop = el.scrollHeight));
      await order(40001).waitFor();
      assert.equal(await order(49999).count(), 0);
      assert((await rows.count()) < 100);
      assert(
        await order(40001).evaluate((el) => {
          const port = el.closest('.viewport')!.getBoundingClientRect();
          const box = el.getBoundingClientRect();
          return box.top >= port.top && box.bottom <= port.bottom;
        }),
      );
      const count = () => page.locator('#updates').textContent();
      await page.waitForFunction(
        (n) => document.querySelector('#updates')!.textContent !== n,
        await count(),
      );
      assert.deepEqual(
        await note.evaluate((el: HTMLTextAreaElement) => [
          document.activeElement === el,
          el.value,
          el.selectionStart,
          el.selectionEnd,
        ]),
        [true, draft, 2, 7],
      );
      await feed.click();
      assert.equal(await feed.getAttribute('aria-pressed'), 'false');
      const paused = await count();
      // A draft follows its order even before saving. Keyboard selection
      // moves focus past the rest of the table to the persistent editor.
      await order(40001).press('Enter');
      assert(await page.locator('#details').evaluate((el) => el === document.activeElement));
      assert.equal(await note.inputValue(), '');
      await search.fill('49999');
      await order(49999).click();
      assert.equal(await note.inputValue(), draft);
      await page.locator('#save').click();
      assert.equal(await page.locator('#save').isDisabled(), true);
      await note.fill('A second draft');
      await page.getByRole('button', { name: 'Discard' }).click();
      assert.equal(await note.inputValue(), draft);

      await search.fill('50000');
      await order(50000).click();
      assert.equal(await rows.count(), 1);
      assert.notEqual(await note.inputValue(), draft);
      await search.clear();
      await order(49999).click();
      assert.equal(await note.inputValue(), draft);
      assert.equal(await page.locator('[data-order-note]').count(), 0);
      const searchCase = async (value: string, expected: number) => {
        await search.fill(value);
        await order(expected).waitFor();
        assert.equal(await rows.first().getAttribute('data-order'), String(expected));
      };
      await searchCase('mia chen', 50000);
      await searchCase('DARWIN', 49999);
      await search.clear();
      const service = page.locator('#service');
      const all = await service.inputValue();
      await service.selectOption({ index: 1 });
      await page.waitForFunction(
        (h) => document.querySelector('.viewport')!.scrollHeight < h,
        extent,
      );
      assert((await rows.count()) > 0);
      assert(
        await rows.evaluateAll((trs) =>
          trs.every((row) => row.children[3].textContent === 'Express'),
        ),
      );
      await search.fill('no such parcel');
      await page.getByRole('button', { name: 'Clear filters' }).click();
      assert.equal(await service.inputValue(), all);
      assert.equal(await search.inputValue(), '');
      assert(await search.evaluate((el) => el === document.activeElement));
      await page.waitForFunction(
        (h) => document.querySelector('.viewport')!.scrollHeight === h,
        extent,
      );

      await page.setViewportSize({ width: 390, height: 844 });
      await order(50000).click();
      assert.match(await page.locator('#details').innerText(), /50000/);
      assert(await statusFits(), 'Mobile status column clipped');
      assert.equal(await stride(), 60);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.equal(await count(), paused);
      await page.setViewportSize({ width: 320, height: 650 });
      assert(await statusFits(), 'Narrow mobile status column clipped');
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.getByRole('button', { name: 'Back to orders' }).click();
      assert(await viewport.evaluate((el) => el === document.activeElement));

      // This queued order is far beyond the initial scans. With one match,
      // every resumed scan must update both badges without replacing the draft.
      await searchCase('40003', 40003);
      await order(40003).click();
      assert.equal(await rows.count(), 1);
      assert.match(await page.locator('#details h2').innerText(), /40003/);
      await note.fill(draft);
      const readScan = () =>
        page.evaluate(() => ({
          count: Number(document.querySelector('#updates')!.textContent),
          badges: Array.from(
            document.querySelectorAll('tr[data-order="40003"] .status, #details .status'),
            (badge) => [badge.getAttribute('data-stage'), badge.textContent],
          ),
          draft: document.querySelector<HTMLTextAreaElement>('#note')!.value,
        }));
      const queued = ['0', 'Queued'];
      assert.deepEqual(await readScan(), {
        count: Number(paused),
        badges: [queued, queued],
        draft,
      });
      await feed.click();
      await page.waitForFunction(
        (n) => document.querySelector('#updates')!.textContent !== n,
        paused,
      );
      const after = await readScan();
      const stage = Math.min(after.count - Number(paused), 3);
      assert(stage > 0);
      const expected = [String(stage), ['Queued', 'Packing', 'In transit', 'Delivered'][stage]];
      assert.deepEqual(after.badges, [expected, expected]);
      assert.equal(after.draft, draft);
      assert.deepEqual(errors, []);
      console.log({ engine, mounted, jsGzip, selectMs });
    } finally {
      await browser.close();
    }
  }
} finally {
  await new Promise<void>((resolve) => server.httpServer.close(() => resolve()));
}
