// SV2-008, SV2-015. Run node benchmark/tools/windowed-rows.ts after package
// builds. --measure adds interleaved medians with no wall-clock threshold.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { purity } from '@purityjs/vite-plugin';
import { build, normalizePath } from 'vite';
import { chromium } from './playwright-engines.ts';
import type {} from './fixtures/inferred-rows.ts';
import type {} from './fixtures/windowed-rows.ts';

const modes = ['eager', 'measured', 'fixed'] as const;
type Mode = (typeof modes)[number];

async function bundle(mode: Mode | 'inferred', stylesheet = false) {
  const fixture = mode === 'inferred' ? 'inferred-rows.ts' : 'windowed-rows.ts';
  const input = normalizePath(resolve(import.meta.dirname, 'fixtures', fixture));
  let inferred = false;
  const result = await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    mode: 'production',
    logLevel: 'warn',
    plugins: [
      {
        name: 'window-height-fixture',
        enforce: 'pre',
        transform(source, id) {
          if (mode === 'inferred' || normalizePath(id) !== input) return;
          if (stylesheet)
            return (
              "import './windowed-rows.css';\n" +
              source.replace('style="height:320px;overflow:auto"', 'class="rows"')
            );
          if (mode !== 'fixed') return source.replace(' data-purity-row-height="32"', '');
        },
      },
      purity({ windowedEach: mode !== 'eager' }),
      {
        name: 'verify-inferred-window',
        enforce: 'post',
        transform(code, id) {
          if (mode === 'inferred' && normalizePath(id) === input) {
            assert.match(code, /\belementEach\b/);
            inferred = true;
            // Count real key calls only after the compiler has proved purity.
            // The timing fixture stays uninstrumented.
            const key = /\(row\)\s*=>\s*row\.id(?=\s*[,)])/;
            assert.match(code, key);
            return (
              'window.windowKeys=0;\n' + code.replace(key, '(row) => (++window.windowKeys, row.id)')
            );
          }
        },
      },
    ],
    build: {
      write: false,
      rolldownOptions: { input },
    },
  });
  assert(!Array.isArray(result) && 'output' in result);
  if (mode === 'inferred') assert(inferred, 'Missing inferred window transform');
  const chunk = result.output.find((file) => file.type === 'chunk');
  const css = result.output.find((file) => file.fileName.endsWith('.css'));
  assert(chunk && result.output.length === (stylesheet ? 2 : 1));
  if (stylesheet) {
    assert(css?.type === 'asset' && typeof css.source === 'string');
    return { code: chunk.code, style: css.source };
  }
  return { code: chunk.code, style: '' };
}

// Scope the counters to the isolated fixture. The 10,000-row index has
// one extra slot at zero. Exclude unrelated arrays and viewport reads.
function trackWindowCosts() {
  const native = window.Float64Array;
  const bounds = Element.prototype.getBoundingClientRect;
  const { observe, unobserve } = ResizeObserver.prototype;
  const add = Set.prototype.add;
  let indexes = 0;
  let rowRects = 0;
  let spacerRects = 0;
  let observes = 0;
  let unobserves = 0;
  let rowAdds = 0;
  window.Float64Array = new Proxy(native, {
    construct(target, args, receiver) {
      if (args.length === 1 && args[0] === 10_001) indexes++;
      return Reflect.construct(target, args, receiver);
    },
  });
  Element.prototype.getBoundingClientRect = function () {
    if (this.hasAttribute('data-row')) rowRects++;
    if (this.hasAttribute('data-purity-window-spacer')) spacerRects++;
    return bounds.call(this);
  };
  ResizeObserver.prototype.observe = function (row, options) {
    if (row.hasAttribute('data-row')) observes++;
    observe.call(this, row, options);
  };
  ResizeObserver.prototype.unobserve = function (row) {
    if (row.hasAttribute('data-row')) unobserves++;
    unobserve.call(this, row);
  };
  // Include already mounted row sets as well as those created during scroll.
  // oxlint-disable-next-line no-extend-native
  Set.prototype.add = function (value) {
    if (value instanceof Element && value.hasAttribute('data-row')) rowAdds++;
    return add.call(this, value);
  };
  return (stop = false) => {
    if (stop) {
      window.Float64Array = native;
      Element.prototype.getBoundingClientRect = bounds;
      ResizeObserver.prototype.observe = observe;
      ResizeObserver.prototype.unobserve = unobserve;
      // oxlint-disable-next-line no-extend-native
      Set.prototype.add = add;
    }
    return { indexes, rowRects, spacerRects, observes, unobserves, rowAdds };
  };
}

