// @vitest-environment jsdom
// SV2-010 — Early interactivity during SSR streaming & hydration source policy tests (ADR 0063).

import { each, hydrate, resource, suspense } from '@purityjs/core';
import { errorBoundary } from '@purityjs/core/boundary';
import { html as clientHtml } from '@purityjs/core/jit';
import { reveal } from '@purityjs/core/loading';
import { disableHydrationWarnings, enableHydrationWarnings } from '@purityjs/core/runtime';
import { hydrateStream } from '@purityjs/platform/streaming';
import { state } from '@purityjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { clearHydrationCache } from '../../core/src/ssr/hydration-cache.ts';
import { tick } from '../../core/tests/_helpers.ts';
import { boundaryConcurrency } from '../src/concurrency.ts';
import {
  html as ssrHtml,
  renderToStream,
  renderToStreamResponse,
  type RenderToStreamOptions,
} from '../src/index.ts';

interface Gate<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferredGate<T>(): Gate<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function delayedValue<T>(key: string, value: T, ms: number, onFetch?: () => void) {
  return resource(
    () => {
      onFetch?.();
      return new Promise<T>((resolve) => {
        setTimeout(() => resolve(value), ms);
      });
    },
    { key },
  );
}

function gatedValue<T>(key: string, gate: Gate<T>, onFetch?: () => void) {
  return resource(
    () => {
      onFetch?.();
      return gate.promise;
    },
    { key },
  );
}

function runInlineScripts(root: ParentNode): void {
  const scripts = root.querySelectorAll('script');
  for (let i = 0; i < scripts.length; i++) {
    const s = scripts[i]!;
    if (s.src || s.getAttribute('type') === 'application/json') continue;
    const code = s.textContent;
    if (!code) continue;
    // Execute generated SSR inline swap helpers against the active jsdom globals.
    new Function(code)();
  }
}

async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
): Promise<string | null> {
  const { value, done } = await reader.read();
  if (done) {
    const tail = decoder.decode();
    return tail || null;
  }
  return decoder.decode(value, { stream: true });
}

const renderers = [
  {
    name: 'renderToStream',
    render: async (view: () => unknown, options: RenderToStreamOptions = {}) =>
      renderToStream(view, options),
  },
  {
    name: 'renderToStreamResponse',
    render: async (view: () => unknown, options: RenderToStreamOptions = {}) =>
      (await renderToStreamResponse(view, options)).body,
  },
];

