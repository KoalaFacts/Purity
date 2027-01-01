// SV2-008 / SV2-015. Count row constructors in a separate build so the
// instrumentation never affects the native timing in window-scroll.ts.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { purity } from '@purityjs/vite-plugin';
import { build, normalizePath } from 'vite';
import { chromium } from './playwright-engines.ts';
import type {} from './fixtures/inferred-rows.ts';

declare global {
  interface Window {
    rowCosts: { signals: number; positions: number; getters: number; watches: number };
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
          // Records are objects. The window revision is numeric. Only a
          // keyed row owner has an order field, so count its effects before
          // the eager run pushes another scope. Exclude the window itself.
          if (file.endsWith('/signals/src/signals.ts'))
            return (
              "import { getCurrentContext } from './scope.ts';\n" +
              code
                .replace(
                  /function itemSignalInternal[^\n]+\{/,
                  '$& if(typeof initial==="object") window.rowCosts.signals++;',
                )
                .replace(
                  /function watchEffectInternal[^\n]+\{/,
                  '$& if(getCurrentContext()?._o!==undefined) window.rowCosts.watches++;',
                )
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
          compiled = code.includes(fixed ? 'fixedEach' : 'stableEach');
        },
      },
    ],
    build: { write: false, rolldownOptions: { input } },
  });
  assert(compiled && !Array.isArray(result) && 'output' in result);
  const [chunk] = result.output;
  assert(result.output.length === 1 && chunk.type === 'chunk');
  // Instrument the fixture's two getter literals after minification. Counting
  // earlier can prevent inlining. The fixed control verifies all four probes.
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
      const reset = () => (window.rowCosts = { signals: 0, positions: 0, getters: 0, watches: 0 });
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
          throw Error('Incorrect buffered rows');
        return rows;
      };
      read(0, 18);
      reset();
      port.scrollTop = 5000 * 32;
      await settle();
      let previous = read(4992, 26);
      const slides = reset();
      for (const step of [1, 2, 3, 4, 5, 4, 3, 2, 1, 0]) {
        port.scrollTop = (5000 + step) * 32;
        await settle();
        const rows = read(4992 + step, 26);
        if (rows.filter((row) => previous.includes(row)).length !== 25)
          throw Error('Expected one entering row');
        previous = rows;
      }
      reset();
      app.unmount();
      return { mount, slides };
    });
    await page.close();
    assert.deepEqual(errors, []);
    console.log({ fixed, ...counts });
    const expected = (rows: number) => ({
      signals: rows,
      positions: rows,
      getters: rows * 2,
      watches: rows,
    });
    assert.deepEqual(counts.mount, expected(fixed ? 18 : 0));
    assert.deepEqual(counts.slides, expected(fixed ? 10 : 0));
  }
} finally {
  await browser.close();
}
