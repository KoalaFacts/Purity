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
    rowCosts: { signals: number; positions: number; getters: number };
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
          // Records are objects. The window revision is numeric.
          if (file.endsWith('/signals/src/signals.ts'))
            return code.replace(
              /function itemSignalInternal[^\n]+\{/,
              '$& if(typeof initial==="object") window.rowCosts.signals++;',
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
  // earlier can prevent inlining. The fixed control verifies all three probes.
  return chunk.code.replace(
    /\(\)\s*=>\s*String\([\w$]+(?:\(\))?\.id\)/g,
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
      const reset = () => (window.rowCosts = { signals: 0, positions: 0, getters: 0 });
      const settle = async () => {
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      };
      const mount = reset();
      const app = window.inferredRows(document.body);
      const port = document.querySelector<HTMLElement>('[data-purity-window]')!;
      await settle();
      if (port.querySelectorAll('[data-row]').length !== 18) throw Error('Unexpected mount');
      reset();
      port.scrollTop = 5000 * 32;
      await settle();
      const read = () => Array.from(port.querySelectorAll<HTMLElement>('[data-row]'));
      let previous = read();
      const slides = reset();
      for (const step of [1, 2, 3, 4, 5, 4, 3, 2, 1, 0]) {
        port.scrollTop = (5000 + step) * 32;
        await settle();
        const rows = read();
        if (
          rows.length !== 26 ||
          rows.some((row, i) => row.textContent !== 'Row ' + (4992 + step + i))
        )
          throw Error('Incorrect buffered rows');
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
    const expected = (rows: number) => ({ signals: rows, positions: rows, getters: rows * 2 });
    assert.deepEqual(counts.mount, expected(fixed ? 18 : 0));
    assert.deepEqual(counts.slides, expected(fixed ? 10 : 0));
  }
} finally {
  await browser.close();
}
