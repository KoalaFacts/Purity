// @vitest-environment jsdom
import { hydrate, resource, state, suspense } from '@purityjs/core';
import { asyncCompute } from '@purityjs/core/async';
import { errorBoundary } from '@purityjs/core/boundary';
import { html as clientHtml } from '@purityjs/core/jit';
import { store } from '@purityjs/core/store';
import { __purity_swap } from '@purityjs/core/ssr-bridge';
import { compute } from '@purityjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { clearHydrationCache } from '../../core/src/ssr/hydration-cache.ts';
import { html as ssrHtml, renderToStream, renderToString } from '../src/index.ts';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => queueMicrotask(resolve));
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('asyncCompute() — SSR priming & hydration continuity (SV2-003 slice 3)', () => {
  let host: HTMLElement;
  let unmounts: (() => void)[];

  beforeEach(() => {
    clearHydrationCache();
    host = document.createElement('div');
    document.body.appendChild(host);
    unmounts = [];
  });

  afterEach(() => {
    for (const u of unmounts.splice(0)) u();
    host.remove();
    vi.restoreAllMocks();
  });

  it('primes keyed Promise asyncCompute across SSR passes and hydrates with 0 client fetches', async () => {
    let serverCalls = 0;
    const out = await renderToString(() => {
      const user = asyncCompute(
        async () => {
          serverCalls++;
          return { name: 'Ada' };
        },
        { key: 'user-profile' },
      );
      const greeting = compute(() => `Hello, ${user().name}`);
      return ssrHtml`<p class="greet">${() => greeting()}</p>`;
    });

    expect(serverCalls).toBe(1);
    expect(out).toContain('Hello, Ada');
    expect(out).toContain('__purity_async__:user-profile');

    host.innerHTML = out;
    const serverP = host.querySelector('p.greet')!;
    let clientCalls = 0;
    let clientPending = true;
    unmounts.push(
      hydrate(host, () => {
        const user = asyncCompute(
          async () => {
            clientCalls++;
            return { name: 'Wrong' };
          },
          { key: 'user-profile' },
        );
        const greeting = compute(() => `Hello, ${user().name}`);
        clientPending = user.pending();
        return clientHtml`<p class="greet">${() => greeting()}</p>` as Node;
      }).unmount,
    );

    expect(clientCalls).toBe(0);
    expect(clientPending).toBe(false);
    expect(host.querySelector('p.greet')).toBe(serverP);
    expect(serverP.textContent).toBe('Hello, Ada');
  });

  it('supports reactive key getters: hydrates synchronously then refetches with retained content on change', async () => {
    const out = await renderToString(() => {
      const id = state(1);
      const user = asyncCompute(async () => `User#${id()}`, { key: () => `user:${id()}` });
      return ssrHtml`<span class="u">${() => user()}</span>`;
    });
    expect(out).toContain('User#1');
    expect(out).toContain('__purity_async__:user:1');

    host.innerHTML = out;
    const serverSpan = host.querySelector('span.u')!;
    const id = state(1);
    const req2 = deferred<string>();
    let clientCalls = 0;
    let userRef!: ReturnType<typeof asyncCompute<string>>;

    unmounts.push(
      hydrate(host, () => {
        userRef = asyncCompute(
          async () => {
            clientCalls++;
            return id() === 2 ? req2.promise : `Client#${id()}`;
          },
          { key: () => `user:${id()}` },
        );
        return clientHtml`<span class="u">${() => userRef()}</span>` as Node;
      }).unmount,
    );

    expect(clientCalls).toBe(0);
    expect(userRef.pending()).toBe(false);
    expect(host.querySelector('span.u')).toBe(serverSpan);
    expect(serverSpan.textContent).toBe('User#1');

    id(2);
    expect(userRef.pending()).toBe(true);
    expect(clientCalls).toBe(1);
    await Promise.resolve();
    // Retains previous SSR-primed value while refetch is in flight.
    expect(serverSpan.textContent).toBe('User#1');

    req2.resolve('User#2');
    await flush();
    expect(userRef.pending()).toBe(false);
    expect(serverSpan.textContent).toBe('User#2');
  });

  it('primes chained keyed asyncCompute() (sync and async chains) across multiple SSR passes', async () => {
    let userFetches = 0;
    let postsFetches = 0;

    const out = await renderToString(() => {
      const user = asyncCompute(
        async () => {
          userFetches++;
          return { id: 7, name: 'Grace' };
        },
        { key: 'chain-user' },
      );
      const posts = asyncCompute(
        async () => {
          postsFetches++;
          return [`post-by-${user().name}`];
        },
        { key: 'chain-posts' },
      );
      return ssrHtml`<div>${() => `${user().name}:${posts().join(',')}`}</div>`;
    });

    expect(userFetches).toBe(1);
    expect(postsFetches).toBe(1);
    expect(out).toContain('Grace:post-by-Grace');

    host.innerHTML = out;
    let clientUserCalls = 0;
    let clientPostsCalls = 0;
    unmounts.push(
      hydrate(host, () => {
        const user = asyncCompute(
          async () => {
            clientUserCalls++;
            return { id: 7, name: 'X' };
          },
          { key: 'chain-user' },
        );
        const posts = asyncCompute(
          async () => {
            clientPostsCalls++;
            return [`post-by-${user().name}`];
          },
          { key: 'chain-posts' },
        );
        return clientHtml`<div>${() => `${user().name}:${posts().join(',')}`}</div>` as Node;
      }).unmount,
    );

    expect(clientUserCalls).toBe(0);
    expect(clientPostsCalls).toBe(0);
    expect(host.textContent).toBe('Grace:post-by-Grace');
  });

  it('primes keyed AsyncIterable first yielded value on SSR and closes the iterator cleanly', async () => {
    let closed = 0;
    const out = await renderToString(() => {
      const streamVal = asyncCompute(
        async function* () {
          try {
            yield 'tick-1';
            await new Promise(() => {});
          } finally {
            closed++;
          }
        },
        { key: 'stream-val' },
      );
      return ssrHtml`<p class="iter">${() => streamVal()}</p>`;
    });

    expect(out).toContain('tick-1');
    expect(closed).toBe(1);

    host.innerHTML = out;
    let clientCreated = 0;
    unmounts.push(
      hydrate(host, () => {
        const streamVal = asyncCompute(
          async function* () {
            clientCreated++;
            yield 'client-tick';
          },
          { key: 'stream-val' },
        );
        return clientHtml`<p class="iter">${() => streamVal()}</p>` as Node;
      }).unmount,
    );

    expect(clientCreated).toBe(0);
    expect(host.querySelector('p.iter')!.textContent).toBe('tick-1');
  });

  it('surfaces SSR rejection on pass 2 to errorBoundary() or rejects renderToString without hanging', async () => {
    const out = await renderToString(
      () =>
        ssrHtml`<main>${errorBoundary(
          () => {
            const val = asyncCompute(
              async () => {
                throw new Error('ssr-async-boom');
              },
              { key: 'failing-async' },
            );
            return ssrHtml`<p>${() => val()}</p>`;
          },
          (err) => ssrHtml`<p class="fb">${(err as Error).message}</p>`,
        )}</main>`,
    );
    expect(out).toContain('<!--eb:f-->');
    expect(out).toContain('ssr-async-boom');

    await expect(
      renderToString(() => {
        const bad = asyncCompute(
          async () => {
            throw new Error('uncaught-async');
          },
          { key: 'uncaught-async' },
        );
        return ssrHtml`<p>${() => bad()}</p>`;
      }),
    ).rejects.toThrow('uncaught-async');
  });

  it('primes keyed asyncCompute inside renderToStream() + suspense() and hydrates without refetch', async () => {
    let serverCalls = 0;
    const out = await new Response(
      renderToStream(
        () =>
          ssrHtml`<main>${suspense<unknown>(
            () => {
              const data = asyncCompute(
                async () => {
                  serverCalls++;
                  return 'streamed-async';
                },
                { key: 'stream-item' },
              );
              return ssrHtml`<p class="sv">${() => data()}</p>`;
            },
            () => ssrHtml`<p>loading-stream</p>`,
          )}</main>`,
      ),
    ).text();

    expect(serverCalls).toBe(1);
    expect(out).toContain('streamed-async');
    expect(out).toContain('__purity_resources_1__');

    host.innerHTML = out;
    for (const tpl of [...host.querySelectorAll('template[id^="purity-s-"]')]) {
      __purity_swap(Number(tpl.id.slice('purity-s-'.length)));
    }
    const serverP = host.querySelector('p.sv')!;
    let clientCalls = 0;
    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<main>${suspense(
            () => {
              const data = asyncCompute(
                async () => {
                  clientCalls++;
                  return 'client-override';
                },
                { key: 'stream-item' },
              );
              return clientHtml`<p class="sv">${() => data()}</p>`;
            },
            () => clientHtml`<p>loading-stream</p>`,
          )}</main>` as Node,
      ).unmount,
    );

    expect(clientCalls).toBe(0);
    expect(host.querySelector('p.sv')).toBe(serverP);
    expect(serverP.textContent).toBe('streamed-async');
  });

  it('isolates key namespace from resource()/store(), skips priming without key, and handles falsy values + sync returns', async () => {
    const out = await renderToString(() => {
      const r = resource(() => 'res-val', { key: 'shared' });
      const [s] = store({ src: 'store-val' }, { key: 'shared' });
      const zero = asyncCompute(async () => 0, { key: 'zero' });
      const empty = asyncCompute(async () => '', { key: 'empty' });
      const boolFalse = asyncCompute(async () => false, { key: 'false' });
      const syncItem = asyncCompute(() => 'sync-item', { key: 'sync' });
      const a = asyncCompute(async () => 'async-val', { key: 'shared' });
      return ssrHtml`<div>${() => `${r()}|${s.src}|${a()}|${zero()}|${empty()}|${String(boolFalse())}|${syncItem()}`}</div>`;
    });

    expect(out).toContain('res-val|store-val|async-val|0||false|sync-item');

    host.innerHTML = out;
    let clientCalls = 0;
    unmounts.push(
      hydrate(host, () => {
        const r = resource(() => 'r2', { key: 'shared' });
        const [s] = store({ src: 's2' }, { key: 'shared' });
        const zero = asyncCompute(
          async () => {
            clientCalls++;
            return 99;
          },
          { key: 'zero' },
        );
        const empty = asyncCompute(
          async () => {
            clientCalls++;
            return 'x';
          },
          { key: 'empty' },
        );
        const boolFalse = asyncCompute(
          async () => {
            clientCalls++;
            return true;
          },
          { key: 'false' },
        );
        const syncItem = asyncCompute(
          () => {
            clientCalls++;
            return 's';
          },
          { key: 'sync' },
        );
        const a = asyncCompute(
          async () => {
            clientCalls++;
            return 'a2';
          },
          { key: 'shared' },
        );
        return clientHtml`<div>${() => `${r()}|${s.src}|${a()}|${zero()}|${empty()}|${String(boolFalse())}|${syncItem()}`}</div>` as Node;
      }).unmount,
    );

    expect(clientCalls).toBe(0);
    expect(host.textContent).toBe('res-val|store-val|async-val|0||false|sync-item');
  });

  it('converges across more than MAX_PASSES independent keyed asyncCompute reads in string and stream SSR', async () => {
    const stripComments = (s: string): string =>
      s.replaceAll('<!--[-->', '').replaceAll('<!--]-->', '');
    const out = await renderToString(() => {
      const items = Array.from({ length: 12 }, (_, i) =>
        asyncCompute(async () => `v${i}`, { key: `many-${i}` }),
      );
      return ssrHtml`<ul>${() => items.map((item) => ssrHtml`<li>${item()}</li>`)}</ul>`;
    });
    const cleanOut = stripComments(out);
    for (let i = 0; i < 12; i++) expect(cleanOut).toContain(`<li>v${i}</li>`);

    const inSuspense = await renderToString(() => {
      const items = Array.from({ length: 12 }, (_, i) =>
        asyncCompute(async () => `s${i}`, { key: `many-susp-${i}` }),
      );
      return ssrHtml`<div>${suspense(
        () => ssrHtml`<p>${() => items.map((item) => item()).join(',')}</p>`,
        () => ssrHtml`<span>loading</span>`,
      )}</div>`;
    });
    expect(stripComments(inSuspense)).toContain(
      `<p>${Array.from({ length: 12 }, (_, i) => `s${i}`).join(',')}</p>`,
    );

    const streamShellOut = await new Response(
      renderToStream(() => {
        const items = Array.from({ length: 12 }, (_, i) =>
          asyncCompute(async () => `t${i}`, { key: `many-shell-${i}` }),
        );
        return ssrHtml`<main>${() => items.map((item) => item()).join(',')}</main>`;
      }),
    ).text();
    expect(stripComments(streamShellOut)).toContain(
      `<main>${Array.from({ length: 12 }, (_, i) => `t${i}`).join(',')}</main>`,
    );

    const streamBoundaryOut = await new Response(
      renderToStream(() =>
        suspense<unknown>(
          () => {
            const items = Array.from({ length: 12 }, (_, i) =>
              asyncCompute(async () => `b${i}`, { key: `many-bnd-${i}` }),
            );
            return ssrHtml`<p class="many">${() => items.map((item) => item()).join(',')}</p>`;
          },
          () => ssrHtml`<p>wait</p>`,
        ),
      ),
    ).text();
    expect(stripComments(streamBoundaryOut)).toContain(
      `<p class="many">${Array.from({ length: 12 }, (_, i) => `b${i}`).join(',')}</p>`,
    );
  });
});