async function trial(mode: Mode) {
  const windowed = mode !== 'eager';
  const size = 10_000;
  const root = document.createElement('main');
  document.body.append(root);
  const list = window.windowedRows(root, size);
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  // Both intervals start at the action. Include microtasks queued by the
  // window controller before forcing layout. Neither interval includes paint.
  async function time<T>(action: () => T) {
    void root.offsetHeight;
    const start = performance.now();
    const result = action();
    await Promise.resolve();
    await Promise.resolve();
    const flush = performance.now() - start;
    void root.offsetHeight;
    return { result, flush, layout: performance.now() - start };
  }
  const mount = await time(list.mount);
  const viewport = root.firstElementChild as HTMLElement;
  if (viewport.hasAttribute('data-purity-row-height') !== (mode === 'fixed'))
    throw Error('Unexpected row-height hint');
  const count = () => viewport.querySelectorAll('[data-row]').length;
  function check(first: number, selected: number) {
    const mounted = count();
    if (windowed ? mounted < 10 || mounted >= 100 : mounted !== size)
      throw Error(`Unexpected row count ${mounted}`);
    if (viewport.clientHeight !== 320 || viewport.scrollHeight !== size * 32)
      throw Error(`Unexpected viewport ${viewport.clientHeight}/${viewport.scrollHeight}`);
    const top = viewport.getBoundingClientRect().top;
    for (let i = 0; i < 10; i++) {
      const id = first + i;
      const row = viewport.querySelector(`[data-row="${id}"]`);
      const box = row?.getBoundingClientRect();
      if (!box || box.top !== top + i * 32 || box.height !== 32)
        throw Error(`Incorrect geometry for row ${id}`);
    }
    const active = viewport.querySelectorAll('.active');
    if (active.length !== 1 || active[0].getAttribute('data-row') !== String(selected))
      throw Error(`Incorrect selection at ${selected}`);
    return active[0];
  }
  async function select(id: number) {
    const labels = list.labels();
    list.select(id);
    await Promise.resolve();
    if (list.reads()) throw Error(`Selection reread ${list.reads()} row keys`);
    if (list.labels() !== labels) throw Error('Selection rerendered labels');
  }
  // Includes the key getter reads for data-row and the initial class.
  // Selection resets the counter between structural operations.
  function keyReads(phase: string) {
    const reads = list.reads();
    if (mode === 'fixed' && (reads < 1 || reads >= 200))
      throw Error(`Fixed window read ${reads} keys during ${phase}`);
    return reads;
  }
  const initial = count();
  const rendered = list.labels();
  if (windowed ? rendered >= 100 : rendered !== size)
    throw Error(`Unexpected initial label reads ${rendered}`);
  if (mode === 'fixed' && (rendered !== 18 || initial !== rendered))
    throw Error(`Fixed mount built ${rendered} rows for a measured window of ${initial}`);
  check(0, 0);
  await frame();
  await frame();
  const mountKeys = keyReads('mount');
  await select(1);
  const second = check(0, 1);
  await select(size - 1);
  if (second.className || (windowed && viewport.querySelector('.active')))
    throw Error('Selecting an offscreen key left a visible row selected');
  list.rename(size - 1, 'Edited');
  viewport.scrollTop = viewport.scrollHeight;
  await frame();
  await frame();
  const last = check(size - 10, size - 1);
  const scrollKeys = keyReads('scroll');
  const scrolled = count();
  if (last.textContent !== 'Edited' || second.isConnected === windowed)
    throw Error('Incorrect offscreen update or row lifetime');
  const retired = second.outerHTML;
  const beforeRename = list.labels();
  list.rename(1, 'Updated');
  await Promise.resolve();
  if (list.labels() !== beforeRename + (windowed ? 0 : 1))
    throw Error('Unexpected offscreen subscription');
  await select(1);
  if (last.className || (windowed && second.outerHTML !== retired))
    throw Error('Selection or text changed on the wrong row');

  // Clear from the bottom and immediately refill before another frame.
  const clear = await time(list.clear);
  if (count() || viewport.scrollHeight !== viewport.clientHeight)
    throw Error('Clear left rows or scroll space');
  const cleared = last.outerHTML;
  list.refill();
  await Promise.resolve();
  const current = check(0, 1);
  if (current.textContent !== 'Updated') throw Error('Stale row after refill');
  await frame();
  await frame();
  const refillKeys = keyReads('refill');
  if (current !== check(0, 1)) throw Error('Unstable row after refill');
  mount.result.unmount();
  const disposed = current.outerHTML;
  const beforeUpdate = list.labels();
  list.rename(size - 1, 'Cleared');
  list.rename(1, 'Disposed');
  list.clear();
  list.refill();
  await select(size - 1);
  await frame();
  if (
    root.firstChild ||
    list.labels() !== beforeUpdate ||
    last.outerHTML !== cleared ||
    current.outerHTML !== disposed
  )
    throw Error('Stale writes after clear or unmount');
  root.remove();
  return {
    rendered,
    initial,
    scrolled,
    mountKeys,
    scrollKeys,
    refillKeys,
    mountFlushMs: mount.flush,
    mountLayoutMs: mount.layout,
    clearFlushMs: clear.flush,
    clearLayoutMs: clear.layout,
  };
}

