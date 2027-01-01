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
      // Select the incoming row, slide it out and back, then select a
      // retained row. This exercises the compiled key lookup on both edges.
      await viewport.evaluate(async (port) => {
        const move = async (index: number) => {
          port.scrollTop = index * 60;
          for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
          return Array.from(port.querySelectorAll<HTMLElement>('tr[data-order]'));
        };
        const select = async (row: HTMLElement) => {
          row.querySelector('button')!.click();
          await Promise.resolve();
          if (port.querySelector('tr.selected[aria-current="true"]') !== row)
            throw Error('Selection missed a mounted order');
        };
        const before = await move(5000);
        const next = await move(5001);
        if (next.length !== before.length || next[0] !== before[1])
          throw Error('Expected a one-row window shift');
        await select(next.at(-1)!);
        const back = await move(5000);
        if (port.querySelector('tr.selected') || back[1] !== before[1])
          throw Error('Selection or identity lost on reverse scroll');
        const again = await move(5001);
        if (port.querySelector('tr.selected') !== again.at(-1))
          throw Error('Re-entering order lost its selection');
        await select(before[1]);
        if (port.querySelectorAll('tr.selected').length !== 1)
          throw Error('Stale selection in the shifted window');
        await move(0);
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
      const service = page.locator('#service');
      const all = await service.inputValue();
      // Compare with the deterministic fixture, independently of the compiled filter.
      // The table's ARIA count includes its header. Mounted IDs must stay in source order.
      const checkResults = async (total: number, ...ids: number[]) => {
        assert.equal(
          await viewport.locator('table').getAttribute('aria-rowcount'),
          String(total + 1),
        );
        // Widening a result can grow the mounted window on the next animation frame.
        if (ids.length) await rows.nth(ids.length - 1).waitFor({ state: 'attached' });
        const actual = await rows.evaluateAll((trs) =>
          trs.map((tr) => Number(tr.getAttribute('data-order'))),
        );
        assert.deepEqual(actual.slice(0, ids.length), ids);
        if (total <= ids.length) assert.equal(actual.length, total);
      };
      const searchCase = async (value: string, total: number, ...ids: number[]) => {
        await search.fill(value);
        await checkResults(total, ...ids);
      };
      await searchCase('#499', 100, 49999, 49998, 49997);
      await searchCase('#4999', 10, 49999, 49998, 49997);
      await searchCase('#49999', 1, 49999);
      await search.press('End');
      await search.press('Backspace');
      await checkResults(10, 49999, 49998, 49997);
      await service.selectOption('Express');
      await checkResults(3, 49996, 49994, 49993);
      await service.selectOption('Priority');
      await checkResults(2, 49997, 49990);
      await searchCase('#49999', 0);
      await service.selectOption('Standard');
      await checkResults(1, 49999);
      await service.selectOption(all);
      await searchCase('mia chen', 31, 50000, 49677, 49354);
      await searchCase('DARWIN', 909, 49999, 49988, 49977);
      await searchCase('melbourne', 910, 50000, 49989, 49978);
      await searchCase('  Darwin  ', 909, 49999, 49988, 49977);
      await service.selectOption('Express');
      await checkResults(389, 49966, 49944, 49933);
      await search.clear();
      await checkResults(4285, 50000, 49996, 49994);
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
      await searchCase('no such parcel', 0);
      await page.getByRole('button', { name: 'Clear filters' }).click();
      assert.equal(await service.inputValue(), all);
      assert.equal(await search.inputValue(), '');
      assert(await search.evaluate((el) => el === document.activeElement));
      await checkResults(10_000, 50000, 49999, 49998);
      // Cross the adaptive promotion and partial-block boundaries in real builds.
      for (let i = 0; i < 25; i++) {
        const id = 49232 - i * 313;
        await searchCase('#' + id, 1, id);
      }
      await searchCase('#40001', 1, 40001);
      await search.clear();
      await checkResults(10_000, 50000, 49999, 49998);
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
      await searchCase('40003', 1, 40003);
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
      // Give the module a head start. WebKit can execute it before the
      // stylesheet establishes overflow and the available height.
      let delayed = 0;
      await page.route('**/*.css', async (route) => {
        if (new URL(route.request().url()).origin !== origin) return route.abort();
        delayed++;
        await new Promise((resolve) => setTimeout(resolve, 500));
        return route.continue();
      });
      await page.addInitScript(() => {
        let retired = 0;
        let rootReads = 0;
        const style = window.getComputedStyle.bind(window);
        window.getComputedStyle = (el, pseudo) => {
          if (el === document.documentElement) rootReads++;
          return style(el, pseudo);
        };
        new MutationObserver((records) => {
          for (const { removedNodes } of records)
            for (const node of removedNodes)
              if (node instanceof Element && node.matches('tr[data-order]')) retired++;
        }).observe(document, { subtree: true, childList: true });
        Object.assign(window, { mountStats: () => [retired, rootReads] });
      });
      // At 52dvh, clientHeight rounds down at 656 and up at 657.
      for (const height of [656, 657]) {
        await page.setViewportSize({ width: 390, height });
        await page.goto(`${origin}${base}orders.html`);
        await order(50000).waitFor();
        const capacity = await viewport.evaluate((el) =>
          Math.ceil(
            (el.clientHeight - el.querySelector('thead')!.getBoundingClientRect().height) / 60,
          ),
        );
        assert.equal(await rows.count(), capacity + 8);
        assert.deepEqual(
          await page.evaluate(() =>
            (window as typeof window & { mountStats(): number[] }).mountStats(),
          ),
          [0, 0],
        );
        await viewport.evaluate((el) => (el.scrollTop = el.scrollHeight));
        await order(40001).waitFor();
      }
      assert.equal(delayed, 2);
      assert.deepEqual(errors, []);
      console.log({ engine, mounted, jsGzip, selectMs });
    } finally {
      await browser.close();
    }
  }
} finally {
  await new Promise<void>((resolve) => server.httpServer.close(() => resolve()));
}
