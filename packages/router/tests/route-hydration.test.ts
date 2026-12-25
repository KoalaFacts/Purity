// @vitest-environment jsdom
import { each, hydrate, onDispose, onMount, resource, state, when } from '@purityjs/core';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { html } from '../../core/src/compiler/jit.ts';
import { clearHydrationCache, consumeHydrationValue } from '../../core/src/ssr/hydration-cache.ts';
import { html as ssr, renderToString } from '../../ssr/src/index.ts';
import { asyncRoute, type AsyncRouteEntry, type LoaderContext } from '../src/async-route.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const unmount of cleanups.splice(0)) unmount();
  document.body.replaceChildren();
  clearHydrationCache();
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function route(view: () => unknown, loader?: (ctx: LoaderContext) => unknown): AsyncRouteEntry {
  return {
    pattern: '/items/:id',
    filePath: 'items/[id].ts',
    layouts: [],
    hasLoader: loader ? true : undefined,
    importFn: async () => ({ default: view, loader }),
  };
}

async function render(view: () => unknown) {
  const host = document.createElement('div');
  host.innerHTML = await renderToString(view, {
    request: new Request('https://example.test/items/A'),
  });
  document.body.append(host);
  return host;
}

function adopt(host: Element, view: () => unknown) {
  const { unmount } = hydrate(host, view as () => DocumentFragment);
  cleanups.push(unmount);
  return unmount;
}

it.each(['root', 'nested', 'layout'])(
  'adopts a delayed %s route without moving its controls',
  async (placement) => {
    const loaded = deferred();
    const click = vi.fn();
    const mounted = vi.fn();
    const disposed = vi.fn();
    const server = route(() => ssr`<section><input><button>OK</button></section>`);
    const client = route(
      () => {
        onMount(mounted);
        onDispose(disposed);
        return html`<section><input><button @click=${click}>OK</button></section>`;
      },
      () => loaded.promise,
    );
    if (placement === 'layout') {
      server.layouts = [
        {
          filePath: '_layout.ts',
          importFn: async () => ({
            default: (children: () => unknown) => ssr`<main>${children()}</main>`,
          }),
        },
      ];
      client.layouts = [
        {
          filePath: '_layout.ts',
          importFn: async () => ({
            default: (children: () => unknown) => html`<main>${children()}</main>`,
          }),
        },
      ];
    }
    const host = await render(() => {
      const page = asyncRoute(server, { id: 'A' });
      return placement === 'nested' ? ssr`<main>${page}</main>` : page;
    });
    const input = host.querySelector('input')!;
    const button = host.querySelector('button')!;
    input.value = 'edited';
    input.focus();
    input.setSelectionRange(1, 3);
    const unmount = adopt(host, () => {
      const page = asyncRoute(client, { id: 'A' });
      return placement === 'nested' ? html`<main>${page}</main>` : page;
    });
    expect(host.querySelector('button')).toBe(button);
    expect(mounted).not.toHaveBeenCalled();
    loaded.resolve();
    await vi.waitFor(() => expect(mounted).toHaveBeenCalledOnce());
    expect(host.querySelector('button')).toBe(button);
    expect(document.activeElement).toBe(input);
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(['edited', 1, 3]);
    button.click();
    expect(click).toHaveBeenCalledOnce();
    unmount();
    expect(disposed).toHaveBeenCalledOnce();
    expect(host.childNodes).toHaveLength(0);
  },
);

