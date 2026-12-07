#!/usr/bin/env node
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Browser, BrowserType } from 'playwright';
import { browserEngines } from './browser-engines.ts';
import { build, preview } from 'vite';

const benchmarkRoot = resolve(import.meta.dirname, '..');
const configFile = resolve(benchmarkRoot, 'vite.config.ts');

interface VerifyStepOptions {
  expectedOrder: readonly string[];
  expectedLabels: Record<string, string>;
  focusKey: string;
  expectFocus: boolean;
  expectSelection?: readonly [number, number];
  expectedValues: Record<string, string>;
  expectedDisposed: Record<string, number>;
  actionKey: string;
  retainedOriginalKeys: readonly string[];
}

async function checkMultiRoot(
  browser: Browser,
  multiUrl: string,
  browserName: string,
  mode: 'native' | 'fragment-fallback',
): Promise<boolean> {
  const page = await browser.newPage();
  try {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    if (mode === 'fragment-fallback') {
      await page.addInitScript(() => {
        Object.defineProperty(Element.prototype, 'moveBefore', {
          value: undefined,
          configurable: true,
          writable: true,
        });
      });
    }
    await page.goto(multiUrl);
    await page.locator('#multi-root input[data-key="C"]').waitFor();
    const nativeMoveBefore = await page.evaluate(
      () => typeof Element.prototype.moveBefore === 'function',
    );
    if (mode === 'fragment-fallback') {
      assert.equal(nativeMoveBefore, false, `${browserName}: forced fragment-fallback mode`);
    }

    await page.evaluate(() => {
      const originals: Record<string, Element[]> = {};
      for (const key of ['A', 'B', 'C']) {
        originals[key] = [
          ...document.querySelectorAll(
            `#multi-root > b[data-key="${key}"], #multi-root > input[data-key="${key}"], #multi-root > button[data-action="${key}"]`,
          ),
        ];
      }
      (
        window as Window & { __multiRootOriginals?: Record<string, Element[]> }
      ).__multiRootOriginals = originals;
      const input = document.querySelector<HTMLInputElement>('#multi-root input[data-key="C"]')!;
      input.value = 'typed-C';
      input.focus();
      input.setSelectionRange(1, 4);
    });

    const editAndFocus = async (key: string, value: string) => {
      await page.evaluate(
        ([k, v]) => {
          const input = document.querySelector<HTMLInputElement>(
            `#multi-root input[data-key="${k}"]`,
          )!;
          input.value = v;
          input.focus();
          input.setSelectionRange(1, 4);
        },
        [key, value],
      );
    };

    const verifyStep = async (opts: VerifyStepOptions) => {
      const firstKey = opts.expectedOrder[0]!;
      const firstLabel = `${opts.expectedLabels[firstKey]}@0`;
      await page.waitForFunction(
        ([key, text]) => {
          const b = document.querySelector('#multi-root > b');
          return b?.getAttribute('data-key') === key && b.textContent === text;
        },
        [firstKey, firstLabel],
      );

      // Invoke row action via DOM click() so focus on the active input is undisturbed.
      await page.evaluate((actionKey) => {
        const btn = document.querySelector<HTMLButtonElement>(
          `#multi-root button[data-action="${actionKey}"]`,
        )!;
        btn.click();
      }, opts.actionKey);

      const actual = await page.evaluate(
        ({ focusKey, retainedKeys }) => {
          const nodes = [
            ...document.querySelectorAll(
              '#multi-root > b, #multi-root > input, #multi-root > button',
            ),
          ];
          const originals = (
            window as Window & { __multiRootOriginals?: Record<string, Element[]> }
          ).__multiRootOriginals!;
          const retainedMatches: Record<string, number> = {};
          for (const key of retainedKeys) {
            retainedMatches[key] = (originals[key] ?? []).filter((node) =>
              nodes.includes(node),
            ).length;
          }
          const labels: Record<string, string> = {};
          for (const el of document.querySelectorAll('#multi-root > b')) {
            labels[el.getAttribute('data-key')!] = el.textContent ?? '';
          }
          const values: Record<string, string> = {};
          for (const el of document.querySelectorAll<HTMLInputElement>('#multi-root > input')) {
            values[el.getAttribute('data-key')!] = el.value;
          }
          const focusInput = document.querySelector<HTMLInputElement>(
            `#multi-root input[data-key="${focusKey}"]`,
          )!;
          return {
            sequence: nodes.map(
              (node) =>
                `${node.tagName}:${node.getAttribute('data-key') ?? node.getAttribute('data-action')}`,
            ),
            retainedMatches,
            labels,
            values,
            focus: document.activeElement === focusInput,
            selection: [focusInput.selectionStart, focusInput.selectionEnd] as const,
            lastAction: document.getElementById('last-action')?.textContent ?? '',
            disposed: {
              ...((window as Window & { __multiRootDisposed?: Record<string, number> })
                .__multiRootDisposed ?? {}),
            },
          };
        },
        { focusKey: opts.focusKey, retainedKeys: opts.retainedOriginalKeys },
      );

      assert.deepEqual(
        actual.sequence,
        opts.expectedOrder.flatMap((key) => [`B:${key}`, `INPUT:${key}`, `BUTTON:${key}`]),
        `${browserName} (${mode}): multi-root child order`,
      );
      for (const key of opts.retainedOriginalKeys) {
        assert.equal(
          actual.retainedMatches[key],
          3,
          `${browserName} (${mode}): key ${key} must keep all 3 original DOM nodes`,
        );
      }
      for (const [idx, key] of opts.expectedOrder.entries()) {
        assert.equal(
          actual.labels[key],
          `${opts.expectedLabels[key]}@${idx}`,
          `${browserName} (${mode}): ordinal label for ${key}`,
        );
      }
      for (const [key, expectedVal] of Object.entries(opts.expectedValues)) {
        assert.equal(
          actual.values[key],
          expectedVal,
          `${browserName} (${mode}): preserved input value for ${key}`,
        );
      }
      assert.equal(
        actual.focus,
        opts.expectFocus,
        `${browserName} (${mode}): activeElement === input[${opts.focusKey}]`,
      );
      if (opts.expectFocus && opts.expectSelection) {
        assert.deepEqual(
          actual.selection,
          opts.expectSelection,
          `${browserName} (${mode}): selection range on input[${opts.focusKey}]`,
        );
      }
      const actionIdx = opts.expectedOrder.indexOf(opts.actionKey);
      assert.equal(
        actual.lastAction,
        `${opts.actionKey}:${opts.expectedLabels[opts.actionKey]}@${actionIdx}`,
        `${browserName} (${mode}): current-position action output`,
      );
      assert.deepEqual(
        actual.disposed,
        opts.expectedDisposed,
        `${browserName} (${mode}): disposal counts`,
      );
    };

    const labelsV1 = { P: 'P', A: 'A', B: 'B', C: 'C' };
    const labelsV2 = { P: 'P-v2', A: 'A-v2', B: 'B-v2', C: 'C-v2', X: 'X', Y: 'Y' };
    const clickToolbar = async (id: string) => {
      await page.locator(`#${id}`).evaluate((element: HTMLElement) => element.click());
    };

    // 1. Prepend P (tail-trimmed, C untouched).
    await clickToolbar('prepend');
    await verifyStep({
      expectedOrder: ['P', 'A', 'B', 'C'],
      expectedLabels: labelsV1,
      focusKey: 'C',
      expectFocus: true,
      expectSelection: [1, 4],
      expectedValues: { C: 'typed-C' },
      expectedDisposed: {},
      actionKey: 'C',
      retainedOriginalKeys: ['A', 'B', 'C'],
    });

    // 2. Replace same-ID objects (zero DOM moves, labels update in place).
    await clickToolbar('replace');
    await verifyStep({
      expectedOrder: ['P', 'A', 'B', 'C'],
      expectedLabels: labelsV2,
      focusKey: 'C',
      expectFocus: true,
      expectSelection: [1, 4],
      expectedValues: { C: 'typed-C' },
      expectedDisposed: {},
      actionKey: 'C',
      retainedOriginalKeys: ['A', 'B', 'C'],
    });

    if (mode === 'native') {
      // 3. Rotate: C moves in front of P; native moveBefore keeps C focus/selection.
      await clickToolbar('rotate');
      await verifyStep({
        expectedOrder: ['C', 'P', 'A', 'B'],
        expectedLabels: labelsV2,
        focusKey: 'C',
        expectFocus: nativeMoveBefore,
        expectSelection: nativeMoveBefore ? [1, 4] : undefined,
        expectedValues: { C: 'typed-C' },
        expectedDisposed: {},
        actionKey: 'C',
        retainedOriginalKeys: ['A', 'B', 'C'],
      });

      // 4. Reverse: focus B (moves to index 0 via moveBefore while C stays in LIS).
      await editAndFocus('B', 'typed-B');
      await clickToolbar('reverse');
      await verifyStep({
        expectedOrder: ['B', 'A', 'P', 'C'],
        expectedLabels: labelsV2,
        focusKey: 'B',
        expectFocus: nativeMoveBefore,
        expectSelection: nativeMoveBefore ? [1, 4] : undefined,
        expectedValues: { B: 'typed-B', C: 'typed-C' },
        expectedDisposed: {},
        actionKey: 'B',
        retainedOriginalKeys: ['A', 'B', 'C'],
      });

      // 5. Insert X, drop P, add Y: B stays in LIS, P disposes once. On engines
      // without native moveBefore, step 4 already detached/blurred B.
      await clickToolbar('insert');
      await verifyStep({
        expectedOrder: ['X', 'B', 'C', 'A', 'Y'],
        expectedLabels: labelsV2,
        focusKey: 'B',
        expectFocus: nativeMoveBefore,
        expectSelection: nativeMoveBefore ? [1, 4] : undefined,
        expectedValues: { B: 'typed-B', C: 'typed-C' },
        expectedDisposed: { P: 1 },
        actionKey: 'C',
        retainedOriginalKeys: ['A', 'B', 'C'],
      });
    } else {
      // 3 (fallback). Rotate: A stays in LIS (keeps focus/selection); moved C keeps value.
      await editAndFocus('A', 'typed-A');
      await clickToolbar('rotate');
      await verifyStep({
        expectedOrder: ['C', 'P', 'A', 'B'],
        expectedLabels: labelsV2,
        focusKey: 'A',
        expectFocus: true,
        expectSelection: [1, 4],
        expectedValues: { A: 'typed-A', C: 'typed-C' },
        expectedDisposed: {},
        actionKey: 'C',
        retainedOriginalKeys: ['A', 'B', 'C'],
      });

      // 4 (fallback). Reverse: B moves via DocumentFragment (NOT in LIS), so B loses focus
      // while keeping DOM identity and typed value; C remains typed-C.
      await editAndFocus('B', 'typed-B');
      await clickToolbar('reverse');
      await verifyStep({
        expectedOrder: ['B', 'A', 'P', 'C'],
        expectedLabels: labelsV2,
        focusKey: 'B',
        expectFocus: false,
        expectedValues: { A: 'typed-A', B: 'typed-B', C: 'typed-C' },
        expectedDisposed: {},
        actionKey: 'B',
        retainedOriginalKeys: ['A', 'B', 'C'],
      });

      // 5 (fallback). Refocus B, then insert X, drop P, add Y: B stays in LIS [1, 3]
      // and keeps focus/selection even under DocumentFragment fallback; P disposes once.
      await editAndFocus('B', 'typed-B');
      await clickToolbar('insert');
      await verifyStep({
        expectedOrder: ['X', 'B', 'C', 'A', 'Y'],
        expectedLabels: labelsV2,
        focusKey: 'B',
        expectFocus: true,
        expectSelection: [1, 4],
        expectedValues: { A: 'typed-A', B: 'typed-B', C: 'typed-C' },
        expectedDisposed: { P: 1 },
        actionKey: 'C',
        retainedOriginalKeys: ['A', 'B', 'C'],
      });
    }

    // 6. Unmount disposes every active row exactly once.
    await clickToolbar('unmount');
    await page.waitForFunction(() => document.querySelectorAll('#multi-root > *').length === 0);
    const finalDisposed = await page.evaluate(
      () =>
        (window as Window & { __multiRootDisposed?: Record<string, number> }).__multiRootDisposed ??
        {},
    );
    assert.deepEqual(
      finalDisposed,
      { P: 1, X: 1, B: 1, C: 1, A: 1, Y: 1 },
      `${browserName} (${mode}): unmount must dispose each row once`,
    );
    assert.deepEqual(errors, [], `${browserName} (${mode}): multi-root page errors`);
    return nativeMoveBefore;
  } finally {
    await page.close();
  }
}

