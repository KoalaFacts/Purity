// @vitest-environment jsdom
// SV2-010 — Named manifests, lazy thunk deduplication, streaming island observation,
// shared document resource priming, and trusted-activation limits (ADR 0063).

import { resource, suspense } from '@purityjs/core';
import { html } from '@purityjs/core/jit';
import { state } from '@purityjs/signals';
import { boundaryConcurrency } from '../../ssr/src/concurrency.ts';
import { html as ssrHtml, renderToStream } from '../../ssr/src/index.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { clearHydrationCache } from '../../core/src/ssr/hydration-cache.ts';
import { tick } from '../../core/tests/_helpers.ts';
import { island } from '../src/island.ts';
import { mountIslands, observeIslands } from '../src/island-mount.ts';

function deferredGate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function runInlineScripts(root: ParentNode): void {
  const scripts = root.querySelectorAll('script');
  for (let i = 0; i < scripts.length; i++) {
    const s = scripts[i]!;
    if (s.src || s.getAttribute('type') === 'application/json') continue;
    if (s.textContent) new Function(s.textContent)();
  }
}

describe('SV2-010 — streaming islands, named manifests & activation limits', () => {
  let appHost: HTMLElement;
  let tailHost: HTMLElement;
  let cleanups: Array<() => void>;

  beforeEach(() => {
    clearHydrationCache();
    delete (globalThis as { __purity_swap?: unknown }).__purity_swap;
    appHost = document.createElement('div');
    tailHost = document.createElement('div');
    document.body.append(appHost, tailHost);
    cleanups = [];
  });

  afterEach(() => {
    for (const stop of cleanups.splice(0)) stop();
    appHost.remove();
    tailHost.remove();
    delete (globalThis as { __purity_swap?: unknown }).__purity_swap;
  });

  it('resolves named manifests correctly even when conditional SSR islands are omitted', async () => {
    const aClicked = vi.fn();
    const bClicked = vi.fn();
    const SsrA = island(() => ssrHtml`<button id="btn-a">A</button>`, { name: 'alpha' });
    const SsrB = island(() => ssrHtml`<button id="btn-b">B</button>`, { name: 'beta' });
    const ClientA = island(() => html`<button id="btn-a" @click=${aClicked}>A</button>`, {
      name: 'alpha',
    });
    const ClientB = island(() => html`<button id="btn-b" @click=${bClicked}>B</button>`, {
      name: 'beta',
    });

    const out = await new Response(
      renderToStream(() => ssrHtml`<main>${SsrB()}</main>`, { serializeResources: false }),
    ).text();
    appHost.innerHTML = out;
    void SsrA;

    const onMount = vi.fn();
    mountIslands({ alpha: ClientA, beta: ClientB }, { root: appHost, onMount });
    await tick();

    (appHost.querySelector('#btn-b') as HTMLButtonElement).click();
    expect(bClicked).toHaveBeenCalledTimes(1);
    expect(aClicked).not.toHaveBeenCalled();
    expect(onMount).toHaveBeenCalledWith(1, appHost.querySelector('purity-island'));
  });

  it('observes streamed islands while slower boundary is still pending and cleans up via dispose() and AbortSignal', async () => {
    const slowGate = deferredGate<string>();
    const fastGate = deferredGate<string>();
    const ShellIsland = island(() => ssrHtml`<button id="shell-isl">${() => 0}</button>`, {
      name: 'shell-isl',
    });
    const FastIsland = island(() => ssrHtml`<button id="fast-isl">${() => 0}</button>`, {
      name: 'fast-isl',
    });

    const stream = renderToStream(
      () =>
        ssrHtml`<main>${ShellIsland()}${suspense(
          () => ssrHtml`<p id="b1">${resource(() => slowGate.promise, { key: 'isl-slow' })()}</p>`,
          () => ssrHtml`<span id="b1-fb">pending-1</span>`,
        )}${suspense(
          () =>
            ssrHtml`<div>${resource(() => fastGate.promise, { key: 'isl-fast' })()}${FastIsland()}</div>`,
          () => ssrHtml`<span id="b2-fb">pending-2</span>`,
        )}</main>`,
      { boundaries: boundaryConcurrency(2) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      const shellChunk = decoder.decode((await reader.read()).value, { stream: true });
      appHost.innerHTML = shellChunk;
      runInlineScripts(appHost);

      const shellCount = state(0);
      const fastCount = state(0);
      const controller = new AbortController();
      const onMount = vi.fn();
      const manifest = {
        'shell-isl': island(
          () =>
            html`<button id="shell-isl" @click=${() => shellCount(shellCount() + 1)}>${() => shellCount()}</button>`,
          { name: 'shell-isl' },
        ),
        'fast-isl': island(
          () =>
            html`<button id="fast-isl" @click=${() => fastCount(fastCount() + 1)}>${() => fastCount()}</button>`,
          { name: 'fast-isl' },
        ),
      };

      const stop = observeIslands(manifest, {
        root: appHost,
        onMount,
        signal: controller.signal,
      });
      cleanups.push(stop);
      await tick();

      // Shell island hydrates immediately.
      (appHost.querySelector('#shell-isl') as HTMLButtonElement).click();
      await tick();
      expect(appHost.querySelector('#shell-isl')?.textContent).toBe('1');

      // Fast boundary resolves while slow boundary 1 is still pending.
      fastGate.resolve('fast-data');
      const fastChunk = decoder.decode((await reader.read()).value, { stream: true });
      const chunkDiv = document.createElement('div');
      chunkDiv.innerHTML = fastChunk;
      tailHost.appendChild(chunkDiv);
      runInlineScripts(chunkDiv);
      await tick();
      await tick();

      expect(appHost.querySelector('#b1-fb')?.textContent).toBe('pending-1');
      (appHost.querySelector('#fast-isl') as HTMLButtonElement).click();
      await tick();
      expect(appHost.querySelector('#fast-isl')?.textContent).toBe('1');
      expect(onMount).toHaveBeenCalledTimes(2);

      // Disposing or aborting disconnects MutationObserver cleanly.
      controller.abort();
      const extra = document.createElement('purity-island');
      extra.setAttribute('data-pi-id', '99');
      extra.setAttribute('data-pi-name', 'fast-isl');
      extra.innerHTML = '<button>late</button>';
      appHost.appendChild(extra);
      await tick();
      expect(onMount).toHaveBeenCalledTimes(2);
    } finally {
      slowGate.resolve('done');
      fastGate.resolve('done');
      await reader.cancel().catch(() => {});
    }
  });

  it('deduplicates lazy thunk resolution across instances and retries after rejection', async () => {
    let calls = 0;
    const sharedClicks = state(0);
    const SharedView = (): unknown =>
      html`<button class="dup-btn" @click=${() => sharedClicks(sharedClicks() + 1)}>dup</button>`;
    const lazyShared = vi.fn(async () => {
      calls++;
      await Promise.resolve();
      return { default: SharedView };
    });

    appHost.innerHTML = [
      '<purity-island data-pi-id="1" data-pi-name="card" data-pi-trigger="load"><button class="dup-btn">dup</button></purity-island>',
      '<purity-island data-pi-id="2" data-pi-name="card" data-pi-trigger="load"><button class="dup-btn">dup</button></purity-island>',
    ].join('');

    const stop = observeIslands({ card: lazyShared }, { root: appHost });
    cleanups.push(stop);
    await tick();
    await tick();

    const streamed = document.createElement('purity-island');
    streamed.setAttribute('data-pi-id', '3');
    streamed.setAttribute('data-pi-name', 'card');
    streamed.setAttribute('data-pi-trigger', 'load');
    streamed.innerHTML = '<button class="dup-btn">dup</button>';
    appHost.appendChild(streamed);
    await tick();
    await tick();

    expect(calls).toBe(1);
    expect(lazyShared).toHaveBeenCalledTimes(1);
    for (const btn of appHost.querySelectorAll('.dup-btn')) (btn as HTMLButtonElement).click();
    expect(sharedClicks()).toBe(3);

    // Rejected thunk evicts cache so subsequent retry succeeds.
    let shouldFail = true;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const flakyThunk = vi.fn(async () => {
        if (shouldFail) throw new Error('network hiccup');
        return { default: SharedView };
      });
      const retryEl = document.createElement('div');
      retryEl.innerHTML =
        '<purity-island data-pi-id="1" data-pi-name="flaky" data-pi-trigger="load"><button class="dup-btn">dup</button></purity-island>';
      document.body.appendChild(retryEl);

      mountIslands({ flaky: flakyThunk }, { root: retryEl });
      await tick();
      await tick();
      expect(flakyThunk).toHaveBeenCalledTimes(1);

      shouldFail = false;
      mountIslands({ flaky: flakyThunk }, { root: retryEl });
      await tick();
      await tick();
      expect(flakyThunk).toHaveBeenCalledTimes(2);
      (retryEl.querySelector('.dup-btn') as HTMLButtonElement).click();
      expect(sharedClicks()).toBe(4);
      retryEl.remove();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('preserves document-level boundary resource scripts across multiple streamed sibling islands', async () => {
    const gate = deferredGate<string>();
    const First = island(
      () =>
        ssrHtml`<span id="i1">${resource(() => gate.promise, { key: 'shared-boundary-key' })()}</span>`,
      { name: 'first' },
    );
    const Second = island(
      () =>
        ssrHtml`<span id="i2">${resource(() => gate.promise, { key: 'shared-boundary-key' })()}</span>`,
      { name: 'second' },
    );

    const stream = renderToStream(
      () =>
        ssrHtml`<main>${suspense(
          () => ssrHtml`<section>${First()}${Second()}</section>`,
          () => ssrHtml`<b>fb</b>`,
        )}</main>`,
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      appHost.innerHTML = decoder.decode((await reader.read()).value, { stream: true });
      runInlineScripts(appHost);

      let clientFetchCount = 0;
      const clientRes = () =>
        resource(
          () => {
            clientFetchCount++;
            return Promise.resolve('client-refetch');
          },
          { key: 'shared-boundary-key' },
        );

      const FirstClient = island(() => html`<span id="i1">${() => clientRes()() ?? ''}</span>`, {
        name: 'first',
      });
      const SecondClient = island(() => html`<span id="i2">${() => clientRes()() ?? ''}</span>`, {
        name: 'second',
      });

      const onMount = vi.fn();
      const stop = observeIslands(
        { first: FirstClient, second: SecondClient },
        { root: appHost, onMount },
      );
      cleanups.push(stop);

      gate.resolve('primed-from-boundary');
      const chunkDiv = document.createElement('div');
      chunkDiv.innerHTML = decoder.decode((await reader.read()).value, { stream: true });
      tailHost.appendChild(chunkDiv);
      runInlineScripts(chunkDiv);
      await tick();
      await tick();

      expect(onMount).toHaveBeenCalledTimes(2);
      expect(clientFetchCount).toBe(0);
      expect(appHost.querySelector('#i1')?.textContent).toBe('primed-from-boundary');
      expect(appHost.querySelector('#i2')?.textContent).toBe('primed-from-boundary');
      expect(document.getElementById('__purity_resources_1__')).not.toBeNull();
    } finally {
      gate.resolve('done');
      await reader.cancel().catch(() => {});
    }
  });

  it('replays plain click on interact island and skips replay for modified clicks, file pickers, and new-tab links', async () => {
    const plainHits: number[] = [];
    const modifiedHits = vi.fn();
    const fileHits = vi.fn();
    const linkHits = vi.fn();

    appHost.innerHTML = [
      '<purity-island data-pi-id="1" data-pi-name="plain" data-pi-trigger="interact"><button id="i-plain">go</button></purity-island>',
      '<purity-island data-pi-id="2" data-pi-name="mod" data-pi-trigger="interact"><button id="i-mod">mod</button></purity-island>',
      '<purity-island data-pi-id="3" data-pi-name="picker" data-pi-trigger="interact"><input id="i-file" type="file" /></purity-island>',
      '<purity-island data-pi-id="4" data-pi-name="ext" data-pi-trigger="interact"><a id="i-link" href="#ext" target="_blank">ext</a></purity-island>',
    ].join('');

    const onMount = vi.fn();
    mountIslands(
      {
        plain: island(
          () => html`<button id="i-plain" @click=${() => plainHits.push(1)}>go</button>`,
          {
            name: 'plain',
            hydrate: 'interact',
          },
        ),
        mod: island(() => html`<button id="i-mod" @click=${modifiedHits}>mod</button>`, {
          name: 'mod',
          hydrate: 'interact',
        }),
        picker: island(() => html`<input id="i-file" type="file" @click=${fileHits} />`, {
          name: 'picker',
          hydrate: 'interact',
        }),
        ext: island(
          () => html`<a id="i-link" href="#ext" target="_blank" @click=${linkHits}>ext</a>`,
          { name: 'ext', hydrate: 'interact' },
        ),
      },
      { root: appHost, onMount },
    );

    const plainBtn = appHost.querySelector('#i-plain') as HTMLButtonElement;
    plainBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await tick();
    await tick();
    expect(plainHits).toEqual([1]);

    const modBtn = appHost.querySelector('#i-mod') as HTMLButtonElement;
    modBtn.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }),
    );
    await tick();
    await tick();
    expect(modifiedHits).not.toHaveBeenCalled();

    const fileInput = appHost.querySelector('#i-file') as HTMLInputElement;
    fileInput.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await tick();
    await tick();
    expect(fileHits).not.toHaveBeenCalled();

    const extLink = appHost.querySelector('#i-link') as HTMLAnchorElement;
    extLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await tick();
    await tick();
    expect(linkHits).not.toHaveBeenCalled();

    expect(onMount).toHaveBeenCalledTimes(4);
  });
});