it.each(['when', 'each', 'nested list', 'row when', 'row each'])(
  'adopts and updates %s() returned directly by a delayed route',
  async (control) => {
    const loaded = deferred();
    const visible = state(true);
    const click = vi.fn();
    const mounted = vi.fn();
    const disposed = vi.fn();
    const server = route(() => {
      const button = () => ssr`<button>OK</button>`;
      if (control === 'row when') return each(['outer'], () => when(visible, button));
      if (control === 'row each') return each(['outer'], () => each(['A'], button));
      if (control === 'nested list')
        return each(['outer'], () => ssr`${each(['A'], button)}<span>tail</span>`);
      return control === 'when' ? when(visible, button) : each(['A'], button);
    });
    const client = route(
      () => {
        const button = () => {
          onMount(mounted);
          onDispose(disposed);
          return html`<button @click=${click}>OK</button>`;
        };
        if (control === 'row when') return each(['outer'], () => when(visible, button));
        if (control === 'row each')
          return each(['outer'], () => each(() => (visible() ? ['A'] : []), button));
        if (control === 'nested list')
          return each(
            () => (visible() ? ['outer'] : []),
            () => html`${each(['A'], button)}<span>tail</span>`,
          );
        return control === 'when'
          ? when(visible, button)
          : each(() => (visible() ? ['A'] : []), button);
      },
      () => loaded.promise,
    );
    const host = await render(() => asyncRoute(server, {}));
    const original = host.querySelector('button')!;
    const tail = host.querySelector('span');
    const unmount = adopt(host, () => asyncRoute(client, {}));
    loaded.resolve();
    await vi.waitFor(() => expect(mounted).toHaveBeenCalledOnce());
    expect(host.querySelector('button')).toBe(original);
    if (control === 'nested list') {
      expect(tail).toBeTruthy();
      expect(host.querySelector('span')).toBe(tail);
    }
    original.click();
    expect(click).toHaveBeenCalledOnce();
    visible(false);
    await vi.waitFor(() => expect(host.textContent).toBe(''));
    expect(disposed).toHaveBeenCalledOnce();
    visible(true);
    await vi.waitFor(() =>
      expect(host.textContent).toBe(control === 'nested list' ? 'OKtail' : 'OK'),
    );
    host.querySelector('button')!.click();
    expect(click).toHaveBeenCalledTimes(2);
    unmount();
    expect(disposed).toHaveBeenCalledTimes(2);
    expect(host.childNodes).toHaveLength(0);
  },
);

it('moves the restored roots of a conditional with their adopted row', async () => {
  const visible = state(true);
  const rows = state(['A', 'B']);
  const click = vi.fn();
  const mounted = vi.fn();
  const server = route(() =>
    each(rows, (id) =>
      id() === 'B'
        ? ssr`<p>B</p>`
        : ssr`${when(visible, () => ssr`<button>OK</button>`)}<span>tail</span>`,
    ),
  );
  const loaded = deferred();
  const client = route(
    () =>
      each(rows, (id) =>
        id() === 'B'
          ? html`<p>B</p>`
          : html`${when(visible, () => {
              onMount(mounted);
              return html`<button @click=${click}>OK</button>`;
            })}<span>tail</span>`,
      ),
    () => loaded.promise,
  );
  const host = await render(() => asyncRoute(server, {}));
  const original = host.querySelector('button')!;
  const unmount = adopt(host, () => asyncRoute(client, {}));
  loaded.resolve();
  await vi.waitFor(() => expect(mounted).toHaveBeenCalledOnce());
  original.click();
  expect(click).toHaveBeenCalledOnce();
  visible(false);
  await vi.waitFor(() => expect(host.textContent).toBe('tailB'));
  visible(true);
  await vi.waitFor(() => expect(host.textContent).toBe('OKtailB'));
  const restored = host.querySelector('button')!;
  rows(['B', 'A']);
  await Promise.resolve();
  expect(host.textContent).toBe('BOKtail');
  rows(['A', 'B']);
  await Promise.resolve();
  expect(host.textContent).toBe('OKtailB');
  expect(host.querySelector('button')).toBe(restored);
  rows(['B']);
  await Promise.resolve();
  expect(host.textContent).toBe('B');
  unmount();
  expect(host.childNodes).toHaveLength(0);
});

it('renders rows added while a route loads with live controls', async () => {
  const rows = state(['A']);
  const visible = state(true);
  const loaded = deferred();
  const mounted = vi.fn();
  const server = route(() =>
    each(rows, (id) => ssr`${when(visible, () => ssr`<button>${id}</button>`)}<i>tail</i>`),
  );
  const client = route(
    () => {
      onMount(mounted);
      return each(
        rows,
        (id) => html`${when(visible, () => html`<button>${id}</button>`)}<i>tail</i>`,
      );
    },
    () => loaded.promise,
  );
  const host = await render(() => asyncRoute(server, {}));
  const original = host.querySelector('button')!;
  const unmount = adopt(host, () => asyncRoute(client, {}));
  rows(['A', 'B']);
  loaded.resolve();
  await vi.waitFor(() => expect(mounted).toHaveBeenCalledOnce());
  expect(host.textContent).toBe('AtailBtail');
  expect(host.querySelector('button')).toBe(original);
  visible(false);
  await Promise.resolve();
  expect(host.textContent).toBe('tailtail');
  visible(true);
  await Promise.resolve();
  expect(host.textContent).toBe('AtailBtail');
  unmount();
  expect(host.childNodes).toHaveLength(0);
});

