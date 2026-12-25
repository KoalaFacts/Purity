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

  it('scans each SSR subtree just once to bind resources and schedule hydration', async () => {
    const shell = vi.spyOn(appHost, 'querySelectorAll');
    const chunk = document.createElement('section');
    const streamed = vi.spyOn(chunk, 'querySelectorAll');
    chunk.innerHTML =
      '<purity-island data-pi-id="1" data-pi-name="late"><span>x</span></purity-island>';
    const onMount = vi.fn();
    try {
      cleanups.push(
        observeIslands({ late: island(() => html`<span>x</span>`) }, { root: appHost, onMount }),
      );
      appHost.append(chunk);
      // First deliver the mutation, then flush the scheduled load.
      await tick();
      await tick();
      expect([shell.mock.calls.length, streamed.mock.calls.length]).toEqual([1, 1]);
      expect(onMount).toHaveBeenCalledWith(1, chunk.firstElementChild);
    } finally {
      shell.mockRestore();
      streamed.mockRestore();
    }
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

  it('prefers island-local __purity_resources__ over document-level resource keys', async () => {
    const docShell = document.createElement('script');
    docShell.id = '__purity_resources__';
    docShell.type = 'application/json';
    docShell.textContent = JSON.stringify({
      ordered: ['doc-ord'],
      keyed: { 'collision-key': 'from-document-shell' },
    });
    const docBoundary = document.createElement('script');
    docBoundary.id = '__purity_resources_1__';
    docBoundary.type = 'application/json';
    docBoundary.textContent = JSON.stringify({
      keyed: { 'collision-key': 'from-document-boundary', 'doc-only': 'still-readable' },
    });

    appHost.innerHTML =
      '<purity-island data-pi-id="1" data-pi-name="pref" data-pi-trigger="load">' +
      '<span id="local-val"><!--[-->from-island<!--]--></span><span id="doc-val"><!--[-->still-readable<!--]--></span>' +
      '<script id="__purity_resources__" type="application/json">' +
      JSON.stringify({ ordered: ['island-ord'], keyed: { 'collision-key': 'from-island' } }) +
      '</script>' +
      '</purity-island>';
    appHost.appendChild(docShell);
    appHost.appendChild(docBoundary);

    let fetches = 0;
    const seen: Record<string, string | undefined> = {};
    const PrefIsland = island(
      () => {
        const local = resource(
          () => {
            fetches++;
            return Promise.resolve('refetched');
          },
          { key: 'collision-key' },
        );
        const docOnly = resource(
          () => {
            fetches++;
            return Promise.resolve('refetched');
          },
          { key: 'doc-only' },
        );
        seen.local = local();
        seen.docOnly = docOnly();
        return html`<span id="local-val">${() => local() ?? ''}</span><span id="doc-val">${() => docOnly() ?? ''}</span>`;
      },
      { name: 'pref' },
    );

    mountIslands({ pref: PrefIsland }, { root: appHost });
    await tick();
    await tick();
    expect(fetches).toBe(0);
    expect(seen.local).toBe('from-island');
    expect(seen.docOnly).toBe('still-readable');
    expect(document.body.contains(docShell)).toBe(true);
  });

  it('isolates shared resource scripts across independent SSR roots', async () => {
    const rootA = document.createElement('div');
    const rootB = document.createElement('div');
    document.body.appendChild(rootA);
    document.body.appendChild(rootB);

    const makeCard = (seen: string[], onFetch: () => void) =>
      island(
        () => {
          const user = resource(
            () => {
              onFetch();
              return Promise.resolve('fetched-client');
            },
            { key: 'user' },
          );
          const v = user();
          if (v !== undefined) seen.push(v);
          return html`<span class="u">${() => user() ?? ''}</span>`;
        },
        { name: 'user-card' },
      );

    try {
      // 1. In-root scripts: each root reads its own `user` even when another root appears later.
      rootA.innerHTML =
        '<purity-island data-pi-id="1" data-pi-name="user-card" data-pi-trigger="load"><span class="u"><!--[-->root-a<!--]--></span></purity-island>' +
        '<script id="__purity_resources__" type="application/json">{"keyed":{"user":"root-a"}}</script>';
      rootB.innerHTML =
        '<purity-island data-pi-id="1" data-pi-name="user-card" data-pi-trigger="load"><span class="u"><!--[-->root-b<!--]--></span></purity-island>' +
        '<script id="__purity_resources__" type="application/json">{"keyed":{"user":"root-b"}}</script>';

      const seenA: string[] = [];
      const seenB: string[] = [];
      let fetches = 0;
      mountIslands({ 'user-card': makeCard(seenA, () => fetches++) }, { root: rootA });
      mountIslands({ 'user-card': makeCard(seenB, () => fetches++) }, { root: rootB });
      await tick();
      await tick();

      expect(fetches).toBe(0);
      expect(seenA).toEqual(['root-a']);
      expect(seenB).toEqual(['root-b']);

      // 2. Adjacent sibling scripts: rootA uses its own adjacent script and ignores rootB's.
      rootA.innerHTML =
        '<purity-island data-pi-id="1" data-pi-name="user-card" data-pi-trigger="load"><span class="u"><!--[-->adj-a<!--]--></span></purity-island>';
      rootB.innerHTML =
        '<purity-island data-pi-id="1" data-pi-name="user-card" data-pi-trigger="load"><span class="u"><!--[-->adj-b<!--]--></span></purity-island>';
      rootA.insertAdjacentHTML(
        'afterend',
        '<script id="__purity_resources__" type="application/json">{"keyed":{"user":"adj-a"}}</script>',
      );
      rootB.insertAdjacentHTML(
        'afterend',
        '<script id="__purity_resources__" type="application/json">{"keyed":{"user":"adj-b"}}</script>',
      );

      const adjSeenA: string[] = [];
      mountIslands({ 'user-card': makeCard(adjSeenA, () => fetches++) }, { root: rootA });
      await tick();
      await tick();
      expect(fetches).toBe(0);
      expect(adjSeenA).toEqual(['adj-a']);

      // Remove adjacent scripts before scenario 3.
      while (rootA.nextElementSibling?.tagName === 'SCRIPT') rootA.nextElementSibling.remove();
      while (rootB.nextElementSibling?.tagName === 'SCRIPT') rootB.nextElementSibling.remove();

      // 3. Unprimed rootA must not steal rootB's shell or boundary script.
      rootA.innerHTML =
        '<purity-island data-pi-id="1" data-pi-name="user-card" data-pi-trigger="load"><span class="u"><!--[--><!--]--></span></purity-island>';
      rootB.innerHTML =
        '<purity-island data-pi-id="1" data-pi-name="user-card" data-pi-trigger="load"><span class="u"><!--[-->root-b<!--]--></span></purity-island>' +
        '<script id="__purity_resources__" type="application/json">{"keyed":{"user":"steal-me"}}</script>' +
        '<script id="__purity_resources_1__" type="application/json">{"keyed":{"user":"steal-boundary"}}</script>';

      const isolatedSeen: string[] = [];
      let isoFetches = 0;
      const IsolatedCard = island(
        () => {
          const user = resource(
            () => {
              isoFetches++;
              return Promise.resolve('fetched-client');
            },
            { key: 'user' },
          );
          return html`<span class="u">${() => {
            const v = user();
            if (v !== undefined) isolatedSeen.push(v);
            return v ?? '';
          }}</span>`;
        },
        { name: 'user-card' },
      );
      mountIslands({ 'user-card': IsolatedCard }, { root: rootA });
      await tick();
      await tick();
      expect(isoFetches).toBe(1);
      expect(rootA.querySelector('.u')?.textContent).toBe('fetched-client');
      expect(isolatedSeen).toContain('fetched-client');
      expect(isolatedSeen).not.toContain('steal-me');
      expect(isolatedSeen).not.toContain('steal-boundary');
    } finally {
      while (rootA.nextElementSibling?.tagName === 'SCRIPT') rootA.nextElementSibling.remove();
      while (rootB.nextElementSibling?.tagName === 'SCRIPT') rootB.nextElementSibling.remove();
      rootA.remove();
      rootB.remove();
    }
  });

  it('evicts synchronously failing or invalid lazy thunks so retry succeeds', async () => {
    let calls = 0;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const SyncFlaky = vi.fn(() => {
        calls++;
        if (calls === 1) throw new Error('sync load failure');
        if (calls === 2) return {} as never;
        return () => html`<button id="sync-ok">ok</button>`;
      });

      appHost.innerHTML =
        '<purity-island data-pi-id="1" data-pi-name="syncflaky" data-pi-trigger="load"><button id="sync-ok">ok</button></purity-island>';

      mountIslands({ syncflaky: SyncFlaky }, { root: appHost });
      await tick();
      expect(SyncFlaky).toHaveBeenCalledTimes(1);

      mountIslands({ syncflaky: SyncFlaky }, { root: appHost });
      await tick();
      expect(SyncFlaky).toHaveBeenCalledTimes(2);

      mountIslands({ syncflaky: SyncFlaky }, { root: appHost });
      await tick();
      expect(SyncFlaky).toHaveBeenCalledTimes(3);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('rejects positional arrays in observeIslands() while named manifests tolerate out-of-order chunks', async () => {
    expect(() =>
      observeIslands([() => html`<span>bad</span>`] as unknown as Record<string, never>, {
        root: appHost,
      }),
    ).toThrow(/named manifest/);

    const hits: string[] = [];
    const First = island(() => html`<b id="oo-a" @click=${() => hits.push('a')}>A</b>`, {
      name: 'alpha',
    });
    const Second = island(() => html`<b id="oo-b" @click=${() => hits.push('b')}>B</b>`, {
      name: 'beta',
    });
    cleanups.push(observeIslands({ alpha: First, beta: Second }, { root: appHost }));

    const bWrap = document.createElement('purity-island');
    bWrap.setAttribute('data-pi-id', '1');
    bWrap.setAttribute('data-pi-name', 'beta');
    bWrap.innerHTML = '<b id="oo-b">B</b>';
    appHost.appendChild(bWrap);

    const aWrap = document.createElement('purity-island');
    aWrap.setAttribute('data-pi-id', '2');
    aWrap.setAttribute('data-pi-name', 'alpha');
    aWrap.innerHTML = '<b id="oo-a">A</b>';
    appHost.appendChild(aWrap);

    await tick();
    await tick();
    (appHost.querySelector('#oo-b') as HTMLElement).click();
    (appHost.querySelector('#oo-a') as HTMLElement).click();
    expect(hits).toEqual(['b', 'a']);
  });

  it('observeIslands binds enclosing pre-swapped boundary resources and ignores prior closed boundaries', async () => {
    const prevBoundary = document.createElement('script');
    prevBoundary.id = '__purity_resources_2__';
    prevBoundary.type = 'application/json';
    prevBoundary.textContent = JSON.stringify({
      keyed: { item: 'from-sibling-2', stale: 'should-not-leak' },
    });
    const ownBoundary = document.createElement('script');
    ownBoundary.id = '__purity_resources_3__';
    ownBoundary.type = 'application/json';
    ownBoundary.textContent = JSON.stringify({
      keyed: { item: 'from-own-3' },
    });
    document.body.appendChild(prevBoundary);
    document.body.appendChild(ownBoundary);

    const mountPoint = document.createElement('div');
    mountPoint.innerHTML =
      '<!--s:2--><span>done</span><!--/s:2-->' +
      '<!--s:3--><div id="wrapped"><purity-island data-pi-id="1" data-pi-name="pre-swapped" data-pi-trigger="load">' +
      '<span id="ps-val"><!--[-->from-own-3<!--]--></span>' +
      '</purity-island></div><!--/s:3-->';
    appHost.appendChild(mountPoint);

    let fetches = 0;
    const seen: Record<string, string | undefined> = {};
    const PreSwapped = island(
      () => {
        const item = resource(
          () => {
            fetches++;
            return Promise.resolve('refetched-item');
          },
          { key: 'item' },
        );
        const stale = resource(
          () => {
            fetches++;
            return Promise.resolve('client-stale');
          },
          { key: 'stale' },
        );
        seen.item = item();
        seen.stale = stale();
        return html`<span id="ps-val">${() => item() ?? ''}</span>`;
      },
      { name: 'pre-swapped' },
    );

    try {
      cleanups.push(observeIslands({ 'pre-swapped': PreSwapped }, { root: mountPoint }));
      await tick();
      await tick();

      expect(seen.item).toBe('from-own-3');
      expect(seen.stale).not.toBe('should-not-leak');
      expect(fetches).toBe(1);
      expect(document.body.contains(ownBoundary)).toBe(true);
    } finally {
      prevBoundary.remove();
      ownBoundary.remove();
    }
  });
});