const variants = await Promise.all(
  modes.map(async (mode) => {
    const { code } = await bundle(mode);
    return {
      mode,
      code,
      gzip: gzipSync(code, { level: 9 }).length,
      runs: [] as Awaited<ReturnType<typeof trial>>[],
    };
  }),
);
const [eager, measured, fixed] = variants;
const imported = { mode: 'stylesheet', ...(await bundle('fixed', true)) };
const inferred = { mode: 'inferred', ...(await bundle('inferred')) };
for (const variant of [eager, fixed, imported]) {
  assert.doesNotMatch(variant.code, /\bFloat64Array\b/, `${variant.mode} bundled the height index`);
}
assert.match(inferred.code, /\bFloat64Array\b/);
assert(
  fixed.gzip - eager.gzip < 0.75 * (measured.gzip - eager.gzip),
  `Expected a smaller fixed window overhead, got ${fixed.gzip - eager.gzip} vs ${measured.gzip - eager.gzip} B gzip`,
);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors: Error[] = [];
  page.on('pageerror', (error) => errors.push(error));
  let code = '';
  let style = '';
  await page.route('https://purity.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': "script-src 'self'" },
      body: `<!doctype html><style>${style}</style><script type="module" src="/app.js"></script>`,
    }),
  );
  await page.route('https://purity.test/app.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: code }),
  );
  const samples = process.argv.includes('--measure') ? 9 : 0;
  // Isolate the mount from the rest of the trial. Flush the empty host
  // before sampling, then let the browser lay out the mounted rows naturally.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const layouts = async () =>
    (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'LayoutCount')!.value;
  for (const variant of [measured, fixed, inferred, imported]) {
    code = variant.code;
    style = 'style' in variant ? variant.style : '';
    await page.goto('https://purity.test/');
    await page.evaluate(async () => {
      const root = document.createElement('main');
      document.body.append(root);
      void root.offsetHeight;
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    const startup = await page.evaluateHandle(trackWindowCosts);
    const before = await layouts();
    const mounted = await startup.evaluate(async (read, infer) => {
      const root = document.querySelector('main')!;
      if (infer) window.inferredRows(root);
      else window.windowedRows(root, 10_000).mount();
      const first = Array.from(root.querySelectorAll('[data-row]'));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rows = root.querySelectorAll('[data-row]');
      return {
        created: first.length,
        retained: first.filter((r, i) => rows[i] === r).length,
        rows: rows.length,
        ...read(true),
      };
    }, variant === inferred);
    const count = (await layouts()) - before;
    await startup.dispose();
    console.log({ mode: variant.mode, ...mounted, layouts: count });
    assert.equal(mounted.indexes, 0, 'Uniform mount allocated a full height index');
    if (variant === fixed || variant === imported) assert.equal(mounted.rowRects, 0);
    assert.equal(mounted.rows, 18);
    if (variant !== measured) {
      assert.equal(count, 1);
      assert.equal(mounted.created, 18);
      assert.equal(mounted.created, mounted.retained);
    } else assert(count >= 2, 'Measured control should catch a second layout');
    if (variant === inferred || variant === fixed) {
      const tracking = await page.evaluateHandle(trackWindowCosts);
      const scroll = await tracking.evaluate(async (read, infer) => {
        const port = document.querySelector<HTMLElement>('[data-purity-window]')!;
        // Include the scroll frame, reconciliation and observer delivery.
        const settle = async () => {
          for (let i = 0; i < 3; i++)
            await new Promise((resolve) => requestAnimationFrame(resolve));
        };
        await settle();
        const initial = read();
        for (let i = 0; i < 5; i++) {
          port.dispatchEvent(new Event('scroll'));
          await settle();
        }
        const idle = read();
        port.scrollTop = 5000 * 32;
        await settle();
        const before = read();
        let previous = Array.from(port.querySelectorAll<HTMLElement>('[data-row]'));
        if (infer) window.windowKeys = 0;
        const steps = [1, 2, 3, 4, 5, 4, 3, 2, 1, 0];
        for (const step of steps) {
          const index = 5000 + step;
          port.scrollTop = index * 32;
          await settle();
          const rows = Array.from(port.querySelectorAll<HTMLElement>('[data-row]'));
          if (
            port.scrollHeight !== 320000 ||
            port.scrollTop !== index * 32 ||
            rows.length !== 26 ||
            rows.some((row, i) => Number(row.dataset.row) !== index - 8 + i)
          )
            throw Error(`Incorrect window at row ${index}`);
          if (rows.filter((row) => previous.includes(row)).length !== 25)
            throw Error(`Lost retained rows at ${index}`);
          previous = rows;
        }
        const moved = read(true);
        const counters = {
          stationary: idle.rowRects - initial.rowRects,
          stationarySpacers: idle.spacerRects - initial.spacerRects,
          stationaryObservers:
            idle.observes - initial.observes + idle.unobserves - initial.unobserves,
          steps: steps.length,
          keys: infer ? window.windowKeys : undefined,
          moving: moved.rowRects - before.rowRects,
          movingSpacers: moved.spacerRects - before.spacerRects,
          observes: moved.observes - before.observes,
          unobserves: moved.unobserves - before.unobserves,
          rowAdds: moved.rowAdds - before.rowAdds,
          indexes: moved.indexes,
        };
        if (!infer) return counters;

        port.style.overflowAnchor = 'none';
        const row = (id: number) => port.querySelector<HTMLElement>(`[data-row="${id}"]`)!;
        const checkRange = async (count: number, extent = 320000) => {
          await settle();
          if (port.querySelectorAll('[data-row]').length !== count || port.scrollHeight !== extent)
            throw Error(`Expected ${count} rows and ${extent}px after layout change`);
        };
        const checkStart = async (first: number, extra = 0) => {
          port.dispatchEvent(new Event('scroll'));
          await checkRange(26, 320000 + extra);
          if (port.querySelector('[data-row]') !== row(first))
            throw Error(`Expected first buffered row ${first}`);
        };
        // A sibling can shift the list origin without resizing any row.
        const header = document.createElement('div');
        header.style.height = '32px';
        port.prepend(header);
        await checkStart(4991, 32);
        header.remove();
        await checkStart(4992);

        // The new leading row's extra margin changes the range again after
        // reconciliation, without a border-box change or another scroll.
        const rule = document.createElement('style');
        rule.textContent = '[data-row="4991"] {margin-bottom:32px}';
        document.head.append(rule);
        port.scrollTop -= 32;
        await checkRange(26, 320032);
        if (!row(4990)) throw Error('Missed the entering row margin');
        rule.remove();
        await checkStart(4991);
        port.scrollTop += 32;
        await checkRange(26);

        // Margin changes leave every observed box unchanged. A scroll must
        // still detect the new stride and restore the buffered range.
        for (const margin of [32, 0]) {
          row(5001).style.marginBottom = `${margin}px`;
          port.dispatchEvent(new Event('scroll'));
          await checkRange(margin ? 25 : 26, 320000 + margin);
        }

        // Move padding across the viewport edge without changing either
        // content box or the total height. Only border boxes report it.
        for (const id of [5009, 5010]) {
          row(id).style.height = '16px';
          row(id).style.paddingBottom = '16px';
        }
        await checkRange(26);
        row(5009).style.paddingBottom = '0';
        row(5010).style.paddingBottom = '32px';
        await checkRange(27);
        row(5009).style.paddingBottom = row(5010).style.paddingBottom = '16px';
        await checkRange(26);

        // A scrollport as tall as one row must still invalidate the range.
        for (const id of [5001, 5009, 5010]) row(id).style.cssText = 'height:32px';
        await checkRange(26);
        port.style.height = '32px';
        await checkRange(17);
        if (!row(4992) || !row(5008)) throw Error('Wrong single-row window around row 5000');
        return counters;
      }, variant === inferred);
      await tracking.dispose();
      console.log({ mode: variant.mode, scroll });
      assert.equal(scroll.indexes, 0);
      if (variant === inferred) assert.equal(scroll.keys, scroll.steps, 'Retained rows read keys');
      assert.equal(scroll.stationary, 0);
      assert(scroll.stationarySpacers <= 5, 'Stationary scroll remeasured spacers');
      assert.equal(scroll.stationaryObservers, 0);
      const entering = variant === fixed ? 0 : scroll.steps;
      assert(scroll.moving <= 2 * entering, 'Scrolling remeasured retained rows');
      assert(scroll.observes <= entering, 'Scrolling registered retained rows');
      assert(scroll.unobserves <= entering, 'Scrolling unregistered retained rows');
      assert(scroll.movingSpacers <= 2 * scroll.steps, 'Scrolling remeasured spacers');
      assert.equal(scroll.rowAdds, 0, 'Scrolling reindexed observed rows');
    }
    if (variant === inferred) {
      // Multiple filtered results can commit before a single measurement.
      // Track real row subscriptions separately from the scroll timing trial.
      await page.goto('https://purity.test/');
      const filters = await page.evaluateHandle(trackWindowCosts);
      const churn = await filters.evaluate(async (read) => {
        const root = document.createElement('main');
        document.body.append(root);
        const app = window.inferredRows(root);
        const port = root.querySelector<HTMLElement>('[data-purity-window]')!;
        const settle = async () => {
          for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
        };
        await settle();
        const initial = read();
        for (const first of [100, 200, 300]) {
          app.filter(first);
          await Promise.resolve();
          if (port.querySelector('[data-row]')?.getAttribute('data-row') !== String(first))
            throw Error('Expected a distinct filter commit for ' + first);
        }
        await settle();
        const final = read(true);

        // CSSOM edits can redistribute height without changing the container,
        // scroll extent, or any DOM attribute. The new roots still need coverage.
        const sheet = document.createElement('style');
        document.head.append(sheet);
        sheet.sheet!.insertRule('[data-row="308"]{height:80px!important}');
        sheet.sheet!.insertRule('[data-row="309"],[data-row="310"]{height:8px!important}');
        await settle();
        const rows = () => [port.querySelectorAll('[data-row]').length, port.scrollHeight];
        const changed = rows();
        sheet.remove();
        await settle();
        const restored = rows();
        app.unmount();
        return {
          observes: final.observes - initial.observes,
          unobserves: final.unobserves - initial.unobserves,
          changed,
          restored,
        };
      });
      await filters.dispose();
      console.log({ churn });
      assert.deepEqual(churn, {
        observes: 18,
        unobserves: 18,
        changed: [17, 9700 * 32],
        restored: [18, 9700 * 32],
      });

      // Opposite margin changes preserve both the total and every observed
      // box. The leading correction must survive its row leaving the slice.
      style = '[data-row] {height:16px !important; margin-bottom:16px}';
      await page.goto('https://purity.test/');
      const spacing = await page.evaluate(async () => {
        const root = document.createElement('main');
        document.body.append(root);
        window.inferredRows(root);
        const port = root.querySelector<HTMLElement>('[data-purity-window]')!;
        port.style.overflowAnchor = 'none';
        const row = (id: number) => port.querySelector<HTMLElement>(`[data-row="${id}"]`)!;
        const settle = async (frames = 6) => {
          for (let i = 0; i < frames; i++)
            await new Promise((resolve) => requestAnimationFrame(resolve));
        };
        await settle();
        port.scrollTop = 5000 * 32;
        await settle();
        row(4992).style.marginBottom = '0px';
        row(5010).style.marginBottom = '32px';
        port.dispatchEvent(new Event('scroll'));
        await settle();
        const rows = port.querySelectorAll('[data-row]').length;
        port.scrollTop += 32;
        await settle(8);
        const offset = row(5000).getBoundingClientRect().top - port.getBoundingClientRect().top;
        return { rows, extent: port.scrollHeight, offset };
      });
      assert.deepEqual(spacing, { rows: 27, extent: 320000, offset: -48 });
    }
    if (variant === measured || variant === inferred) {
      // A fraction of a pixel on every row can put the requested item
      // outside the entire buffered range halfway down a long list.
      style = '[data-row] {height:32.25px !important}';
      await page.goto('https://purity.test/');
      const corrections = await page.evaluateHandle(trackWindowCosts);
      await page.evaluate((infer) => {
        const root = document.createElement('main');
        document.body.append(root);
        if (infer) window.inferredRows(root);
        else window.windowedRows(root, 10_000).mount();
      }, variant === inferred);
      const port = page.locator('[data-purity-window]');
      await page.waitForFunction(() => document.querySelectorAll('[data-row]').length === 18);
      assert.equal(await port.evaluate((el) => el.scrollHeight), 322500);
      if (variant === inferred)
        assert.equal(await corrections.evaluate((read) => read().indexes), 0);
      await port.evaluate((el) => {
        el.scrollTop = 5000 * 32.25;
      });
      await page.waitForFunction(() => document.querySelector('[data-row="5000"]'));
      assert.equal(
        await port.evaluate((el) => el.querySelector('[data-row]')?.getAttribute('data-row')),
        '4992',
      );
      await port.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.waitForFunction(() => document.querySelector('[data-row="0"]'));
      await page.locator('style').evaluate((el) => el.remove());
      await page.waitForFunction(
        () => document.querySelector('[data-purity-window]')?.scrollHeight === 320000,
      );
      assert.equal(await port.getAttribute('data-purity-row-height'), null);
      assert.deepEqual(
        await port.evaluate((el) => [el.clientHeight, el.scrollHeight]),
        [320, 320000],
      );
      if (variant === inferred)
        assert.equal(await corrections.evaluate((read) => read().indexes), 0);
      // The external rule changes the real extent before the height index
      // updates. Check the buffered range as well to prove correction ran.
      const override = await page.addStyleTag({
        content: '[data-row="1"] {height:64px !important}',
      });
      await page.waitForFunction(() => document.querySelectorAll('[data-row]').length === 17);
      assert.equal(await port.evaluate((el) => el.scrollHeight), 320032);
      if (variant === inferred)
        assert.equal(await corrections.evaluate((read) => read().indexes), 1);
      await override.evaluate((el) => (el as HTMLStyleElement).remove());
      await page.waitForFunction(() => document.querySelectorAll('[data-row]').length === 18);
      assert.equal(await port.evaluate((el) => el.scrollHeight), 320000);
      // Compensating changes preserve both endpoints and the total extent.
      // Row 8 now ends at 336 px, so just nine rows intersect the viewport.
      const balanced = await page.addStyleTag({
        content:
          '[data-row="8"] {height:80px !important} [data-row="9"], [data-row="10"] {height:8px !important}',
      });
      await page.waitForFunction(() => document.querySelectorAll('[data-row]').length === 17);
      assert.equal(await port.evaluate((el) => el.scrollHeight), 320000);
      const reactivated = await corrections.evaluate((read) => read());
      if (variant === inferred)
        assert.equal(reactivated.indexes, 2, 'Expected a fresh index after restoration');
      await balanced.evaluate((el) => (el as HTMLStyleElement).remove());
      await page.waitForFunction(() => document.querySelectorAll('[data-row]').length === 18);
      assert.equal(await port.evaluate((el) => el.scrollHeight), 320000);
      const taller = await page.addStyleTag({ content: '[data-row] {height:40px !important}' });
      await page.waitForFunction(() => document.querySelectorAll('[data-row]').length === 16);
      assert.equal(await port.evaluate((el) => el.scrollHeight), 400000);
      await taller.evaluate((el) => {
        el.textContent = '[data-row] {height:40.25px !important}';
      });
      await page.waitForFunction(
        () => document.querySelector('[data-purity-window]')?.scrollHeight === 402500,
      );
      await taller.evaluate((el) => {
        el.textContent = '[data-row] {height:32.25px !important}';
      });
      await page.waitForFunction(
        () => document.querySelector('[data-purity-window]')?.scrollHeight === 322500,
      );
      await taller.evaluate((el) => (el as HTMLStyleElement).remove());
      await page.waitForFunction(
        () =>
          document.querySelectorAll('[data-row]').length === 18 &&
          document.querySelector('[data-purity-window]')?.scrollHeight === 320000,
      );
      assert.equal(await port.evaluate((el) => el.scrollHeight), 320000);
      const restored = await corrections.evaluate((read) => read(true));
      await corrections.dispose();
      if (variant === inferred) {
        assert.equal(restored.indexes, 2, 'A uniform CSS override allocated another index');
        console.log({ drift: 'single, balanced, uniform', indexes: restored.indexes });
      }
      await port.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await page.waitForFunction(() => document.querySelector('[data-row="9999"]'));
      assert.deepEqual(
        await port.evaluate((el) => {
          const last = el.querySelector('[data-row="9999"]')!;
          return [
            last.textContent,
            el.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom,
          ];
        }),
        ['Row 9999', 0],
      );
      // Landing inside a tall block must not replace the stride of every
      // unseen row and jump to a different block on the following frame.
      await page.addStyleTag({ content: '[data-row^="59"] {height:64px !important}' });
      const samples = await port.evaluate(async (el) => {
        el.scrollTop = 190000;
        const result = [];
        for (let i = 0; i < 20; i++) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          if (i >= 10)
            result.push([
              Number(el.querySelector('[data-row]')?.getAttribute('data-row')),
              el.scrollHeight,
            ]);
        }
        return result;
      });
      const [first, extent] = samples[0];
      assert(
        first >= 5900 && first < 5940 && extent > 320000 && extent < 324000,
        JSON.stringify(samples),
      );
      for (const sample of samples) assert.deepEqual(sample, samples[0]);
    }
  }
  await cdp.detach();

  // An overriding stylesheet and restored scroll position invalidate the
  // prediction. Check the first flush and a later ResizeObserver update.
  await page.goto('https://purity.test/');
  await page.addStyleTag({ content: '[data-purity-window] { height: 192px !important }' });
  await page.evaluate(async () => {
    const root = document.createElement('main');
    document.body.append(root);
    window.windowedRows(root, 10_000).mount();
    const viewport = root.firstElementChild as HTMLElement;
    viewport.scrollTop = 50 * 32;
    await Promise.resolve();
    await Promise.resolve();
    const first = viewport.querySelector('[data-row="50"]');
    if (
      !first ||
      viewport.querySelectorAll('[data-row]').length !== 22 ||
      first.getBoundingClientRect().top !== viewport.getBoundingClientRect().top
    )
      throw Error('Restored scroll or overridden height ignored');
    viewport.style.setProperty('height', '384px', 'important');
  });
  await page.waitForFunction(() => document.querySelectorAll('[data-row]').length === 28);
  style = '';
  for (let i = 0; i <= samples; i++) {
    for (let j = 0; j < variants.length; j++) {
      const variant = variants[(i + j) % variants.length];
      code = variant.code;
      await page.goto('https://purity.test/');
      const run = await page.evaluate(trial, variant.mode);
      assert.deepEqual(errors, []);
      if (i || !samples) variant.runs.push(run);
    }
  }
  for (const { mode, gzip, runs } of variants) {
    const medians: Record<string, number> = {};
    for (const key of Object.keys(runs[0]) as (keyof (typeof runs)[number])[]) {
      if (!samples && key.endsWith('Ms')) continue;
      const values = runs.map((run) => run[key]).sort((a, b) => a - b);
      medians[key] = Number(values[runs.length >> 1].toFixed(2));
    }
    console.log({
      chromium: browser.version(),
      mode,
      samples,
      gzip,
      extraGzip: gzip - eager.gzip,
      ...medians,
    });
  }
} finally {
  await browser.close();
}