it('keeps the live list anchor in its row after a delayed route adopts and the row moves', async () => {
  const rows = state(['A', 'B']);
  const inner = state(['x']);
  const loaded = deferred();
  const mounted = vi.fn();
  const server = route(() => each(inner, (x) => ssr`<button>${x}</button>`));
  const client = route(
    () => {
      onMount(mounted);
      return each(inner, (x) => html`<button>${x}</button>`);
    },
    () => loaded.promise,
  );
  const host = await render(
    () =>
      ssr`<main>${each(rows, (id) =>
        id() === 'A' ? ssr`${asyncRoute(server, { id: id() })}<i>tail</i>` : ssr`<b>B</b>`,
      )}</main>`,
  );
  const original = host.querySelector('button')!;
  const unmount = adopt(
    host,
    () =>
      html`<main>${each(rows, (id) =>
        id() === 'A' ? html`${asyncRoute(client, { id: id() })}<i>tail</i>` : html`<b>B</b>`,
      )}</main>`,
  );
  loaded.resolve();
  await vi.waitFor(() => expect(mounted).toHaveBeenCalledOnce());
  rows(['B', 'A']);
  await Promise.resolve();
  expect(host.textContent).toBe('Bxtail');
  rows(['A', 'B']);
  await Promise.resolve();
  inner(['x', 'y']);
  await Promise.resolve();
  expect(host.textContent).toBe('xytailB');
  expect(host.querySelector('button')).toBe(original);
  rows(['B']);
  await Promise.resolve();
  inner(['z']);
  await Promise.resolve();
  expect(host.textContent).toBe('B');
  unmount();
  expect(host.childNodes).toHaveLength(0);
});

it('adopts a delayed route after its keyed row moves out of the hydration fragment', async () => {
  const server = route(() => ssr`<button>OK</button>`);
  const host = await render(
    () => ssr`<main>${each(['A'], (id) => ssr`${asyncRoute(server, { id: id() })}`)}</main>`,
  );
  const button = host.querySelector('button')!;
  const loaded = deferred();
  const click = vi.fn();
  const mounted = vi.fn();
  const disposed = vi.fn();
  const rows = state(['A']);
  const client = route(
    () => {
      onMount(mounted);
      onDispose(disposed);
      return html`<button @click=${click}>OK</button>`;
    },
    () => loaded.promise,
  );
  const unmount = adopt(
    host,
    () => html`<main>${each(rows, (id) => html`${asyncRoute(client, { id: id() })}`)}</main>`,
  );
  expect(host.querySelector('button')).toBe(button);
  loaded.resolve();
  await vi.waitFor(() => expect(mounted).toHaveBeenCalledOnce());
  expect(host.querySelector('button')).toBe(button);
  button.click();
  expect(click).toHaveBeenCalledOnce();
  rows([]);
  await vi.waitFor(() => expect(disposed).toHaveBeenCalledOnce());
  expect(host.querySelector('button')).toBeNull();
  unmount();
  expect(disposed).toHaveBeenCalledOnce();
});

it.each(['unmount', 'navigation'])(
  'aborts the pending loader on %s and ignores its late result',
  async (action) => {
    const pending = deferred();
    const started = deferred<AbortSignal>();
    const view = vi.fn(() => html`<button>OK</button>`);
    const server = route(() => ssr`<button>OK</button>`);
    const host = await render(() =>
      action === 'unmount'
        ? asyncRoute(server, {})
        : ssr`<section>${when(
            () => true,
            () => ssr`<main>${asyncRoute(server, {})}</main>`,
          )}</section>`,
    );
    const entry = route(view, ({ signal }) => {
      started.resolve(signal);
      return pending.promise;
    });
    const active = state(true);
    const unmount = adopt(host, () =>
      action === 'unmount'
        ? asyncRoute(entry, {})
        : html`<section>${when(
            active,
            () => html`<main>${asyncRoute(entry, {})}</main>`,
            () => html`<p>Next</p>`,
          )}</section>`,
    );
    const signal = await started.promise;
    if (action === 'unmount') unmount();
    else {
      active(false);
      await vi.waitFor(() => expect(host.textContent).toBe('Next'));
    }
    expect(signal.aborted).toBe(true);
    pending.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(view).not.toHaveBeenCalled();
    expect(host.textContent).toBe(action === 'unmount' ? '' : 'Next');
  },
);

it('recovers a root missing its match markers without duplicating the page', async () => {
  const host = await render(() => ssr`<button>OK</button>`);
  const click = vi.fn();
  const view = vi.fn(() => html`<button @click=${click}>OK</button>`);
  adopt(host, () => asyncRoute(route(view), {}));
  await vi.waitFor(() => expect(view).toHaveBeenCalledOnce());
  expect(host.querySelectorAll('button')).toHaveLength(1);
  host.querySelector('button')!.click();
  expect(click).toHaveBeenCalledOnce();
});

