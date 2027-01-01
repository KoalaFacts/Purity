// SV2-008 / SV2-015. Count row constructors and committed entries separately so
// instrumentation never affects the native timing in window-scroll.ts.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { purity } from '@purityjs/vite-plugin';
import { build, normalizePath } from 'vite';
import { chromium } from './playwright-engines.ts';
import type {} from './fixtures/inferred-rows.ts';

declare global {
  interface Window {
    rowCosts: {
      signals: number;
      positions: number;
      getters: number;
      watches: number;
      scopes: number;
      pushes: number;
      registrations: number;
      releases: number;
      cleanups: number;
      wrappers: number;
      arrays: number;
      elements: number;
    };
    recordRows(
      state: { entries: (Element | { nodes: Node[] })[]; head?: number },
      top: Element,
    ): void;
  }
}

const input = normalizePath(resolve(import.meta.dirname, 'fixtures/inferred-rows.ts'));

async function bundle(fixed: boolean) {
  let compiled = false;
  const result = await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    mode: 'production',
    logLevel: 'warn',
    resolve: { conditions: ['module', 'browser', 'development'] },
    define: { __SSR__: 'false' },
    plugins: [
      {
        name: 'count-row-constructors',
        enforce: 'pre',
        transform(code, id) {
          const file = normalizePath(id);
          if (fixed && file === input)
            return code.replace(
              'data-purity-window',
              'data-purity-window data-purity-row-height="32"',
            );
          // Both the compiled loop and the generic reconciler can create rows.
          // Count watches even if they leak to the surrounding window.
          if (file.endsWith('/core/src/virtual.ts'))
            return code
              .replace('const end = Math.min(length, to);', '$& window.creatingRow = true;')
              .replace(
                'heights.start = offset;',
                '$& window.creatingRow = false; window.recordRows(eachState, top);',
              );
          if (file.endsWith('/core/src/control/keys.ts'))
            return code.replace(/function createRow[^\n]+\{/, '$& window.rowCosts.scopes++;');
          if (file.endsWith('/signals/src/scope.ts'))
            return code
              .replace(
                /function pushContext[^\n]+\{/,
                '$& if(ctx._o!==undefined) window.rowCosts.pushes++;',
              )
              .replace(
                /function registerCleanup[^\n]+\{/,
                '$& if(window.creatingRow) window.rowCosts.registrations++;',
              );
          // Records are objects. The window revision is numeric. Only keyed
          // row owners have an order field. A shared release call can run
          // without invoking any registered callbacks.
          if (file.endsWith('/signals/src/signals.ts'))
            return code
              .replace(
                /function itemSignalInternal[^\n]+\{/,
                '$& if(typeof initial==="object") window.rowCosts.signals++;',
              )
              .replace(
                /function watchEffectInternal[^\n]+\{/,
                '$& if(window.creatingRow) window.rowCosts.watches++;',
              )
              .replace(
                /function disposeScope[^\n]+\{/,
                '$& if(scope._o!==undefined) window.rowCosts.releases++;',
              )
              .replace(
                'disposers[i]();',
                'if(scope._o!==undefined) window.rowCosts.cleanups++; $&',
              );
          if (file.endsWith('/core/src/control/position.ts'))
            return code.replace(/function rowPosition[^\n]+\{/, '$& window.rowCosts.positions++;');
        },
      },
      purity({ windowedEach: true }),
      {
        name: 'verify-window-mode',
        enforce: 'post',
        transform(code, id) {
          if (normalizePath(id) !== input) return;
          compiled = code.includes(fixed ? 'fixedEach' : 'elementEach');
        },
      },
    ],
    build: { write: false, rolldownOptions: { input } },
  });
  assert(compiled && !Array.isArray(result) && 'output' in result);
  const [chunk] = result.output;
  assert(result.output.length === 1 && chunk.type === 'chunk');
  // Instrument the fixture's two getter literals after minification. Counting
  // earlier can prevent inlining. The fixed control verifies each probe.
  return chunk.code.replace(
    /\(\)\s*=>\s*(?:String\([\w$]+(?:\(\))?\.id\)|[\w$]+(?:\(\))?\.id\b)/g,
    '(window.rowCosts.getters++, $&)',
  );
}

const browser = await chromium.launch();
try {
  for (const fixed of [true, false]) {
    const page = await browser.newPage();
    const errors: Error[] = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.addScriptTag({ content: await bundle(fixed), type: 'module' });
    const counts = await page.evaluate(async () => {
      const reset = () =>
        (window.rowCosts = {
          signals: 0,
          positions: 0,
          getters: 0,
          watches: 0,
          scopes: 0,
          pushes: 0,
          registrations: 0,
          releases: 0,
          cleanups: 0,
          wrappers: 0,
          arrays: 0,
          elements: 0,
        });
      // Count committed instances by identity, including arrays replaced on
      // retained rows. Walk the ring in DOM order to verify the actual roots.
      const instances = new WeakSet<object>();
      const fresh = (value: object) => {
        if (instances.has(value)) return false;
        instances.add(value);
        return true;
      };
      window.recordRows = ({ entries, head = 0 }, top) => {
        let root = top.nextElementSibling;
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[(head + i) % entries.length];
          if (!root) throw Error('Missing row root');
          if (entry instanceof Element) {
            if (entry !== root) throw Error('Element row is out of order');
            if ('nodes' in entry || '_o' in entry || 'observed' in entry)
              throw Error('Unexpected metadata on row element');
            if (fresh(entry)) window.rowCosts.elements++;
          } else {
            if (!Array.isArray(entry.nodes) || entry.nodes.length !== 1 || entry.nodes[0] !== root)
              throw Error('Expected a single-root row in DOM order');
            if (fresh(entry)) window.rowCosts.wrappers++;
            if (fresh(entry.nodes)) window.rowCosts.arrays++;
          }
          root = root.nextElementSibling;
        }
      };
      const settle = async () => {
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      };
      const mount = reset();
      const app = window.inferredRows(document.body);
      const port = document.querySelector<HTMLElement>('[data-purity-window]')!;
      await settle();
      const read = (first: number, count: number) => {
        const rows = Array.from(port.querySelectorAll<HTMLElement>('[data-row]'));
        if (
          rows.length !== count ||
          rows.some((row, i) => {
            const id = String(first + i);
            return row.dataset.row !== id || row.textContent !== 'Row ' + id;
          })
        )
          throw Error(
            `Expected ${count} buffered rows from ${first}, got ${rows.length} from ${rows[0]?.dataset.row}`,
          );
        return rows;
      };
      const initial = read(0, 18);
      const clear = reset();
      app.filter(10_000);
      await settle();
      read(0, 0);
      const refill = reset();
      app.filter(0);
      await settle();
      if (read(0, 18).some((row) => initial.includes(row)))
        throw Error('Cleared rows retained on refill');
      const jump = reset();
      port.scrollTop = 5000 * 32;
      await settle();
      let previous = read(4992, 26);
      const slides = reset();
      // End with a nonzero ring head before the keyed update.
      for (const step of [1, 2, 3, 4, 5, 6, 5, 4, 3, 2]) {
        port.scrollTop = (5000 + step) * 32;
        await settle();
        const rows = read(4992 + step, 26);
        if (rows.filter((row) => previous.includes(row)).length !== 25)
          throw Error('Expected one entering row');
        previous = rows;
      }
      // Pin the source offset after filtering, independent of browser scroll
      // anchoring, to retain 24 keys and create two rows at the far edge.
      const scrollTop = port.scrollTop;
      const setFilter = async (first: number) => {
        app.filter(first);
        await Promise.resolve();
        port.scrollTop = scrollTop;
        await settle();
        return read(4994 + first, 26);
      };
      const filter = reset();
      const filtered = await setFilter(2);
      if (!filtered.slice(0, 24).every((row, i) => row === previous[i + 2]))
        throw Error('Filter replaced surviving rows');
      const restore = reset();
      previous = await setFilter(0);
      if (!filtered.slice(0, 24).every((row, i) => row === previous[i + 2]))
        throw Error('Restoring filter replaced surviving rows');
      const unmount = reset();
      app.unmount();
      if (port.isConnected || previous.some((row) => row.isConnected))
        throw Error('Window still mounted');
      return { mount, clear, refill, jump, slides, filter, restore, unmount };
    });
    await page.close();
    assert.deepEqual(errors, []);
    console.log({ fixed, ...counts });
    const expected = (created: number, removed: number) => {
      const rows = fixed ? created : 0;
      const released = fixed ? removed : 0;
      return {
        wrappers: rows,
        arrays: rows,
        elements: fixed ? 0 : created,
        signals: rows,
        positions: rows,
        getters: rows * 2,
        watches: rows,
        scopes: rows,
        pushes: rows,
        registrations: rows,
        releases: released,
        cleanups: released,
      };
    };
    assert.deepEqual(counts.mount, expected(18, 0));
    assert.deepEqual(counts.clear, expected(0, 18));
    assert.deepEqual(counts.refill, expected(18, 0));
    assert.deepEqual(counts.jump, expected(26, 18));
    assert.deepEqual(counts.slides, expected(10, 10));
    assert.deepEqual(counts.filter, expected(2, 2));
    assert.deepEqual(counts.restore, expected(2, 2));
    assert.deepEqual(counts.unmount, expected(0, 26));
  }
} finally {
  await browser.close();
}
