// @vitest-environment jsdom
// SV2-009 slice 2 — nested suspense() independent streaming and streaming
// reveal() ordering groups (ADR 0062).

import { hydrate, resource, suspense } from '@purityjs/core';
import { html as clientHtml } from '@purityjs/core/jit';
import { reveal } from '@purityjs/core/loading';
import { __purity_swap } from '@purityjs/core/ssr-bridge';
import { island, mountIslands } from '@purityjs/platform/islands';
import { state } from '@purityjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { clearHydrationCache } from '../../core/src/ssr/hydration-cache.ts';
import { boundaryConcurrency } from '../src/concurrency.ts';
import {
  html as ssrHtml,
  renderToStream,
  renderToStreamResponse,
  type RenderToStreamOptions,
} from '../src/index.ts';
import { markSSRHtml } from '../src/runtime.ts';

const renderers = [
  {
    name: 'direct stream',
    render: async (view: () => unknown, options: RenderToStreamOptions = {}) =>
      renderToStream(view, options),
  },
  {
    name: 'prepared stream',
    render: async (view: () => unknown, options: RenderToStreamOptions = {}) =>
      (await renderToStreamResponse(view, options)).body,
  },
];

function delayed(key: string, ms: number) {
  return resource(
    () =>
      new Promise<string>((resolve) => {
        setTimeout(() => resolve(key), ms);
      }),
    { key },
  );
}

function delayedValue<T>(key: string, value: T, ms: number) {
  return resource(
    () =>
      new Promise<T>((resolve) => {
        setTimeout(() => resolve(value), ms);
      }),
    { key },
  );
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return text + decoder.decode();
}

function applyStreamHtml(host: HTMLElement, out: string): void {
  host.innerHTML = out;
  for (const tpl of Array.from(host.querySelectorAll('template[id^="purity-s-"]'))) {
    const id = Number(tpl.id.slice('purity-s-'.length));
    __purity_swap(id);
  }
}

