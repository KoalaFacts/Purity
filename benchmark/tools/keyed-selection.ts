// SV2-008, SV2-015. Run node benchmark/tools/keyed-selection.ts with built
// packages. Add --measure for local heap and time samples without pass limits.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { purity } from '@purityjs/vite-plugin';
import type { Page } from 'playwright';
import { build, type Plugin } from 'vite';
import { chromium } from './playwright-engines.ts';
import type {} from './fixtures/keyed-selection.ts';
import type {} from './fixtures/identity-selection.ts';
import type {} from './fixtures/list-selection.ts';

async function measure(page: Page, size: number) {
  const table = await page.evaluateHandle((n) => window.keyedSelection.trial(n), size);
  const cdp = await page.context().newCDPSession(page);
  const heap = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('HeapProfiler.collectGarbage');
    return (await cdp.send('Runtime.getHeapUsage')).usedSize;
  };
  const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1];
  try {
    const times = [],
      mounted = [],
      cleared = [];
    await table.evaluate((t) => t.cycle());
    for (let i = 0; i < 7; i++) times.push(await table.evaluate((t) => t.cycle()));
    for (let i = 0; i < 3; i++) {
      const baseline = await heap();
      await table.evaluate((t) => t.fill());
      mounted.push((await heap()) - baseline);
      await table.evaluate((t) => t.clear());
      cleared.push((await heap()) - baseline);
    }
    return {
      mountMs: median(times.map((t) => t.mountMs)),
      switchUs: median(times.map((t) => t.switchUs)),
      mountedHeapBytes: median(mounted),
      clearedHeapBytes: median(cleared),
    };
  } finally {
    await table.evaluate((t) => t.dispose());
    await table.dispose();
    await cdp.detach();
  }
}