async function checkBrowser(browserType: BrowserType, url: string): Promise<void> {
  const browser = await browserType.launch();
  try {
    const page = await browser.newPage();
    await page.goto(url);

    await page.getByRole('button', { name: 'Create 10,000 virtual rows' }).click();
    const virtual = page.locator('#virtual-viewport');
    await page.waitForFunction(() =>
      document.querySelector('#virtual-viewport .row')?.textContent?.includes('Row 0'),
    );
    const initialCount = await virtual.locator('.row').count();
    assert.ok(initialCount > 0 && initialCount < 100, `Initial virtual row count: ${initialCount}`);

    await virtual.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      element.dispatchEvent(new Event('scroll'));
    });
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll('#virtual-viewport .row')).some((row) =>
        row.textContent?.includes('Row 9999'),
      ),
    );
    const bottomCount = await virtual.locator('.row').count();
    // virtualEach() positions are source-list indices, not window indices (SV2-008).
    const lastPos = await page.evaluate(
      () =>
        Array.from(document.querySelectorAll('#virtual-viewport .row'))
          .find((row) => row.textContent?.includes('Row 9999'))
          ?.getAttribute('data-pos') ?? null,
    );
    assert.equal(lastPos, '9999', `Row 9999 position: ${lastPos}`);
    assert.ok(bottomCount > 0 && bottomCount < 100, `Bottom virtual row count: ${bottomCount}`);

    await page.getByRole('button', { name: 'Clear' }).click();
    await page.getByRole('button', { name: 'Create 10,000 regular rows' }).click();
    const regular = page.locator('#full-viewport');
    await page.waitForFunction(
      () => document.querySelectorAll('#full-viewport .row').length === 10_000,
    );
    assert.equal(await regular.locator('.row').count(), 10_000);

    await page.getByRole('button', { name: 'Create 10,000 shadow rows' }).click();
    const shadow = page.locator('#shadow-viewport');
    const shadowRows = shadow.locator('.row');
    await page.waitForFunction(() =>
      document.querySelector('#shadow-viewport > div')?.shadowRoot?.querySelector('.row'),
    );
    assert.ok((await shadowRows.count()) < 100);
    await shadow.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      element.dispatchEvent(new Event('scroll'));
    });
    await page.waitForFunction(() =>
      Array.from(
        document.querySelector('#shadow-viewport > div')?.shadowRoot?.querySelectorAll('.row') ??
          [],
      ).some((row) => row.textContent?.includes('Row 9999')),
    );
    assert.ok((await shadowRows.count()) < 100);

    // Exercise multi-root keyed list edits, focus/selection, current-position actions,
    // and exact-once disposal in both the engine's native moveBefore path and forced
    // DocumentFragment fallback path (SV2-008).
    const multiUrl = url.replace('/virtual.html', '/multi-root.html');
    const nativeMoveBefore = await checkMultiRoot(browser, multiUrl, browserType.name(), 'native');
    await checkMultiRoot(browser, multiUrl, browserType.name(), 'fragment-fallback');
    console.log(
      JSON.stringify({
        engine: browserType.name(),
        browserVersion: browser.version(),
        nativeMoveBefore,
        native: 'passed',
        fragmentFallback: 'passed',
      }),
    );

    console.log(
      `${browserType.name()}: ${initialCount} initial and ${bottomCount} bottom virtual rows; Row 9999 position ${lastPos}; 10,000 regular rows; shadow scroll reached Row 9999`,
    );
  } finally {
    await browser.close();
  }
}

await build({ root: benchmarkRoot, configFile });
const server = await preview({
  root: benchmarkRoot,
  configFile,
  preview: { host: '127.0.0.1', port: 0, strictPort: false },
});
try {
  const address = server.httpServer.address() as AddressInfo | null;
  assert.ok(address, 'Preview server did not start');
  const url = `http://127.0.0.1:${address.port}/Purity/apps/purity/virtual.html`;
  for (const [, browserType] of browserEngines) {
    await checkBrowser(browserType, url);
  }
} finally {
  await new Promise<void>((resolve, reject) => {
    server.httpServer.close((error) => (error ? reject(error) : resolve()));
  });
}
