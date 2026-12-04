// @vitest-environment jsdom
// SV2-009 slice 2 — nested suspense() independent streaming and streaming
// reveal() ordering groups (ADR 0062).

import { hydrate, resource, suspense } from '@purityjs/core';
import { html as clientHtml } from '@purityjs/core/jit';
import { reveal } from '@purityjs/core/loading';
import { __purity_swap } from '@purityjs/core/ssr-bridge';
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
    expect(nestedHtml).toContain('NF3');
    expect(nestedHtml).not.toContain('NF1');
    expect(nestedHtml).not.toContain('NF2');
    // Child swaps emit backwards: 4 (NC3), 3 (NC2), 2 (NC1).
    const s4 = nestedHtml.indexOf('__purity_swap(4);');
    const s3 = nestedHtml.indexOf('__purity_swap(3);');
    const s2 = nestedHtml.indexOf('__purity_swap(2);');
    expect(s4).toBeGreaterThan(nestedHtml.indexOf('__purity_swap(1);'));
    expect(s3).toBeGreaterThan(s4);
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
});