describe('SV2-010 — early streaming hydration & bootstrapModules', () => {
  let appHost: HTMLElement;
  let tailHost: HTMLElement;
  let unmounts: Array<() => void>;

  beforeEach(() => {
    clearHydrationCache();
    disableHydrationWarnings();
    delete (globalThis as { __purity_swap?: unknown }).__purity_swap;
    appHost = document.createElement('div');
    tailHost = document.createElement('div');
    document.body.append(appHost, tailHost);
    unmounts = [];
  });

  afterEach(() => {
    for (const unmount of unmounts.splice(0)) unmount();
    disableHydrationWarnings();
    appHost.remove();
    tailHost.remove();
    delete (globalThis as { __purity_swap?: unknown }).__purity_swap;
  });

  function appendTailChunk(html: string): void {
    const chunkDiv = document.createElement('div');
    chunkDiv.innerHTML = html;
    tailHost.appendChild(chunkDiv);
    runInlineScripts(chunkDiv);
  }

  it.each(renderers)(
    '$name: shell controls stay interactive & keep input identity while pending; fast out-of-order boundary adopts with 0 refetches',
    async ({ render }) => {
      const slowGate = deferredGate<string>();
      const fastGate = deferredGate<string>();

      const stream = await render(
        () =>
          ssrHtml`<main><input id="shell-input" value="init" /><button id="shell-btn">${() => 0}</button>${suspense(
            () =>
              ssrHtml`<section id="b1"><button id="b1-btn">${gatedValue('slow-key', slowGate)()}</button></section>`,
            () => ssrHtml`<span id="b1-fb">loading-1</span>`,
          )}${suspense(
            () =>
              ssrHtml`<section id="b2"><button id="b2-btn">${gatedValue('fast-key', fastGate)()}</button></section>`,
            () => ssrHtml`<span id="b2-fb">loading-2</span>`,
          )}</main>`,
        { boundaries: boundaryConcurrency(2) },
      );

      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        const shellChunk = await readChunk(reader, decoder);
        expect(shellChunk).not.toBeNull();
        appHost.innerHTML = shellChunk!;
        runInlineScripts(appHost);

        // User edits shell input before client JS finishes hydrating.
        const inputEl = appHost.querySelector('#shell-input') as HTMLInputElement;
        inputEl.value = 'user-typed';

        let clientFetchCount = 0;
        const ClientApp = () => {
          const shellCount = state(0);
          return clientHtml`<main><input id="shell-input" value="init" /><button id="shell-btn" @click=${() => shellCount(shellCount() + 1)}>${() => shellCount()}</button>${suspense(
            () => {
              const slowRes = gatedValue('slow-key', deferredGate<string>(), () => {
                clientFetchCount++;
              });
              const b1Count = state(0);
              return clientHtml`<section id="b1"><button id="b1-btn" @click=${() => b1Count(b1Count() + 1)}>${() => `${slowRes() ?? ''}:${b1Count()}`}</button></section>`;
            },
            () => clientHtml`<span id="b1-fb">loading-1</span>`,
          )}${suspense(
            () => {
              const fastRes = gatedValue('fast-key', deferredGate<string>(), () => {
                clientFetchCount++;
              });
              const b2Count = state(0);
              return clientHtml`<section id="b2"><button id="b2-btn" @click=${() => b2Count(b2Count() + 1)}>${() => `${fastRes() ?? ''}:${b2Count()}`}</button></section>`;
            },
            () => clientHtml`<span id="b2-fb">loading-2</span>`,
          )}</main>`;
        };

        unmounts.push(hydrateStream(appHost, ClientApp).unmount);

        // Shell control responds while both boundaries are still pending; input keeps identity & value.
        expect(appHost.querySelector('#shell-input')).toBe(inputEl);
        expect(inputEl.value).toBe('user-typed');
        expect(appHost.querySelector('#b1-fb')?.textContent).toBe('loading-1');
        expect(appHost.querySelector('#b2-fb')?.textContent).toBe('loading-2');

        (appHost.querySelector('#shell-btn') as HTMLButtonElement).click();
        await tick();
        expect(appHost.querySelector('#shell-btn')?.textContent).toBe('1');

        // Boundary 2 settles first while boundary 1 is still blocked on slowGate.
        fastGate.resolve('fast-ready');
        const fastChunk = await readChunk(reader, decoder);
        expect(fastChunk).toContain('purity-s-2');
        appendTailChunk(fastChunk!);
        await tick();

        expect(appHost.querySelector('#b1-fb')?.textContent).toBe('loading-1');
        const b2Btn = appHost.querySelector('#b2-btn') as HTMLButtonElement;
        expect(b2Btn.textContent).toContain('fast-ready');
        b2Btn.click();
        await tick();
        expect(b2Btn.textContent).toBe('fast-ready:1');
        expect(clientFetchCount).toBe(0);
        expect(appHost.querySelector('#shell-input')).toBe(inputEl);
        expect(inputEl.value).toBe('user-typed');

        // Release boundary 1 now and confirm it hydrates in place with 0 client refetches.
        slowGate.resolve('slow-ready');
        const slowChunk = await readChunk(reader, decoder);
        expect(slowChunk).toContain('purity-s-1');
        appendTailChunk(slowChunk!);
        await tick();

        const b1Btn = appHost.querySelector('#b1-btn') as HTMLButtonElement;
        expect(b1Btn.textContent).toContain('slow-ready');
        b1Btn.click();
        await tick();
        expect(b1Btn.textContent).toBe('slow-ready:1');
        expect(clientFetchCount).toBe(0);
        expect(appHost.querySelector('#shell-input')).toBe(inputEl);
        expect(inputEl.value).toBe('user-typed');
      } finally {
        slowGate.resolve('done');
        fastGate.resolve('done');
        await reader.cancel().catch(() => {});
      }
    },
  );

  it('adopts a boundary that already settled before hydrateStream() ran without refetching', async () => {
    const slowGate = deferredGate<string>();
    const stream = renderToStream(
      () =>
        ssrHtml`<main><button id="shell-btn">s</button>${suspense(
          () => ssrHtml`<b id="b1">${gatedValue('late-b1', slowGate)()}</b>`,
          () => ssrHtml`<i>wait-1</i>`,
        )}${suspense(
          () => ssrHtml`<b id="b2">${delayedValue('early-b2', 'settled-early', 5)()}</b>`,
          () => ssrHtml`<i>wait-2</i>`,
        )}</main>`,
      { boundaries: boundaryConcurrency(2) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      const shellChunk = await readChunk(reader, decoder);
      appHost.innerHTML = shellChunk!;
      runInlineScripts(appHost);

      // Boundary 2 swaps into DOM BEFORE hydrateStream() is invoked.
      const earlyChunk = await readChunk(reader, decoder);
      expect(earlyChunk).toContain('purity-s-2');
      appendTailChunk(earlyChunk!);
      expect(appHost.querySelector('#b2')?.textContent).toBe('settled-early');

      let clientFetchCount = 0;
      const b2Clicks = state(0);
      const b1Clicks = state(0);

      unmounts.push(
        hydrateStream(
          appHost,
          () =>
            clientHtml`<main><button id="shell-btn">s</button>${suspense(
              () => {
                const r1 = gatedValue('late-b1', deferredGate<string>(), () => {
                  clientFetchCount++;
                });
                return clientHtml`<b id="b1" @click=${() => b1Clicks(b1Clicks() + 1)}>${() => r1() ?? ''}</b>`;
              },
              () => clientHtml`<i>wait-1</i>`,
            )}${suspense(
              () => {
                const r2 = delayedValue('early-b2', 'refetch', 5, () => {
                  clientFetchCount++;
                });
                return clientHtml`<b id="b2" @click=${() => b2Clicks(b2Clicks() + 1)}>${() => r2() ?? ''}</b>`;
              },
              () => clientHtml`<i>wait-2</i>`,
            )}</main>`,
        ).unmount,
      );

      (appHost.querySelector('#b2') as HTMLElement).click();
      await tick();
      expect(b2Clicks()).toBe(1);
      expect(clientFetchCount).toBe(0);

      // Slow boundary settles after hydrateStream() ran and still hydrates cleanly.
      slowGate.resolve('arrived-late');
      const lateChunk = await readChunk(reader, decoder);
      appendTailChunk(lateChunk!);
      await tick();

      (appHost.querySelector('#b1') as HTMLElement).click();
      expect(appHost.querySelector('#b1')?.textContent).toBe('arrived-late');
      expect(b1Clicks()).toBe(1);
      expect(clientFetchCount).toBe(0);
    } finally {
      slowGate.resolve('done');
      await reader.cancel().catch(() => {});
    }
  });

  it('preserves pending suspense markers inside root-fragment templates', async () => {
    const gate = deferredGate<string>();
    const stream = renderToStream(
      () =>
        ssrHtml`<button id="frag-btn">go</button>${suspense(
          () => ssrHtml`<p id="frag-p">${gatedValue('frag-key', gate)()}</p>`,
          () => ssrHtml`<span>pending</span>`,
        )}`,
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      appHost.innerHTML = (await readChunk(reader, decoder))!;
      runInlineScripts(appHost);

      const shellClicks = state(0);
      const fragClicks = state(0);
      unmounts.push(
        hydrateStream(
          appHost,
          () =>
            clientHtml`<button id="frag-btn" @click=${() => shellClicks(shellClicks() + 1)}>go</button>${suspense(
              () => {
                const r = gatedValue('frag-key', deferredGate<string>());
                return clientHtml`<p id="frag-p" @click=${() => fragClicks(fragClicks() + 1)}>${() => r() ?? ''}</p>`;
              },
              () => clientHtml`<span>pending</span>`,
            )}`,
        ).unmount,
      );

      (appHost.querySelector('#frag-btn') as HTMLButtonElement).click();
      expect(shellClicks()).toBe(1);

      gate.resolve('fragment-ok');
      appendTailChunk((await readChunk(reader, decoder))!);
      await tick();

      const p = appHost.querySelector('#frag-p') as HTMLElement;
      expect(p.textContent).toBe('fragment-ok');
      p.click();
      expect(fragClicks()).toBe(1);
    } finally {
      gate.resolve('done');
      await reader.cancel().catch(() => {});
    }
  });

  it('registers nested pending boundaries via __purity_swap(parent, [child]) and hydrates child independently', async () => {
    const outerGate = deferredGate<string>();
    const innerGate = deferredGate<string>();
    const stream = renderToStream(
      () =>
        ssrHtml`<div id="wrap">${suspense(
          () =>
            ssrHtml`<section id="outer"><button id="outer-btn">${gatedValue('outer-k', outerGate)()}</button>${suspense(
              () => ssrHtml`<em id="inner">${gatedValue('inner-k', innerGate)()}</em>`,
              () => ssrHtml`<u id="inner-fb">inner-wait</u>`,
            )}</section>`,
          () => ssrHtml`<u id="outer-fb">outer-wait</u>`,
        )}</div>`,
      { boundaries: boundaryConcurrency(2) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      appHost.innerHTML = (await readChunk(reader, decoder))!;
      runInlineScripts(appHost);

      let refetches = 0;
      const outerClicks = state(0);
      const innerClicks = state(0);
      unmounts.push(
        hydrateStream(
          appHost,
          () =>
            clientHtml`<div id="wrap">${suspense(
              () => {
                const rOuter = gatedValue('outer-k', deferredGate<string>(), () => {
                  refetches++;
                });
                return clientHtml`<section id="outer"><button id="outer-btn" @click=${() => outerClicks(outerClicks() + 1)}>${() => rOuter() ?? ''}</button>${suspense(
                  () => {
                    const rInner = gatedValue('inner-k', deferredGate<string>(), () => {
                      refetches++;
                    });
                    return clientHtml`<em id="inner" @click=${() => innerClicks(innerClicks() + 1)}>${() => rInner() ?? ''}</em>`;
                  },
                  () => clientHtml`<u id="inner-fb">inner-wait</u>`,
                )}</section>`;
              },
              () => clientHtml`<u id="outer-fb">outer-wait</u>`,
            )}</div>`,
        ).unmount,
      );

      outerGate.resolve('outer-done');
      const outerChunk = await readChunk(reader, decoder);
      expect(outerChunk).toContain('__purity_swap(1,[2])');
      appendTailChunk(outerChunk!);
      await tick();

      const swap = (globalThis as { __purity_swap?: { p?: Set<number> } }).__purity_swap;
      expect(swap?.p?.has(2)).toBe(true);
      expect(appHost.querySelector('#inner-fb')?.textContent).toBe('inner-wait');
      (appHost.querySelector('#outer-btn') as HTMLButtonElement).click();
      expect(outerClicks()).toBe(1);
      expect(refetches).toBe(0);

      innerGate.resolve('inner-done');
      appendTailChunk((await readChunk(reader, decoder))!);
      await tick();

      expect(appHost.querySelector('#inner')?.textContent).toBe('inner-done');
      (appHost.querySelector('#inner') as HTMLElement).click();
      expect(innerClicks()).toBe(1);
      expect(refetches).toBe(0);
    } finally {
      outerGate.resolve('done');
      innerGate.resolve('done');
      await reader.cancel().catch(() => {});
    }
  });

  it('collapsed fallback promotion (__purity_swap(id,0,1)) reveals fallback without prematurely running client view', async () => {
    const g1 = deferredGate<string>();
    const g2 = deferredGate<string>();
    const g3 = deferredGate<string>();

    const stream = renderToStream(
      () =>
        ssrHtml`<section>${reveal(
          () =>
            ssrHtml`${suspense(
              () => ssrHtml`<p id="r1">${gatedValue('rk1', g1)()}</p>`,
              () => ssrHtml`<span>fb1</span>`,
            )}${suspense(
              () => ssrHtml`<p id="r2">${gatedValue('rk2', g2)()}</p>`,
              () => ssrHtml`<span id="fb2">fb2-promoted</span>`,
            )}${suspense(
              () => ssrHtml`<p id="r3">${gatedValue('rk3', g3)()}</p>`,
              () => ssrHtml`<span>fb3</span>`,
            )}`,
          { order: 'forwards', tail: 'collapsed' },
        )}</section>`,
      { boundaries: boundaryConcurrency(3) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      appHost.innerHTML = (await readChunk(reader, decoder))!;
      runInlineScripts(appHost);

      const v2Calls = vi.fn();
      const r2Clicks = state(0);
      unmounts.push(
        hydrateStream(
          appHost,
          () =>
            clientHtml`<section>${reveal(
              () =>
                clientHtml`${suspense(
                  () =>
                    clientHtml`<p id="r1">${() => gatedValue('rk1', deferredGate<string>())() ?? ''}</p>`,
                  () => clientHtml`<span>fb1</span>`,
                )}${suspense(
                  () => {
                    v2Calls();
                    const res = gatedValue('rk2', deferredGate<string>());
                    return clientHtml`<p id="r2" @click=${() => r2Clicks(r2Clicks() + 1)}>${() => res() ?? ''}</p>`;
                  },
                  () => clientHtml`<span id="fb2">fb2-promoted</span>`,
                )}${suspense(
                  () =>
                    clientHtml`<p id="r3">${() => gatedValue('rk3', deferredGate<string>())() ?? ''}</p>`,
                  () => clientHtml`<span>fb3</span>`,
                )}`,
              { order: 'forwards', tail: 'collapsed' },
            )}</section>`,
        ).unmount,
      );

      expect(v2Calls).not.toHaveBeenCalled();

      // Boundary 1 resolves first -> promotes boundary 2 collapsed fallback via __purity_swap(2,0,1).
      g1.resolve('v1-ready');
      const b1Chunk = await readChunk(reader, decoder);
      expect(b1Chunk).toContain('purity-s-1');
      appendTailChunk(b1Chunk!);
      const promoChunk = b1Chunk!.includes('__purity_swap(2,0,1)')
        ? null
        : await readChunk(reader, decoder);
      if (promoChunk !== null) {
        expect(promoChunk).toContain('__purity_swap(2,0,1)');
        appendTailChunk(promoChunk);
      }
      await tick();

      expect(appHost.querySelector('#fb2')?.textContent).toBe('fb2-promoted');
      expect(v2Calls).not.toHaveBeenCalled();

      g2.resolve('v2-ready');
      let chunk = await readChunk(reader, decoder);
      while (chunk && !chunk.includes('purity-s-2')) {
        appendTailChunk(chunk);
        chunk = await readChunk(reader, decoder);
      }
      expect(chunk).not.toBeNull();
      appendTailChunk(chunk!);
      await tick();

      expect(v2Calls).toHaveBeenCalledTimes(1);
      expect(appHost.querySelector('#r2')?.textContent).toBe('v2-ready');
      (appHost.querySelector('#r2') as HTMLElement).click();
      expect(r2Clicks()).toBe(1);
    } finally {
      g1.resolve('done');
      g2.resolve('done');
      g3.resolve('done');
      await reader.cancel().catch(() => {});
    }
  });

  it('emits bootstrapModules with strict CSP nonces and validates unsafe URLs on both stream entrypoints', async () => {
    const out = await new Response(
      renderToStream(() => ssrHtml`<p>ok</p>`, {
        nonce: 'abc_123',
        serializeResources: false,
        bootstrapModules: ['/client.js', '/mod.js?q="quoted"'],
      }),
    ).text();

    expect(out).toBe(
      '<p>ok</p>' +
        '<script type="module" async src="/client.js" nonce="abc_123"></script>' +
        '<script type="module" async src="/mod.js?q=&quot;quoted&quot;" nonce="abc_123"></script>',
    );

    const badValues: unknown[] = [
      'not-an-array',
      [''],
      ['   '],
      ['/bad\nline.js'],
      ['/bad\rline.js'],
      ['javascript:alert(1)'],
      ['  VbScript:msgbox(1)'],
      ['DATA:text/javascript,alert(1)'],
    ];
    for (const bad of badValues) {
      expect(() =>
        renderToStream(() => ssrHtml`<p>x</p>`, {
          bootstrapModules: bad as readonly string[],
        }),
      ).toThrow(/invalid bootstrapModules/);
      await expect(
        renderToStreamResponse(() => ssrHtml`<p>x</p>`, {
          bootstrapModules: bad as readonly string[],
        }),
      ).rejects.toThrow(/invalid bootstrapModules/);
    }
  });

  it('folds escaped bootstrapModules import() calls into the nonced swap bootstrap script when streaming boundaries are pending', async () => {
    const gate = deferredGate<string>();
    const stream = renderToStream(
      () =>
        ssrHtml`<main>${suspense(
          () => ssrHtml`<p>${gatedValue('boot-pending', gate)()}</p>`,
          () => ssrHtml`<span>loading</span>`,
        )}</main>`,
      {
        nonce: 'n_1',
        serializeResources: false,
        bootstrapModules: ['/client.js', '/x?q="</script>'],
      },
    );
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      let head = '';
      while (!head.includes('<script nonce="n_1">') || !head.includes('</script>')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        head += decoder.decode(chunk.value, { stream: true });
      }
      const match = /<script nonce="n_1">([\s\S]*?)<\/script>/.exec(head);
      expect(match).not.toBeNull();
      const body = match![1]!;
      expect(body).toContain('window.__purity_swap');
      expect(body).toContain(';import("/client.js");import("/x?q=\\"\\u003c/script\\u003e")');
      expect(body).not.toContain('</script>');
      expect(head).not.toMatch(/<script[^>]*\btype="module"\s+async\s+src=/);
    } finally {
      gate.resolve('done');
      await reader.cancel().catch(() => {});
    }
  });

  it('emits hydration mismatch warnings inside streamed boundaries and recovers via fresh mount on structural failure', async () => {
    // Part A: mismatch warning enabled inside streamed boundary
    const g1 = deferredGate<string>();
    const s1 = renderToStream(
      () =>
        ssrHtml`<div>${suspense(
          () => ssrHtml`<p id="warn-p">server text ${gatedValue('wk', g1)()}</p>`,
          () => ssrHtml`<span>w</span>`,
        )}</div>`,
    );
    const r1 = s1.getReader();
    const d1 = new TextDecoder();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      appHost.innerHTML = (await readChunk(r1, d1))!;
      runInlineScripts(appHost);
      enableHydrationWarnings();
      unmounts.push(
        hydrateStream(
          appHost,
          () =>
            clientHtml`<div>${suspense(
              () => clientHtml`<p id="warn-p">client text ${'done'}</p>`,
              () => clientHtml`<span>w</span>`,
            )}</div>`,
        ).unmount,
      );
      g1.resolve('done');
      appendTailChunk((await readChunk(r1, d1))!);
      await tick();

      expect(warn.mock.calls.some((args) => String(args[0]).includes('Hydration mismatch'))).toBe(
        true,
      );
    } finally {
      warn.mockRestore();
      disableHydrationWarnings();
      g1.resolve('done');
      await r1.cancel().catch(() => {});
    }

    // Part B: structural mismatch throws during walk -> fresh mount fallback stays interactive
    appHost.innerHTML = '';
    tailHost.innerHTML = '';
    delete (globalThis as { __purity_swap?: unknown }).__purity_swap;
    clearHydrationCache();

    const g2 = deferredGate<string>();
    const s2 = renderToStream(
      () =>
        ssrHtml`<div>${suspense<unknown>(
          () => {
            gatedValue('rec-k', g2)();
            return 'plain text only';
          },
          () => ssrHtml`<span>w</span>`,
        )}</div>`,
    );
    const r2 = s2.getReader();
    const d2 = new TextDecoder();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      appHost.innerHTML = (await readChunk(r2, d2))!;
      runInlineScripts(appHost);
      const count = state(0);
      unmounts.push(
        hydrateStream(
          appHost,
          () =>
            clientHtml`<div>${suspense(
              () =>
                clientHtml`<button id="rec-btn" @click=${() => count(count() + 1)}>${() => `recovered:${count()}`}</button>`,
              () => clientHtml`<span>w</span>`,
            )}</div>`,
        ).unmount,
      );

      g2.resolve('done');
      appendTailChunk((await readChunk(r2, d2))!);
      await tick();

      expect(
        errSpy.mock.calls.some((args) => String(args[0]).includes('Hydration walk failed')),
      ).toBe(true);
      const btn = appHost.querySelector('#rec-btn') as HTMLButtonElement;
      expect(btn).not.toBeNull();
      expect(btn.textContent).toBe('recovered:0');
      btn.click();
      await tick();
      expect(btn.textContent).toBe('recovered:1');
    } finally {
      errSpy.mockRestore();
      g2.resolve('done');
      await r2.cancel().catch(() => {});
    }
  });

  it('drops pending listeners on unmount and does not leak streaming hook to plain hydrate()', async () => {
    const gate = deferredGate<string>();
    const stream = renderToStream(
      () =>
        ssrHtml`<div>${suspense(
          () => ssrHtml`<p>${gatedValue('dispose-k', gate)()}</p>`,
          () => ssrHtml`<span>wait</span>`,
        )}</div>`,
    );
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      appHost.innerHTML = (await readChunk(reader, decoder))!;
      runInlineScripts(appHost);

      const pendingView = vi.fn(() => clientHtml`<p>hydrated</p>`);
      const mounted = hydrateStream(
        appHost,
        () => clientHtml`<div>${suspense(pendingView, () => clientHtml`<span>wait</span>`)}</div>`,
      );
      mounted.unmount();

      gate.resolve('done');
      appendTailChunk((await readChunk(reader, decoder))!);
      await tick();

      expect(pendingView).not.toHaveBeenCalled();

      // Plain hydrate() on an unrelated root must still run without leftover streaming capture.
      const plainHost = document.createElement('div');
      plainHost.innerHTML = '<div><!--[--><!--s:99--><p>inline</p><!--/s:99--><!--]--></div>';
      document.body.appendChild(plainHost);
      const plainView = vi.fn(() => clientHtml`<p>inline</p>`);
      const plainMount = hydrate(
        plainHost,
        () => clientHtml`<div>${suspense(plainView, () => clientHtml`<span>wait</span>`)}</div>`,
      );
      expect(plainView).toHaveBeenCalledTimes(1);
      plainMount.unmount();
      plainHost.remove();
    } finally {
      gate.resolve('done');
      await reader.cancel().catch(() => {});
    }
  });

  it('hydrates array-valued (and cyclic) suspense() views without stringifying objects', async () => {
    const gate = deferredGate<string>();
    const stream = renderToStream(
      () =>
        ssrHtml`<section>${suspense<unknown>(
          () => [
            ssrHtml`<b id="arr-a">${gatedValue('arr-k', gate)()}</b>`,
            ' / ',
            ssrHtml`<i id="arr-b">two</i>`,
          ],
          () => ssrHtml`<span>loading-array</span>`,
        )}</section>`,
    );
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      appHost.innerHTML = (await readChunk(reader, decoder))!;
      runInlineScripts(appHost);

      const hits = state(0);
      unmounts.push(
        hydrateStream(
          appHost,
          () =>
            clientHtml`<section>${suspense<unknown>(
              () => {
                const r = gatedValue('arr-k', deferredGate<string>());
                const cyclic: unknown[] = [
                  clientHtml`<b id="arr-a" @click=${() => hits(hits() + 1)}>${() => r() ?? ''}</b>`,
                  ' / ',
                  clientHtml`<i id="arr-b">two</i>`,
                ] as unknown[];
                cyclic.push(cyclic);
                return cyclic;
              },
              () => clientHtml`<span>loading-array</span>`,
            )}</section>`,
        ).unmount,
      );

      gate.resolve('one');
      appendTailChunk((await readChunk(reader, decoder))!);
      await tick();

      const b = appHost.querySelector('#arr-a') as HTMLElement;
      const i = appHost.querySelector('#arr-b') as HTMLElement;
      expect(b.textContent).toBe('one');
      expect(i.textContent).toBe('two');
      expect(appHost.textContent).not.toContain('[object Object]');
      b.click();
      expect(hits()).toBe(1);
    } finally {
      gate.resolve('done');
      await reader.cancel().catch(() => {});
    }
  });

  it('routes async streamed suspense() view throws to enclosing errorBoundary on owner chain', async () => {
    const gate = deferredGate<string>();
    const stream = renderToStream(
      () =>
        ssrHtml`<main>${errorBoundary(
          () =>
            suspense(
              () => ssrHtml`<p id="ok-ssr">${gatedValue('err-k', gate)()}</p>`,
              () => ssrHtml`<span id="err-fb">waiting</span>`,
            ),
          (err) => ssrHtml`<div id="caught-eb">${(err as Error).message}</div>`,
        )}</main>`,
    );
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      appHost.innerHTML = (await readChunk(reader, decoder))!;
      runInlineScripts(appHost);

      unmounts.push(
        hydrateStream(
          appHost,
          () =>
            clientHtml`<main>${errorBoundary(
              () =>
                suspense(
                  () => {
                    throw new Error('client stream render failed');
                  },
                  () => clientHtml`<span id="err-fb">waiting</span>`,
                ),
              (err) => clientHtml`<div id="caught-eb">${(err as Error).message}</div>`,
            )}</main>`,
        ).unmount,
      );

      expect(appHost.querySelector('#err-fb')?.textContent).toBe('waiting');

      gate.resolve('server-ok');
      appendTailChunk((await readChunk(reader, decoder))!);
      await tick();

      expect(appHost.querySelector('#caught-eb')?.textContent).toBe('client stream render failed');
      expect(appHost.querySelector('#ok-ssr')).toBeNull();
    } finally {
      gate.resolve('done');
      await reader.cancel().catch(() => {});
    }
  });

  it('binds accessor-valued suspense() views and array accessors reactively on swap', async () => {
    const g1 = deferredGate<string>();
    const g2 = deferredGate<number>();
    const stream = renderToStream(
      () =>
        ssrHtml`<main><p id="acc-single">${suspense<unknown>(
          () => {
            const v = gatedValue('acc-k1', g1)();
            return () => v;
          },
          () => ssrHtml`<span>wait-1</span>`,
        )}</p><p id="acc-arr">${suspense<unknown>(
          () => {
            const n = gatedValue('acc-k2', g2)();
            return [() => n, ' items'];
          },
          () => ssrHtml`<span>wait-2</span>`,
        )}</p></main>`,
      { boundaries: boundaryConcurrency(2) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      appHost.innerHTML = (await readChunk(reader, decoder))!;
      runInlineScripts(appHost);

      const label = state('from-ssr');
      const count = state(7);
      let accCalls = 0;
      const mounted = hydrateStream(
        appHost,
        () =>
          clientHtml`<main><p id="acc-single">${suspense<unknown>(
            () => {
              const r = gatedValue('acc-k1', deferredGate<string>());
              return () => {
                accCalls++;
                return `${r() ?? ''}:${label()}`;
              };
            },
            () => clientHtml`<span>wait-1</span>`,
          )}</p><p id="acc-arr">${suspense<unknown>(
            () => {
              const r = gatedValue('acc-k2', deferredGate<number>());
              return [() => (r() ?? 0) + count(), ' items'];
            },
            () => clientHtml`<span>wait-2</span>`,
          )}</p></main>`,
      );
      unmounts.push(mounted.unmount);

      g1.resolve('srv');
      appendTailChunk((await readChunk(reader, decoder))!);
      g2.resolve(3);
      appendTailChunk((await readChunk(reader, decoder))!);
      await tick();

      const single = appHost.querySelector('#acc-single')!;
      const arr = appHost.querySelector('#acc-arr')!;
      expect(single.textContent).toBe('srv:from-ssr');
      expect(arr.textContent).toBe('10 items');
      expect(appHost.querySelector('main')?.textContent).toBe('srv:from-ssr10 items');

      label('live');
      count(12);
      await tick();
      expect(single.textContent).toBe('srv:live');
      expect(arr.textContent).toBe('15 items');

      const callsBeforeUnmount = accCalls;
      mounted.unmount();
      label('after-unmount');
      await tick();
      expect(accCalls).toBe(callsBeforeUnmount);
    } finally {
      g1.resolve('done');
      g2.resolve(0);
      await reader.cancel().catch(() => {});
    }
  });

  it('updates enclosing each() fragment row ownership when a streamed suspense boundary settles', async () => {
    const gateA = deferredGate<string>();
    const gateB = deferredGate<string>();
    const ssrRows = [
      { id: 'a', gate: gateA },
      { id: 'b', gate: gateB },
    ];
    const stream = renderToStream(
      () =>
        ssrHtml`<div id="list">${each(
          ssrRows,
          (row) =>
            ssrHtml`<span>${row().id}:</span>${suspense(
              () => ssrHtml`<b>${gatedValue(`row-${row().id}`, row().gate)()}</b>`,
              () => ssrHtml`<i>wait-${row().id}</i>`,
            )}`,
          (row) => row.id,
        )}</div>`,
      { boundaries: boundaryConcurrency(2) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      appHost.innerHTML = (await readChunk(reader, decoder))!;
      runInlineScripts(appHost);

      const rows = state([{ id: 'a' }, { id: 'b' }]);
      unmounts.push(
        hydrateStream(
          appHost,
          () =>
            clientHtml`<div id="list">${each(
              rows,
              (row) =>
                clientHtml`<span>${() => row().id}:</span>${suspense(
                  () => {
                    const r = gatedValue(`row-${row().id}`, deferredGate<string>());
                    return clientHtml`<b>${() => r() ?? ''}</b>`;
                  },
                  () => clientHtml`<i>wait-${() => row().id}</i>`,
                )}`,
              (row) => row.id,
            )}</div>`,
        ).unmount,
      );

      const list = appHost.querySelector('#list')!;
      expect(list.textContent).toBe('a:wait-ab:wait-b');

      gateA.resolve('ready-a');
      appendTailChunk((await readChunk(reader, decoder))!);
      gateB.resolve('ready-b');
      appendTailChunk((await readChunk(reader, decoder))!);
      await tick();

      expect(list.textContent).toBe('a:ready-ab:ready-b');

      // Reorder rows: settled `<b>` nodes must move with their fragment rows,
      // never restoring detached fallback `<i>` nodes or `<!--s:N-->` markers.
      rows([{ id: 'b' }, { id: 'a' }]);
      await tick();
      expect(list.textContent).toBe('b:ready-ba:ready-a');
      expect(list.innerHTML).not.toContain('wait-');
      expect(list.innerHTML).not.toContain('<!--s:');
    } finally {
      gateA.resolve('done');
      gateB.resolve('done');
      await reader.cancel().catch(() => {});
    }
  });
});