// Count real signal reads for primitive keys after the compiler has seen an
// ordinary state() declaration. Property getters cover object rows directly.
const countIdentityReads: Plugin = {
  name: 'count-identity-reads',
  enforce: 'post',
  transform(code, id) {
    if (!id.endsWith('/fixtures/identity-selection.ts')) return;
    const declaration = /const identity\s*=\s*(state\(["']["']\))/;
    assert.match(code, declaration);
    return code.replace(
      declaration,
      `const identity = new Proxy($1, {
      apply(target, receiver, args) {
        if (!args.length) reads++;
        return Reflect.apply(target, receiver, args);
      }
    })`,
    );
  },
};

async function checkList(
  page: Page,
  size: number,
  api: 'createIdentity' | 'createList',
  optimized: boolean,
) {
  const run = await page.evaluate(
    async ({ api, size }) => {
      const mount = (n: number) => {
        const root = document.createElement('ul');
        document.body.append(root);
        const list = window[api](root, n);
        return {
          ...list,
          root,
          active: () => Array.from(root.querySelectorAll('li.active'), (li) => li.textContent),
          dispose() {
            list.dispose();
            root.remove();
          },
        };
      };
      const list = mount(size);
      list.select(1);
      await Promise.resolve();
      const mounted = list.root.children.length;
      const first = list.root.children[0],
        second = list.root.children[1];
      const initial = list.active();
      let writes = 0;
      const observer = new MutationObserver((records) => {
        writes += records.length;
      });
      observer.observe(list.root, { subtree: true, attributeFilter: ['class', 'style'] });
      list.counts();
      list.select(2);
      await Promise.resolve();
      const change = {
        ...list.counts(),
        writes: writes + observer.takeRecords().length,
        active: list.active(),
      };
      writes = 0;
      list.reorder();
      await Promise.resolve();
      const reorderWrites = writes + observer.takeRecords().length;
      observer.disconnect();
      const reordered =
        (api !== 'createList' || (second as HTMLElement).style.height === '20px') &&
        list.root.children.length === (api === 'createList' ? size : 2) &&
        list.root.children[0] === second &&
        list.root.children[1] === first &&
        second.className === 'active';
      const sibling = mount(2);
      list.select(1);
      await Promise.resolve();
      const both = [list.active(), sibling.active()];
      for (const el of [first, second]) observer.observe(el, { attributeFilter: ['class'] });
      list.dispose();
      observer.takeRecords();
      writes = 0;
      sibling.select(2);
      await Promise.resolve();
      const survivor = sibling.active();
      const staleWrites = writes + observer.takeRecords().length;
      for (const el of sibling.root.children) observer.observe(el, { attributeFilter: ['class'] });
      sibling.dispose();
      observer.takeRecords();
      writes = 0;
      sibling.counts();
      sibling.select(1);
      await Promise.resolve();
      const released = { ...sibling.counts(), writes: writes + observer.takeRecords().length };
      observer.disconnect();
      return {
        mounted,
        initial,
        change,
        reordered,
        reorderWrites,
        both,
        survivor,
        staleWrites,
        released,
      };
    },
    { api, size },
  );
  assert.equal(run.mounted, size);
  assert.deepEqual(run.initial, ['1']);
  assert.deepEqual(
    run.change,
    api === 'createList'
      ? {
          ids: optimized ? 0 : 2 * size,
          labels: optimized ? 0 : size,
          // The generic path still evaluates every getter, but only the
          // previously selected row and the new selection need a write.
          writes: 2,
          active: ['2'],
        }
      : { reads: optimized ? 1 : size, writes: 2, active: ['2'] },
  );
  assert(run.reordered);
  assert.equal(run.reorderWrites, 0);
  assert.deepEqual(run.both, [['1'], ['1']]);
  assert.deepEqual(run.survivor, ['2']);
  assert.equal(run.staleWrites, 0);
  assert.deepEqual(
    run.released,
    api === 'createList' ? { ids: 0, labels: 0, writes: 0 } : { reads: 0, writes: 0 },
  );
  return run.change;
}

async function checkTable(page: Page, size: number, optimized: boolean) {
  const run = await page.evaluate((n) => window.keyedSelection.probe(n), size);
  assert.equal(run.mounted, size);
  assert(run.reordered && run.replaced && run.removed);
  assert.deepEqual(run.restored, ['1']);
  assert.deepEqual(run.selectionFirst, ['3']);
  assert.deepEqual(run.listFirst, ['1']);
  assert.deepEqual(run.both, [['2'], ['2']]);
  assert.deepEqual(run.cleared, [[], ['1']]);
  assert.deepEqual(run.reinserted, ['1']);
  assert.deepEqual(run.survivor, ['2']);
  assert.equal(run.staleWrites, 0);
  assert.deepEqual(run.released, { ids: 0, labels: 0, writes: 0, active: [] });
  assert.deepEqual(run.repeat, { ids: 0, labels: 0, writes: 0, active: ['2'] });
  assert.deepEqual(run.edit, {
    ids: optimized ? 0 : 2,
    labels: 1,
    writes: 0,
    active: ['1'],
    retained: true,
    text: 'edited',
  });
  for (const [step, key, writes] of [
    [run.initial, '1', 1],
    [run.change, '2', 2],
    [run.batched, '1', 2],
  ] as const) {
    assert.deepEqual(step.active, [key]);
    assert.equal(step.writes, writes);
    assert.equal(step.labels, optimized ? 0 : size);
    assert.equal(step.ids, optimized ? 0 : 2 * size);
  }
  return run.change;
}

const browser = await chromium.launch();
try {
  console.log('Chromium', browser.version());
  for (const mode of ['baseline', 'default', 'js', 'wasm'] as const) {
    const optimized = mode !== 'baseline';
    for (const fixture of ['keyed-selection', 'list-selection', 'identity-selection']) {
      const table = fixture === 'keyed-selection';
      const identity = fixture === 'identity-selection';
      const compiler =
        mode === 'baseline'
          ? purity({ keyedSelection: false })
          : mode === 'default'
            ? purity()
            : purity({ execution: mode });
      const result = await build({
        configFile: false,
        envDir: false,
        publicDir: false,
        mode: 'production',
        logLevel: 'warn',
        plugins: identity ? [compiler, countIdentityReads] : [compiler],
        build: {
          write: false,
          rolldownOptions: { input: resolve(import.meta.dirname, `fixtures/${fixture}.ts`) },
        },
      });
      assert(!Array.isArray(result) && 'output' in result);
      const [chunk] = result.output;
      assert(result.output.length === 1 && chunk.type === 'chunk');
      const page = await browser.newPage();
      const errors: Error[] = [];
      page.on('pageerror', (e) => errors.push(e));
      await page.addScriptTag({ type: 'module', content: chunk.code });
      console.log(mode, fixture, 'gzip', gzipSync(chunk.code, { level: 9 }).length);
      for (const size of [10, 1000, 10000]) {
        const change = table
          ? await checkTable(page, size, optimized)
          : await checkList(page, size, identity ? 'createIdentity' : 'createList', optimized);
        console.log(size, change);
      }
      if (table && process.argv.includes('--measure'))
        console.log({ mode, size: 10000, ...(await measure(page, 10000)) });
      await page.close();
      assert.deepEqual(errors, []);
    }
  }
} finally {
  await browser.close();
}