it('stops a mismatched route walker before it binds a sibling outside the range', async () => {
  const host = await render(() =>
    asyncRoute(
      route(() => ssr`<button>OK</button>`),
      {},
    ),
  );
  const sibling = document.createElement('b');
  sibling.textContent = 'Outside';
  host.append(sibling);
  const click = vi.fn();
  const client = route(() => html`<button>OK</button><i></i><b @click=${click}>Inside</b>`);
  adopt(host, () => asyncRoute(client, {}));
  await vi.waitFor(() => expect(host.querySelector('i')).not.toBeNull());
  expect(host.lastElementChild).toBe(sibling);
  sibling.click();
  expect(click).not.toHaveBeenCalled();
  host.querySelector('b')!.click();
  expect(click).toHaveBeenCalledOnce();
  expect(host.querySelectorAll('button')).toHaveLength(1);
});

it('keeps a mismatched nested template inside the route when binding fails', async () => {
  const server = route(() => ssr`<main>${ssr`<i></i>`}<b>Tail</b></main>`);
  const host = await render(() => ssr`<div>${asyncRoute(server, {})}<input></div>`);
  const sibling = host.querySelector('input')!;
  sibling.focus();
  const click = vi.fn();
  const client = route(
    () => html`<main>${html`<i></i><span></span><b @click=${click}>Inside</b>`}<b>Tail</b></main>`,
  );
  adopt(host, () => html`<div>${asyncRoute(client, {})}<input></div>`);
  await vi.waitFor(() => expect(host.querySelectorAll('b')).toHaveLength(2));
  expect(document.activeElement).toBe(sibling);
  host.querySelectorAll('b')[1].click();
  expect(click).not.toHaveBeenCalled();
  host.querySelector('b')!.click();
  expect(click).toHaveBeenCalledOnce();
});

it.each(['loader', 'render'])(
  'replaces only the failed route when its %s throws',
  async (phase) => {
    const server = route(() => ssr`<button>OK</button>`);
    const host = await render(() => ssr`<main>${asyncRoute(server, {})}<input></main>`);
    const sibling = host.querySelector('input')!;
    sibling.focus();
    const error = vi.fn(() => html`<p>Failed</p>`);
    const client = route(
      () => {
        throw new Error('render failed');
      },
      () => {
        if (phase === 'loader') throw new Error('loader failed');
      },
    );
    client.errorBoundary = { filePath: '_error.ts', importFn: async () => ({ default: error }) };
    adopt(host, () => html`<main>${asyncRoute(client, {})}<input></main>`);
    await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
    expect(host.querySelector('p')?.textContent).toBe('Failed');
    expect(host.querySelector('button')).toBeNull();
    expect(document.activeElement).toBe(sibling);
  },
);

it.each([false, true])(
  'uses only the owning root’s keyed data for out-of-order routes (second root: %s)',
  async (anotherRoot) => {
    const delayed = deferred();
    const seen: Array<[string, string | undefined, string | undefined]> = [];
    const refetch = vi.fn(async () => 'fresh');
    const fetchKeyed = vi.fn(() => 'wrong');
    const server = (id: string) =>
      asyncRoute(
        route(() => {
          resource(() => id);
          resource(() => 'keyed-' + id, { key: id });
          return ssr`<p>OK</p>`;
        }),
        { id },
      );
    const client = (id: string) =>
      asyncRoute(
        route(
          () => {
            seen.push([id, resource(refetch)(), resource(fetchKeyed, { key: id })()]);
            return html`<p>OK</p>`;
          },
          () => (id === 'A' ? delayed.promise : undefined),
        ),
        { id },
      );
    const host = await render(() => ssr`<main>${server('A')}${server('B')}</main>`);
    const second = await render(() => {
      resource(() => 'other', { key: 'A' });
      return ssr`<p>Other</p>`;
    });
    adopt(host, () => html`<main>${client('A')}${client('B')}</main>`);
    if (anotherRoot) adopt(second, () => html`<p>Other</p>`);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    delayed.resolve();
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([
      ['B', undefined, 'keyed-B'],
      ['A', undefined, 'keyed-A'],
    ]);
    expect(fetchKeyed).not.toHaveBeenCalled();
    expect(refetch).toHaveBeenCalledTimes(2);
    expect(consumeHydrationValue('A')).toBe(anotherRoot ? 'other' : 'keyed-A');
  },
);