describe.each(renderers)('SV2-009 slice 2 nested streaming & reveal — $name', ({ render }) => {
  let host: HTMLElement;
  let unmounts: (() => void)[];

  beforeEach(() => {
    clearHydrationCache();
    host = document.createElement('div');
    document.body.appendChild(host);
    unmounts = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const unmount of unmounts.splice(0)) unmount();
    host.remove();
    vi.restoreAllMocks();
  });

  it('flushes an outer boundary without waiting for its slow nested child, then swaps the child', async () => {
    vi.useFakeTimers();
    const stream = await render(
      () =>
        ssrHtml`<main>${suspense(
          () => {
            const outer = delayed('OUTER-READY', 10);
            return ssrHtml`<section class="outer"><h2 id="outer-title">${() => outer()}</h2>${suspense(
              () => {
                const inner = delayed('INNER-READY', 200);
                return ssrHtml`<p id="inner-text">${() => inner()}</p>`;
              },
              () => ssrHtml`<p class="inner-wait">loading inner</p>`,
            )}</section>`;
          },
          () => ssrHtml`<section class="outer-wait">loading outer</section>`,
        )}</main>`,
      { boundaries: boundaryConcurrency(2) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const shell = decoder.decode((await reader.read()).value);
    expect(shell).toContain('loading outer');
    expect(shell).not.toContain('OUTER-READY');

    const parentRead = reader.read();
    await vi.advanceTimersByTimeAsync(15);
    const parentChunk = decoder.decode((await parentRead).value);
    expect(parentChunk).toContain('OUTER-READY');
    expect(parentChunk).toContain('loading inner');
    expect(parentChunk).not.toContain('INNER-READY');

    const childRead = reader.read();
    await vi.advanceTimersByTimeAsync(200);
    const childChunk = decoder.decode((await childRead).value);
    expect(childChunk).toContain('INNER-READY');

    expect((await reader.read()).done).toBe(true);
    applyStreamHtml(host, shell + parentChunk + childChunk);
    expect(host.querySelector('#outer-title')?.textContent).toBe('OUTER-READY');
    expect(host.querySelector('#inner-text')?.textContent).toBe('INNER-READY');
    expect(host.querySelector('.outer-wait')).toBeNull();
    expect(host.querySelector('.inner-wait')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('streams nested siblings concurrently ahead of slow nested and outer siblings', async () => {
    vi.useFakeTimers();
    const stream = await render(
      () =>
        ssrHtml`<main>${suspense(
          () => {
            const slowTop = delayed('SLOW-TOP', 500);
            return ssrHtml`<aside>${() => slowTop()}</aside>`;
          },
          () => ssrHtml`<aside>WAIT-TOP</aside>`,
        )}${suspense(
          () => {
            const fastParent = delayed('FAST-PARENT', 10);
            return ssrHtml`<section>${() => fastParent()}${suspense(
              () => {
                const slowChild = delayed('SLOW-CHILD', 400);
                return ssrHtml`<div id="sc">${() => slowChild()}</div>`;
              },
              () => ssrHtml`<div>WAIT-SC</div>`,
            )}${suspense(
              () => {
                const fastChild = delayed('FAST-CHILD', 20);
                return ssrHtml`<div id="fc">${() => fastChild()}</div>`;
              },
              () => ssrHtml`<div>WAIT-FC</div>`,
            )}</section>`;
          },
          () => ssrHtml`<section>WAIT-PARENT</section>`,
        )}</main>`,
      { boundaries: boundaryConcurrency(3) },
    );

    const done = readAll(stream);
    await vi.advanceTimersByTimeAsync(600);
    const out = await done;

    const parentPos = out.indexOf('FAST-PARENT');
    const fastChildPos = out.indexOf('FAST-CHILD');
    const slowChildPos = out.indexOf('SLOW-CHILD');
    const slowTopPos = out.indexOf('SLOW-TOP');
    expect(parentPos).toBeGreaterThan(0);
    expect(fastChildPos).toBeGreaterThan(parentPos);
    expect(slowChildPos).toBeGreaterThan(fastChildPos);
    expect(slowTopPos).toBeGreaterThan(slowChildPos);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('hydrates 3-level nested boundaries after stream swap with 0 client refetches', async () => {
    vi.useFakeTimers();
    const donePromise = readAll(
      await render(
        () =>
          ssrHtml`<main>${suspense(
            () => {
              const r1 = delayedValue('l1', 'L1', 5);
              return ssrHtml`<div class="l1"><span>${() => r1()}</span>${suspense(
                () => {
                  const r2 = delayedValue('l2', 'L2', 5);
                  return ssrHtml`<div class="l2"><span>${() => r2()}</span>${suspense(
                    () => {
                      const r3 = delayedValue('l3', 'L3', 5);
                      return ssrHtml`<p id="deep">${() => r3()}</p>`;
                    },
                    () => ssrHtml`<p>W3</p>`,
                  )}</div>`;
                },
                () => ssrHtml`<div class="l2">W2</div>`,
              )}</div>`;
            },
            () => ssrHtml`<div class="l1">W1</div>`,
          )}</main>`,
        { boundaries: boundaryConcurrency(2) },
      ),
    );
    await vi.advanceTimersByTimeAsync(50);
    const out = await donePromise;
    applyStreamHtml(host, out);

    const deepP = host.querySelector('#deep')!;
    expect(deepP.textContent).toBe('L3');

    let clientFetches = 0;
    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<main>${suspense(
            () => {
              const r1 = resource(
                async () => {
                  clientFetches++;
                  return 'C1';
                },
                { key: 'l1' },
              );
              return clientHtml`<div class="l1"><span>${() => r1()}</span>${suspense(
                () => {
                  const r2 = resource(
                    async () => {
                      clientFetches++;
                      return 'C2';
                    },
                    { key: 'l2' },
                  );
                  return clientHtml`<div class="l2"><span>${() => r2()}</span>${suspense(
                    () => {
                      const r3 = resource(
                        async () => {
                          clientFetches++;
                          return 'C3';
                        },
                        { key: 'l3' },
                      );
                      return clientHtml`<p id="deep">${() => r3()}</p>`;
                    },
                    () => clientHtml`<p>W3</p>`,
                  )}</div>`;
                },
                () => clientHtml`<div class="l2">W2</div>`,
              )}</div>`;
            },
            () => clientHtml`<div class="l1">W1</div>`,
          )}</main>` as Node,
      ).unmount,
    );

    expect(clientFetches).toBe(0);
    expect(host.querySelector('#deep')).toBe(deepP);
    expect(host.querySelector('main')?.textContent).toBe('L1L2L3');
  });

  it('resolves raw-content nested suspense inside a deferred boundary while a sibling nested boundary streams', async () => {
    vi.useFakeTimers();
    const stream = await render(
      () =>
        ssrHtml`<main>${suspense(
          () =>
            ssrHtml`<div><textarea>${suspense(
              () => {
                const t = delayed('TEXTAREA-INLINE', 10);
                return ssrHtml`${() => t()}`;
              },
              () => ssrHtml`wait-ta`,
            )}</textarea>${suspense(
              () => {
                const s = delayed('NESTED-STREAM', 20);
                return ssrHtml`<p id="ns">${() => s()}</p>`;
              },
              () => ssrHtml`<p id="ns">wait-ns</p>`,
            )}</div>`,
          () => ssrHtml`<div>wait-outer</div>`,
        )}</main>`,
      { boundaries: boundaryConcurrency(2) },
    );

    const done = readAll(stream);
    await vi.advanceTimersByTimeAsync(100);
    const out = await done;
    applyStreamHtml(host, out);

    expect(host.querySelector('textarea')?.value).toBe('TEXTAREA-INLINE');
    expect(host.querySelector('#ns')?.textContent).toBe('NESTED-STREAM');
    // Outer chunk (1) already contains resolved textarea text; nested streamed chunk (3) swapped #ns.
    expect(out).not.toContain('<template id="purity-s-2">');
    expect(out).toContain('<template id="purity-s-3">');
  });

  it('handles inner throw/timeout locally and cancels descendants on outer timeout/throw', async () => {
    vi.useFakeTimers();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onInnerError = vi.fn();

    const innerOutcome = readAll(
      await render(
        () =>
          ssrHtml`<main>${suspense(
            () =>
              ssrHtml`<div class="p-ok">PARENT-OK${suspense(
                () => {
                  throw new Error('inner-boom');
                },
                () => ssrHtml`<span class="c-throw">INNER-ERR-FB</span>`,
              )}${suspense(
                () => {
                  const never = delayed('NEVER-CHILD', 5_000);
                  return ssrHtml`<span>${() => never()}</span>`;
                },
                () => ssrHtml`<span class="c-to">INNER-TO-FB</span>`,
                { timeout: 30, onError: onInnerError },
              )}</div>`,
            () => ssrHtml`<div>OUTER-FB</div>`,
          )}</main>`,
        { boundaries: boundaryConcurrency(3) },
      ),
    );
    await vi.advanceTimersByTimeAsync(100);
    const innerHtml = await innerOutcome;
    applyStreamHtml(host, innerHtml);
    expect(host.querySelector('.p-ok')).not.toBeNull();
    expect(host.querySelector('.c-throw')?.textContent).toBe('INNER-ERR-FB');
    expect(host.querySelector('.c-to')?.textContent).toBe('INNER-TO-FB');
    expect(onInnerError).toHaveBeenCalledWith(undefined, { boundaryId: 3, phase: 'timeout' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(0);

    // Outer throws: fallback renders inline without streaming stale child chunks.
    let childCalled = 0;
    const outerThrow = await readAll(
      await render(
        () =>
          ssrHtml`<main>${suspense(
            () => {
              if (Date.now() > 0) throw new Error('outer-boom');
              return suspense(
                () => {
                  childCalled++;
                  return ssrHtml`<p>NEVER</p>`;
                },
                () => ssrHtml`<p>W</p>`,
              );
            },
            () => ssrHtml`<p class="outer-fb">OUTER-SAFE-FB</p>`,
          )}</main>`,
        { boundaries: boundaryConcurrency(2) },
      ),
    );
    expect(outerThrow).toContain('OUTER-SAFE-FB');
    expect(outerThrow).not.toContain('purity-s-2');
    expect(childCalled).toBe(0);

    // Outer times out: child from aborted view pass never streams.
    let slowChildCalled = 0;
    const outerTimeoutPromise = readAll(
      await render(
        () =>
          ssrHtml`<main>${suspense(
            () => {
              const slow = delayed('NEVER-OUTER', 5_000);
              return ssrHtml`<p>${() => slow()}${suspense(
                () => {
                  slowChildCalled++;
                  return ssrHtml`<span>CHILD</span>`;
                },
                () => ssrHtml`<span>W</span>`,
              )}</p>`;
            },
            () => ssrHtml`<p class="outer-to">OUTER-TIMEOUT-FB</p>`,
            { timeout: 25 },
          )}</main>`,
        { boundaries: boundaryConcurrency(2) },
      ),
    );
    await vi.advanceTimersByTimeAsync(5_100);
    const outerTimeoutHtml = await outerTimeoutPromise;
    expect(outerTimeoutHtml).toContain('OUTER-TIMEOUT-FB');
    expect(outerTimeoutHtml).not.toContain('NEVER-OUTER');
    expect(slowChildCalled).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    errSpy.mockRestore();
  });

  it('orders streamed chunks per reveal({ order }) while outside siblings still stream immediately', async () => {
    vi.useFakeTimers();
    const runOrder = async (order: 'forwards' | 'backwards' | 'together') => {
      const stream = await render(
        () =>
          ssrHtml`<main>${reveal(
            () =>
              ssrHtml`<div>${suspense(
                () => {
                  const a = delayed('G1', 150);
                  return ssrHtml`<p>${() => a()}</p>`;
                },
                () => ssrHtml`<p>W1</p>`,
              )}${suspense(
                () => {
                  const b = delayed('G2', 50);
                  return ssrHtml`<p>${() => b()}</p>`;
                },
                () => ssrHtml`<p>W2</p>`,
              )}${suspense(
                () => {
                  const c = delayed('G3', 100);
                  return ssrHtml`<p>${() => c()}</p>`;
                },
                () => ssrHtml`<p>W3</p>`,
              )}</div>`,
            { order },
          )}${suspense(
            () => {
              const out = delayed('OUTSIDE-FAST', 10);
              return ssrHtml`<aside>${() => out()}</aside>`;
            },
            () => ssrHtml`<aside>W-OUT</aside>`,
          )}</main>`,
        { boundaries: boundaryConcurrency(4) },
      );
      const done = readAll(stream);
      await vi.advanceTimersByTimeAsync(300);
      return done;
    };

    const fwd = await runOrder('forwards');
    expect(fwd.indexOf('__purity_swap(4);')).toBeLessThan(fwd.indexOf('__purity_swap(1);'));
    expect(fwd.indexOf('__purity_swap(1);')).toBeLessThan(fwd.indexOf('__purity_swap(2);'));
    expect(fwd.indexOf('__purity_swap(2);')).toBeLessThan(fwd.indexOf('__purity_swap(3);'));

    const bwd = await runOrder('backwards');
    expect(bwd.indexOf('__purity_swap(4);')).toBeLessThan(bwd.indexOf('__purity_swap(3);'));
    expect(bwd.indexOf('__purity_swap(3);')).toBeLessThan(bwd.indexOf('__purity_swap(2);'));
    expect(bwd.indexOf('__purity_swap(2);')).toBeLessThan(bwd.indexOf('__purity_swap(1);'));

    const tog = await runOrder('together');
    const swapOut = tog.indexOf('__purity_swap(4);');
    const swap1 = tog.indexOf('__purity_swap(1);');
    const swap2 = tog.indexOf('__purity_swap(2);');
    const swap3 = tog.indexOf('__purity_swap(3);');
    expect(swapOut).toBeGreaterThan(0);
    expect(swapOut).toBeLessThan(swap1);
    expect(swap1).toBeLessThan(swap2);
    expect(swap2).toBeLessThan(swap3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('applies reveal({ tail: "hidden" | "collapsed" }) in shell HTML for forwards and backwards', async () => {
    const hiddenStream = await render(
      () =>
        ssrHtml`<main>${reveal(
          () =>
            ssrHtml`${suspense(
              () => ssrHtml`<p>V1</p>`,
              () => ssrHtml`<p>FB1</p>`,
            )}${suspense(
              () => ssrHtml`<p>V2</p>`,
              () => ssrHtml`<p>FB2</p>`,
            )}`,
          { order: 'forwards', tail: 'hidden' },
        )}</main>`,
    );
    const hiddenReader = hiddenStream.getReader();
    const decoder = new TextDecoder();
    const hiddenShell = decoder.decode((await hiddenReader.read()).value);
    expect(hiddenShell).not.toContain('FB1');
    expect(hiddenShell).not.toContain('FB2');
    expect(hiddenShell).toContain('<!--s:1--><!--/s:1-->');
    expect(hiddenShell).toContain('<!--s:2--><!--/s:2-->');
    await hiddenReader.cancel();
    hiddenReader.releaseLock();

    const collapsedFwd = await render(
      () =>
        ssrHtml`<main>${reveal(
          () =>
            ssrHtml`${suspense(
              () => ssrHtml`<p>V1</p>`,
              () => ssrHtml`<p>CF1</p>`,
            )}${suspense(
              () => ssrHtml`<p>V2</p>`,
              () => ssrHtml`<p>CF2</p>`,
            )}`,
          { order: 'forwards', tail: 'collapsed' },
        )}</main>`,
    );
    const cfReader = collapsedFwd.getReader();
    const cfShell = decoder.decode((await cfReader.read()).value);
    expect(cfShell).toContain('<p>CF1</p>');
    expect(cfShell).not.toContain('CF2');
    expect(cfShell).toContain('<!--s:2--><!--/s:2-->');
    await cfReader.cancel();
    cfReader.releaseLock();

    const collapsedBwd = await render(
      () =>
        ssrHtml`<main>${reveal(
          () =>
            ssrHtml`${suspense(
              () => ssrHtml`<p>V1</p>`,
              () => ssrHtml`<p>CB1</p>`,
            )}${suspense(
              () => ssrHtml`<p>V2</p>`,
              () => ssrHtml`<p>CB2</p>`,
            )}`,
          { order: 'backwards', tail: 'collapsed' },
        )}</main>`,
    );
    const cbReader = collapsedBwd.getReader();
    const cbShell = decoder.decode((await cbReader.read()).value);
    expect(cbShell).not.toContain('CB1');
    expect(cbShell).toContain('<!--s:1--><!--/s:1-->');
    expect(cbShell).toContain('<p>CB2</p>');
    await cbReader.cancel();
    cbReader.releaseLock();
  });

  it('supports reveal() nested inside a deferred suspense() boundary without deadlocking under low concurrency or null/rejected chunks', async () => {
    vi.useFakeTimers();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Nested reveal({ order: 'backwards', tail: 'collapsed' }) with concurrency(2) < 3 members.
    const nestedDone = readAll(
      await render(
        () =>
          ssrHtml`<main>${suspense(
            () =>
              ssrHtml`<section>${reveal(
                () =>
                  ssrHtml`${suspense(
                    () => {
                      const c1 = delayed('NC1', 10);
                      return ssrHtml`<p>${() => c1()}</p>`;
                    },
                    () => ssrHtml`<p>NF1</p>`,
                  )}${suspense(
                    () => {
                      const c2 = delayed('NC2', 80);
                      return ssrHtml`<p>${() => c2()}</p>`;
                    },
                    () => ssrHtml`<p>NF2</p>`,
                  )}${suspense(
                    () => {
                      const c3 = delayed('NC3', 30);
                      return ssrHtml`<p>${() => c3()}</p>`;
                    },
                    () => ssrHtml`<p>NF3</p>`,
                  )}`,
                { order: 'backwards', tail: 'collapsed' },
              )}</section>`,
            () => ssrHtml`<section>OUTER-WAIT</section>`,
          )}</main>`,
        { boundaries: boundaryConcurrency(2) },
      ),
    );
    await vi.advanceTimersByTimeAsync(200);
    const nestedHtml = await nestedDone;
    // Parent chunk (1) collapsed NF1 & NF2, keeping only leader NF3.
    const parentEnd = nestedHtml.indexOf('__purity_swap(1,[2,3,4]);');
    expect(parentEnd).toBeGreaterThan(-1);
    const parentSection = nestedHtml.slice(0, parentEnd);
    expect(parentSection).toContain('NF3');
    expect(parentSection).not.toContain('NF1');
    expect(parentSection).not.toContain('NF2');
    // Child swaps emit backwards: 4 (NC3), then promote NF2 for pending 3, then 3 (NC2), 2 (NC1).
    const s4 = nestedHtml.indexOf('__purity_swap(4);');
    const p3 = nestedHtml.indexOf('<template id="purity-s-3"><p>NF2</p></template>');
    const s3 = nestedHtml.indexOf('__purity_swap(3);', p3 + 1);
    const s2 = nestedHtml.indexOf('__purity_swap(2);');
    expect(s4).toBeGreaterThan(parentEnd);
    expect(p3).toBeGreaterThan(s4);
    expect(s3).toBeGreaterThan(p3);
    expect(s2).toBeGreaterThan(s3);

    // Breakout/skipped member (`null` or rejected `</template>`) must not deadlock peers.
    const noDeadlockPromise = readAll(
      await render(
        () =>
          ssrHtml`<main>${reveal(
            () =>
              ssrHtml`${suspense(
                () => markSSRHtml('</template><img src=x>'),
                () => ssrHtml`<p>SAFE-FB</p>`,
              )}${suspense(
                () => {
                  const ok = delayed('PEER-OK', 15);
                  return ssrHtml`<p id="peer">${() => ok()}</p>`;
                },
                () => ssrHtml`<p>PEER-W</p>`,
              )}`,
            { order: 'together' },
          )}</main>`,
        { boundaries: boundaryConcurrency(2) },
      ),
    );
    await vi.advanceTimersByTimeAsync(50);
    const noDeadlock = await noDeadlockPromise;
    expect(noDeadlock).toContain('SAFE-FB');
    expect(noDeadlock).toContain('PEER-OK');
    expect(noDeadlock).not.toContain('<template id="purity-s-1">');
    expect(vi.getTimerCount()).toBe(0);
    errSpy.mockRestore();
  });

  it('cleans up held reveal chunks and nested timers on consumer cancel() and external abort()', async () => {
    vi.useFakeTimers();
    const cancelStream = await render(
      () =>
        ssrHtml`<main>${reveal(
          () =>
            ssrHtml`${suspense(
              () => {
                const slow = delayed('R-SLOW', 500);
                return ssrHtml`<p>${() => slow()}</p>`;
              },
              () => ssrHtml`<p>W1</p>`,
            )}${suspense(
              () => {
                const fast = delayed('R-FAST', 5);
                return ssrHtml`<p>${() => fast()}${suspense(
                  () => {
                    const nested = delayed('R-NESTED', 50);
                    return ssrHtml`<span>${() => nested()}</span>`;
                  },
                  () => ssrHtml`<span>WN</span>`,
                )}</p>`;
              },
              () => ssrHtml`<p>W2</p>`,
            )}`,
          { order: 'together' },
        )}</main>`,
      { boundaries: boundaryConcurrency(2) },
    );
    const reader = cancelStream.getReader();
    await reader.read(); // shell
    const pending = reader.read();
    await vi.advanceTimersByTimeAsync(15); // R-FAST settled and held by 'together'; R-SLOW in flight
    await reader.cancel(new Error('gone'));
    expect((await pending).done).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(0);

    const ac = new AbortController();
    const abortStream = await render(
      () =>
        ssrHtml`<main>${suspense(
          () => {
            const slowChild = delayed('AB-SLOW', 500);
            return ssrHtml`<div>${() => slowChild()}</div>`;
          },
          () => ssrHtml`<div>W</div>`,
        )}</main>`,
      { boundaries: boundaryConcurrency(2), signal: ac.signal },
    );
    const abortDone = readAll(abortStream);
    await vi.advanceTimersByTimeAsync(10);
    ac.abort(new Error('client gone'));
    const abortedOut = await abortDone;
    expect(abortedOut).not.toContain('AB-SLOW');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps nested suspense() inline by default (no boundaries scheduler) while honoring top-level reveal()', async () => {
    vi.useFakeTimers();
    const stream = await render(
      () =>
        ssrHtml`<main>${reveal(
          () =>
            ssrHtml`${suspense(
              () => {
                const a = delayed('DEF-1', 50);
                return ssrHtml`<p>${() => a()}${suspense(
                  () => ssrHtml`<span>INLINE-NESTED</span>`,
                  () => ssrHtml`<span>W-IN</span>`,
                )}</p>`;
              },
              () => ssrHtml`<p>W-DEF-1</p>`,
            )}${suspense(
              () => {
                const b = delayed('DEF-2', 10);
                return ssrHtml`<p>${() => b()}</p>`;
              },
              () => ssrHtml`<p>W-DEF-2</p>`,
            )}`,
          { order: 'together' },
        )}</main>`,
    );
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const shell = decoder.decode((await reader.read()).value);
    expect(shell).toContain('W-DEF-1');

    const restPromise = (async () => {
      let rest = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        rest += decoder.decode(value, { stream: true });
      }
      reader.releaseLock();
      return rest + decoder.decode();
    })();
    await vi.advanceTimersByTimeAsync(100);
    const rest = await restPromise;
    expect(rest).toContain('INLINE-NESTED');
    expect(rest).not.toContain('<template id="purity-s-2"><span>INLINE-NESTED');
    expect(rest.indexOf('__purity_swap(1);')).toBeLessThan(rest.indexOf('__purity_swap(2);'));
  });

  it('isolates fallback-nested suspense() from enclosing reveal({ order: "together" }) groups', async () => {
    vi.useFakeTimers();
    const stream = await render(
      () =>
        ssrHtml`<main>${reveal(
          () =>
            ssrHtml`${suspense(
              () => ssrHtml`<p id="sib1">READY-1</p>`,
              () =>
                ssrHtml`<div>${suspense(
                  () => {
                    const slowFb = delayed('SLOW-FB-CHILD', 300);
                    return ssrHtml`<span>${() => slowFb()}</span>`;
                  },
                  () => ssrHtml`<span>FB-WAIT</span>`,
                )}</div>`,
            )}${suspense(
              () => ssrHtml`<p id="sib2">READY-2</p>`,
              () => ssrHtml`<p>W-SIB2</p>`,
            )}`,
          { order: 'together' },
        )}</main>`,
      { boundaries: boundaryConcurrency(4) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const shell = decoder.decode((await reader.read()).value);
    expect(shell).toContain('FB-WAIT');
    // Both synchronous siblings flush without waiting 300ms for the fallback child.
    const nextRead = reader.read();
    await vi.advanceTimersByTimeAsync(0);
    const firstChunk = decoder.decode((await nextRead).value);
    expect(firstChunk).toContain('READY-1');
    await reader.cancel();
    reader.releaseLock();
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds in-flight + held reveal chunks to boundaryConcurrency(n) without deadlocking large together groups', async () => {
    vi.useFakeTimers();
    const fwdStarted = new Set<number>();
    const fwdStream = await render(
      () =>
        ssrHtml`<main>${reveal(
          () =>
            ssrHtml`${Array.from({ length: 12 }, (_, idx) =>
              suspense(
                () => {
                  fwdStarted.add(idx);
                  if (idx === 0) {
                    const slow = delayed('FWD-0', 500);
                    return ssrHtml`<p>${() => slow()}</p>`;
                  }
                  return ssrHtml`<p>FWD-${idx}</p>`;
                },
                () => ssrHtml`<p>WF-${idx}</p>`,
              ),
            )}`,
          { order: 'forwards' },
        )}</main>`,
      { boundaries: boundaryConcurrency(2) },
    );
    const fwdReader = fwdStream.getReader();
    await fwdReader.read(); // shell
    const pendingChunk = fwdReader.read();
    await vi.advanceTimersByTimeAsync(10);
    // At most limit (2) started while member 0 is still pending (1 inFlight + 1 held).
    expect(fwdStarted.size).toBe(2);
    await vi.advanceTimersByTimeAsync(600);
    await pendingChunk;
    while (!(await fwdReader.read()).done) {
      /* drain */
    }
    fwdReader.releaseLock();
    expect(fwdStarted.size).toBe(12);

    // Backwards starts the leader (last member) first and obeys limit = 2.
    const bwdStarted = new Set<number>();
    const bwdStream = await render(
      () =>
        ssrHtml`<main>${reveal(
          () =>
            ssrHtml`${Array.from({ length: 8 }, (_, idx) =>
              suspense(
                () => {
                  bwdStarted.add(idx);
                  if (idx === 7) {
                    const slow = delayed('BWD-LAST', 400);
                    return ssrHtml`<p>${() => slow()}</p>`;
                  }
                  return ssrHtml`<p>BWD-${idx}</p>`;
                },
                () => ssrHtml`<p>WB-${idx}</p>`,
              ),
            )}`,
          { order: 'backwards' },
        )}</main>`,
      { boundaries: boundaryConcurrency(2) },
    );
    const bwdReader = bwdStream.getReader();
    await bwdReader.read(); // shell
    const bwdNext = bwdReader.read();
    await vi.advanceTimersByTimeAsync(10);
    expect(bwdStarted.size).toBe(2);
    await vi.advanceTimersByTimeAsync(500);
    await bwdNext;
    while (!(await bwdReader.read()).done) {
      /* drain */
    }
    bwdReader.releaseLock();
    expect(bwdStarted.size).toBe(8);

    // Together group larger than concurrency(2) completes without deadlocking.
    const togDone = readAll(
      await render(
        () =>
          ssrHtml`<main>${reveal(
            () =>
              ssrHtml`${Array.from({ length: 4 }, (_, idx) =>
                suspense(
                  () => {
                    const v = delayed(`TOG-${idx}`, (4 - idx) * 10);
                    return ssrHtml`<p>${() => v()}</p>`;
                  },
                  () => ssrHtml`<p>WT-${idx}</p>`,
                ),
              )}`,
            { order: 'together' },
          )}</main>`,
        { boundaries: boundaryConcurrency(2) },
      ),
    );
    await vi.advanceTimersByTimeAsync(100);
    const togOut = await togDone;
    for (let i = 0; i < 4; i++) expect(togOut).toContain(`TOG-${i}`);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('promotes collapsed fallbacks when the reveal cursor advances to a still-pending member', async () => {
    vi.useFakeTimers();
    const fwdStream = await render(
      () =>
        ssrHtml`<main>${reveal(
          () =>
            ssrHtml`${suspense(
              () => {
                const a = delayed('PROMO-A', 10);
                return ssrHtml`<p id="pa">${() => a()}</p>`;
              },
              () => ssrHtml`<p class="fb-a">FB-A</p>`,
            )}${suspense(
              () => {
                const b = delayed('PROMO-B', 200);
                return ssrHtml`<p id="pb">${() => b()}</p>`;
              },
              () => ssrHtml`<p class="fb-b">FB-B</p>`,
            )}`,
          { order: 'forwards', tail: 'collapsed' },
        )}</main>`,
      { boundaries: boundaryConcurrency(2) },
    );

    const reader = fwdStream.getReader();
    const decoder = new TextDecoder();
    const shell = decoder.decode((await reader.read()).value);
    expect(shell).toContain('FB-A');
    expect(shell).not.toContain('FB-B');

    const chunk1Promise = reader.read();
    await vi.advanceTimersByTimeAsync(15);
    const afterLeader = decoder.decode((await chunk1Promise).value);
    // Boundary 1 revealed; if promote came in this chunk or next read, consume until FB-B appears.
    let midHtml = shell + afterLeader;
    if (!midHtml.includes('FB-B')) {
      midHtml += decoder.decode((await reader.read()).value);
    }
    applyStreamHtml(host, midHtml);
    expect(host.querySelector('#pa')?.textContent).toBe('PROMO-A');
    expect(host.querySelector('.fb-b')?.textContent).toBe('FB-B');

    const finalRead = reader.read();
    await vi.advanceTimersByTimeAsync(250);
    const finalChunk = decoder.decode((await finalRead).value);
    expect(finalChunk).toContain('PROMO-B');
    applyStreamHtml(host, midHtml + finalChunk);
    expect(host.querySelector('#pb')?.textContent).toBe('PROMO-B');
    expect(host.querySelector('.fb-b')).toBeNull();
    expect((await reader.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('assigns manifest-compatible document-order island IDs even when earlier boundaries settle after later islands', async () => {
    vi.useFakeTimers();
    const labelA = state('INIT-A');
    const labelB = state('INIT-B');
    const IslandA = island(() => clientHtml`<button id="ia">${() => labelA()}</button>`);
    const IslandB = island(() => clientHtml`<button id="ib">${() => labelB()}</button>`);
    const SSRIslandA = island(
      () => ssrHtml`<button id="ia"><!--[-->${() => labelA()}<!--]--></button>`,
    );
    const SSRIslandB = island(
      () => ssrHtml`<button id="ib"><!--[-->${() => labelB()}<!--]--></button>`,
    );

    const stream = await render(
      () =>
        ssrHtml`<main>${suspense(
          () => {
            const outer = delayed('OUTER', 5);
            return ssrHtml`<section>${() => outer()}${suspense(
              () => {
                const slowA = delayed('NEST-A', 60);
                return ssrHtml`<div>${() => slowA()}${SSRIslandA()}</div>`;
              },
              () => ssrHtml`<div>WAIT-A</div>`,
            )}${suspense(
              () => ssrHtml`<div>${SSRIslandB()}</div>`,
              () => ssrHtml`<div>WAIT-B</div>`,
            )}${suspense(
              () => ssrHtml`<aside id="non-island">NON-ISLAND-FAST</aside>`,
              () => ssrHtml`<aside>WAIT-C</aside>`,
            )}</section>`;
          },
          () => ssrHtml`<section>WAIT-OUTER</section>`,
        )}</main>`,
      { boundaries: boundaryConcurrency(4) },
    );
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let out = decoder.decode((await reader.read()).value); // shell
    await vi.advanceTimersByTimeAsync(10);
    out += decoder.decode((await reader.read()).value); // outer
    // Later sibling B (island) and non-island sibling C both stream immediately ahead of slow island A.
    let early = '';
    while (!early.includes('id="ib"') || !early.includes('NON-ISLAND-FAST')) {
      const next = await reader.read();
      if (next.done) break;
      early += decoder.decode(next.value, { stream: true });
    }
    expect(early).toContain('id="ib"');
    expect(early).toContain('NON-ISLAND-FAST');
    expect(early).not.toContain('id="ia"');
    out += early;

    const restPromise = (async () => {
      let rest = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        rest += decoder.decode(value, { stream: true });
      }
      reader.releaseLock();
      return rest + decoder.decode();
    })();
    await vi.advanceTimersByTimeAsync(100);
    out += await restPromise;
    expect(out.indexOf('id="ib"')).toBeLessThan(out.indexOf('id="ia"'));

    applyStreamHtml(host, out);
    const elA = host.querySelector('#ia')?.closest('purity-island');
    const elB = host.querySelector('#ib')?.closest('purity-island');
    expect(elA?.getAttribute('data-pi-id')).toBe('1');
    expect(elB?.getAttribute('data-pi-id')).toBe('2');

    mountIslands([IslandA, IslandB]);
    await Promise.resolve();
    labelA('UPDATED-A');
    labelB('UPDATED-B');
    await Promise.resolve();
    expect(host.querySelector('#ia')?.textContent).toBe('UPDATED-A');
    expect(host.querySelector('#ib')?.textContent).toBe('UPDATED-B');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('defers fallback-child swaps inside a collapsed fallback until the fallback is promoted', async () => {
    vi.useFakeTimers();
    const stream = await render(
      () =>
        ssrHtml`<main>${reveal(
          () =>
            ssrHtml`${suspense(
              () => {
                const a = delayed('M1-READY', 50);
                return ssrHtml`<p id="m1">${() => a()}</p>`;
              },
              () => ssrHtml`<p class="m1-fb">M1-WAIT</p>`,
            )}${suspense(
              () => {
                const b = delayed('M2-READY', 150);
                return ssrHtml`<p id="m2">${() => b()}</p>`;
              },
              () =>
                ssrHtml`<div class="m2-fb">${suspense(
                  () => ssrHtml`<span id="fb2-child">FB2-CHILD-READY</span>`,
                  () => ssrHtml`<span id="fb2-child">FB2-CHILD-WAIT</span>`,
                )}</div>`,
            )}`,
          { order: 'forwards', tail: 'collapsed' },
        )}</main>`,
      { boundaries: boundaryConcurrency(3) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const shell = decoder.decode((await reader.read()).value);
    expect(shell).toContain('M1-WAIT');
    expect(shell).not.toContain('FB2-CHILD-WAIT');

    // Before M1 settles at 50ms, the child inside M2's collapsed fallback must NOT emit prematurely.
    const nextRead = reader.read();
    await vi.advanceTimersByTimeAsync(20);
    let settled = false;
    void nextRead.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(35); // t = 55ms: M1 resolves and M2's collapsed fallback promotes
    let mid = decoder.decode((await nextRead).value);
    while (!mid.includes('FB2-CHILD-READY')) {
      mid += decoder.decode((await reader.read()).value);
    }
    expect(mid.indexOf('FB2-CHILD-WAIT')).toBeLessThan(mid.indexOf('FB2-CHILD-READY'));
    applyStreamHtml(host, shell + mid);
    expect(host.querySelector('#m1')?.textContent).toBe('M1-READY');
    expect(host.querySelector('#fb2-child')?.textContent).toBe('FB2-CHILD-READY');

    const finalRead = reader.read();
    await vi.advanceTimersByTimeAsync(120); // t = 175ms: M2 resolves and replaces fallback + child
    const tail = decoder.decode((await finalRead).value);
    applyStreamHtml(host, shell + mid + tail);
    expect(host.querySelector('#m2')?.textContent).toBe('M2-READY');
    expect(host.querySelector('#fb2-child')).toBeNull();
    expect((await reader.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('streams island-bearing parent immediately when fallback contains slow nested suspense', async () => {
    vi.useFakeTimers();
    const label = state('ISLAND-READY');
    const Island = island(
      () => clientHtml`<button id="fb-parent-island">${() => label()}</button>`,
    );
    const SSRIsland = island(
      () => ssrHtml`<button id="fb-parent-island"><!--[-->${() => label()}<!--]--></button>`,
    );

    const stream = await render(
      () =>
        ssrHtml`<main>${suspense(
          () => {
            const fast = delayed('PARENT-VIEW', 25);
            return ssrHtml`<section id="parent-ready">${() => fast()}:${SSRIsland()}</section>`;
          },
          () =>
            ssrHtml`<div id="parent-fb">${suspense(
              () => {
                const slowFb = delayed('FB-CHILD-READY', 150);
                return ssrHtml`<span id="fb-child">${() => slowFb()}</span>`;
              },
              () => ssrHtml`<span id="fb-child-loading">...</span>`,
            )}</div>`,
        )}</main>`,
      { boundaries: boundaryConcurrency(2) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const shell = decoder.decode((await reader.read()).value);
    expect(shell).toContain('id="fb-child-loading"');

    // Parent settles at t=25ms while fallback child is still pending until t=150ms.
    // Because fallback children are excluded from primary docOrder, parent island
    // must stream right away with data-pi-id="1" instead of stalling in heldIslands.
    const parentRead = reader.read();
    await vi.advanceTimersByTimeAsync(30);
    const parentChunk = decoder.decode((await parentRead).value);
    expect(parentChunk).toContain('id="parent-ready"');
    expect(parentChunk).toContain('data-pi-id="1"');

    applyStreamHtml(host, shell + parentChunk);
    expect(host.querySelector('#parent-ready')?.textContent).toContain('PARENT-VIEW');
    mountIslands([Island]);
    await Promise.resolve();
    label('ISLAND-UPDATED');
    await Promise.resolve();
    expect(host.querySelector('#fb-parent-island')?.textContent).toBe('ISLAND-UPDATED');

    await vi.advanceTimersByTimeAsync(130);
    while (!(await reader.read()).done) {
      // drain any trailing completion
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves inner reveal() group when collapsed fallback is promoted', async () => {
    vi.useFakeTimers();
    const stream = await render(
      () =>
        ssrHtml`<main>${reveal(
          () =>
            ssrHtml`<section>
              ${suspense(
                () => {
                  const m1 = delayed('M1-READY', 50);
                  return ssrHtml`<div id="m1">${() => m1()}</div>`;
                },
                () => ssrHtml`<div id="m1-fb">M1-FB</div>`,
              )}
              ${suspense(
                () => {
                  const m2 = delayed('M2-READY', 250);
                  return ssrHtml`<div id="m2">${() => m2()}</div>`;
                },
                () =>
                  reveal(
                    () =>
                      ssrHtml`<div id="m2-fb">
                        ${suspense(
                          () => {
                            const c1 = delayed('C1-READY', 80);
                            return ssrHtml`<span id="c1">${() => c1()}</span>`;
                          },
                          () => ssrHtml`<span id="c1-fb">C1-FB</span>`,
                        )}
                        ${suspense(
                          () => {
                            const c2 = delayed('C2-READY', 140);
                            return ssrHtml`<span id="c2">${() => c2()}</span>`;
                          },
                          () => ssrHtml`<span id="c2-fb">C2-FB</span>`,
                        )}
                      </div>`,
                    { order: 'together' },
                  ),
              )}
            </section>`,
          { order: 'forwards', tail: 'collapsed' },
        )}</main>`,
      { boundaries: boundaryConcurrency(4) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const shell = decoder.decode((await reader.read()).value);
    expect(shell).toContain('id="m1-fb"');
    expect(shell).not.toContain('id="c1-fb"');
    expect(shell).not.toContain('id="c2-fb"');

    // t=55ms: M1 resolves and M2 fallback + inner reveal(together) children are promoted.
    const step1 = reader.read();
    await vi.advanceTimersByTimeAsync(55);
    let mid1 = decoder.decode((await step1).value);
    while (!mid1.includes('id="c2-fb"')) {
      const next = await reader.read();
      if (next.done) break;
      mid1 += decoder.decode(next.value, { stream: true });
    }
    applyStreamHtml(host, shell + mid1);
    expect(host.querySelector('#m1')?.textContent).toBe('M1-READY');
    expect(host.querySelector('#c1-fb')?.textContent).toBe('C1-FB');
    expect(host.querySelector('#c2-fb')?.textContent).toBe('C2-FB');

    // Inner C1 settles 80ms after promotion (~t=135ms), C2 at 140ms after promotion (~t=195ms).
    let innerSettledTooEarly = false;
    const step2 = reader.read().then((res) => {
      innerSettledTooEarly = true;
      return res;
    });
    await vi.advanceTimersByTimeAsync(90); // t=145ms: C1 settled (~135ms), C2 & M2 still pending
    expect(innerSettledTooEarly).toBe(false);

    await vi.advanceTimersByTimeAsync(60); // t=205ms: C2 settles (~195ms) ahead of M2 (250ms)
    let mid2 = decoder.decode((await step2).value);
    if (!mid2.includes('id="c2"')) {
      mid2 += decoder.decode((await reader.read()).value);
    }
    applyStreamHtml(host, shell + mid1 + mid2);
    expect(host.querySelector('#c1')?.textContent).toBe('C1-READY');
    expect(host.querySelector('#c2')?.textContent).toBe('C2-READY');

    // t=265ms: M2 resolves and replaces the promoted fallback + inner reveal views.
    const step3 = reader.read();
    await vi.advanceTimersByTimeAsync(60);
    const tail = decoder.decode((await step3).value);
    applyStreamHtml(host, shell + mid1 + mid2 + tail);
    expect(host.querySelector('#m2')?.textContent).toBe('M2-READY');
    expect(host.querySelector('#c1')).toBeNull();
    expect((await reader.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('renumbers islands in fallback-child chunks without colliding with shell islands', async () => {
    vi.useFakeTimers();
    const labelA = state('SHELL-A');
    const labelP = state('PARENT-P');
    const IslandA = island(() => clientHtml`<button id="sa">${() => labelA()}</button>`);
    const IslandP = island(() => clientHtml`<button id="sp">${() => labelP()}</button>`);
    const SSRIslandA = island(
      () => ssrHtml`<button id="sa"><!--[-->${() => labelA()}<!--]--></button>`,
    );
    const SSRIslandB = island(() => ssrHtml`<button id="sb">FB-B</button>`);
    const SSRIslandP = island(
      () => ssrHtml`<button id="sp"><!--[-->${() => labelP()}<!--]--></button>`,
    );

    const stream = await render(
      () =>
        ssrHtml`<main>${SSRIslandA()}${suspense(
          () => {
            const p = delayed('P-READY', 100);
            return ssrHtml`<section id="p-view">${() => p()}${SSRIslandP()}</section>`;
          },
          () =>
            ssrHtml`<div id="p-fb">${suspense(
              () => {
                const fb = delayed('FB-B-READY', 15);
                return ssrHtml`<span id="fb-b">${() => fb()}${SSRIslandB()}</span>`;
              },
              () => ssrHtml`<span id="fb-wait">FB-WAIT</span>`,
            )}</div>`,
        )}</main>`,
      { boundaries: boundaryConcurrency(2) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const shell = decoder.decode((await reader.read()).value);
    expect(shell).toContain('id="sa"');
    expect(shell).toContain('data-pi-id="1"');

    // t=20ms: fallback child resolves with an island; chunk must already offset past shell (data-pi-id="2").
    const fbRead = reader.read();
    await vi.advanceTimersByTimeAsync(20);
    const fbChunk = decoder.decode((await fbRead).value);
    expect(fbChunk).toContain('id="fb-b"');
    expect(fbChunk).toContain('data-pi-id="2"');

    applyStreamHtml(host, shell + fbChunk);
    expect(host.querySelector('#sa')?.closest('purity-island')?.getAttribute('data-pi-id')).toBe(
      '1',
    );
    expect(host.querySelector('#sb')?.closest('purity-island')?.getAttribute('data-pi-id')).toBe(
      '2',
    );

    // t=110ms: parent resolves with SSRIslandP replacing fallback child; document order remains A=1, P=2.
    const parentRead = reader.read();
    await vi.advanceTimersByTimeAsync(90);
    const parentChunk = decoder.decode((await parentRead).value);
    applyStreamHtml(host, shell + fbChunk + parentChunk);
    expect(host.querySelector('#sb')).toBeNull();
    expect(host.querySelector('#sa')?.closest('purity-island')?.getAttribute('data-pi-id')).toBe(
      '1',
    );
    expect(host.querySelector('#sp')?.closest('purity-island')?.getAttribute('data-pi-id')).toBe(
      '2',
    );

    mountIslands([IslandA, IslandP]);
    await Promise.resolve();
    labelA('SHELL-A-2');
    labelP('PARENT-P-2');
    await Promise.resolve();
    expect(host.querySelector('#sa')?.textContent).toBe('SHELL-A-2');
    expect(host.querySelector('#sp')?.textContent).toBe('PARENT-P-2');

    expect((await reader.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves backwards reveal order for island-bearing members while hydrating in document order', async () => {
    vi.useFakeTimers();
    const labelA = state('REV-A');
    const labelB = state('REV-B');
    const IslandA = island(() => clientHtml`<button id="ra">${() => labelA()}</button>`);
    const IslandB = island(() => clientHtml`<button id="rb">${() => labelB()}</button>`);
    const SSRIslandA = island(
      () => ssrHtml`<button id="ra"><!--[-->${() => labelA()}<!--]--></button>`,
    );
    const SSRIslandB = island(
      () => ssrHtml`<button id="rb"><!--[-->${() => labelB()}<!--]--></button>`,
    );

    const stream = await render(
      () =>
        ssrHtml`<main>${reveal(
          () =>
            ssrHtml`<section>
              ${suspense(
                () => {
                  const slow = delayed('RA', 60);
                  return ssrHtml`<div>${() => slow()}${SSRIslandA()}</div>`;
                },
                () => ssrHtml`<div>WAIT-RA</div>`,
              )}
              ${suspense(
                () => ssrHtml`<div>${SSRIslandB()}</div>`,
                () => ssrHtml`<div>WAIT-RB</div>`,
              )}
            </section>`,
          { order: 'backwards' },
        )}</main>`,
      { boundaries: boundaryConcurrency(2) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let out = decoder.decode((await reader.read()).value); // shell

    // Backwards leader B settles at t=0ms ahead of slow A (60ms) and must flush immediately.
    const earlyRead = reader.read();
    await vi.advanceTimersByTimeAsync(10);
    const early = decoder.decode((await earlyRead).value);
    expect(early).toContain('id="rb"');
    expect(early).not.toContain('id="ra"');
    out += early;

    const restPromise = (async () => {
      let rest = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        rest += decoder.decode(value, { stream: true });
      }
      reader.releaseLock();
      return rest + decoder.decode();
    })();
    await vi.advanceTimersByTimeAsync(60);
    out += await restPromise;
    expect(out.indexOf('id="rb"')).toBeLessThan(out.indexOf('id="ra"'));

    applyStreamHtml(host, out);
    expect(host.querySelector('#ra')?.closest('purity-island')?.getAttribute('data-pi-id')).toBe(
      '1',
    );
    expect(host.querySelector('#rb')?.closest('purity-island')?.getAttribute('data-pi-id')).toBe(
      '2',
    );

    mountIslands([IslandA, IslandB]);
    await Promise.resolve();
    labelA('REV-A-2');
    labelB('REV-B-2');
    await Promise.resolve();
    expect(host.querySelector('#ra')?.textContent).toBe('REV-A-2');
    expect(host.querySelector('#rb')?.textContent).toBe('REV-B-2');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('offsets real streamed islands without rewriting literal island tags inside textarea', async () => {
    vi.useFakeTimers();
    const labelA = state('SHELL-1');
    const labelB = state('BOUNDARY-2');
    const IslandA = island(() => clientHtml`<button id="sa-raw">${() => labelA()}</button>`);
    const IslandB = island(() => clientHtml`<button id="sb-raw">${() => labelB()}</button>`);
    const SSRIslandA = island(
      () => ssrHtml`<button id="sa-raw"><!--[-->${() => labelA()}<!--]--></button>`,
    );
    const SSRIslandB = island(
      () => ssrHtml`<button id="sb-raw"><!--[-->${() => labelB()}<!--]--></button>`,
    );

    const stream = await render(
      () =>
        ssrHtml`<main>${SSRIslandA()}${suspense(
          () => {
            const slow = delayed('RAW-DONE', 20);
            return ssrHtml`<section>${() =>
              slow()}${SSRIslandB()}<textarea id="raw-pi"><purity-island data-pi-id="1" data-pi-trigger="load"></textarea></section>`;
          },
          () => ssrHtml`<section>WAIT-RAW</section>`,
        )}</main>`,
      { boundaries: boundaryConcurrency(2) },
    );

    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let out = decoder.decode((await reader.read()).value); // shell
    const restPromise = (async () => {
      let rest = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        rest += decoder.decode(value, { stream: true });
      }
      reader.releaseLock();
      return rest + decoder.decode();
    })();
    await vi.advanceTimersByTimeAsync(25);
    out += await restPromise;

    applyStreamHtml(host, out);
    expect(
      host.querySelector('#sa-raw')?.closest('purity-island')?.getAttribute('data-pi-id'),
    ).toBe('1');
    expect(
      host.querySelector('#sb-raw')?.closest('purity-island')?.getAttribute('data-pi-id'),
    ).toBe('2');
    expect((host.querySelector('#raw-pi') as HTMLTextAreaElement).value).toBe(
      '<purity-island data-pi-id="1" data-pi-trigger="load">',
    );

    mountIslands([IslandA, IslandB]);
    await Promise.resolve();
    labelA('SHELL-1-UPD');
    labelB('BOUNDARY-2-UPD');
    await Promise.resolve();
    expect(host.querySelector('#sa-raw')?.textContent).toBe('SHELL-1-UPD');
    expect(host.querySelector('#sb-raw')?.textContent).toBe('BOUNDARY-2-UPD');
    expect(vi.getTimerCount()).toBe(0);
  });
});
