// @vitest-environment jsdom
import { each, hydrate, resource, suspense } from '@purityjs/core';
import { html as clientHtml } from '@purityjs/core/jit';
import { __purity_swap } from '@purityjs/core/ssr-bridge';
import { reconcile, store, type StoreUpdate, type StoreView } from '@purityjs/core/store';
import { beforeEach, describe, expect, it } from 'vite-plus/test';
import { clearHydrationCache, primeHydrationCache } from '../../core/src/ssr/hydration-cache.ts';
import { html as ssrHtml, renderToStream, renderToString } from '../src/index.ts';

const tick = () => new Promise<void>((r) => queueMicrotask(r));

describe('store() SSR and hydration', () => {
  beforeEach(() => {
    clearHydrationCache();
    document.body.innerHTML = '';
  });

  it('renderToString renders store properties, readonly each() arrays, and sync updates', async () => {
    const out = await renderToString(() => {
      const [s, update] = store({
        title: 'Initial',
        rows: [
          { id: 1, label: 'One' },
          { id: 2, label: 'Two' },
        ],
      });
      update((d) => {
        d.title = 'Updated';
        d.rows.push({ id: 3, label: 'Three' });
      });
      return ssrHtml`<div><h1>${() => s.title}</h1><ul>${each(
        () => s.rows,
        (row) => ssrHtml`<li>${() => row().label}</li>`,
        (row) => row.id,
      )}</ul></div>`;
    });

    expect(out).toContain('Updated');
    expect(out).toContain('One');
    expect(out).toContain('Three');
    // No `{ key }`: no hydration script emitted.
    expect(out).not.toContain('__purity_resources__');
  });

  it('serializes keyed stores on the final SSR pass and respects escaping, nonce, and serializeResources', async () => {
    let calls = 0;
    const renderView = () => {
      const user = resource(async () => {
        calls++;
        return { name: '</script><script>&"\u2028\u2029"' };
      });
      const [s, update] = store({ loaded: false, userName: 'pending' }, { key: 'profile' });
      const val = user();
      if (val) {
        update((d) => {
          d.loaded = true;
          d.userName = val.name;
        });
      }
      return ssrHtml`<p>${() => s.userName}</p>`;
    };

    const withScript = await renderToString(renderView, { nonce: 'abc-123' });
    expect(calls).toBe(1);
    expect(withScript).toContain(
      '<script type="application/json" id="__purity_resources__" nonce="abc-123">',
    );
    expect(withScript).not.toContain('</script><script>');
    expect(withScript).toContain('\\u003c/script\\u003e\\u003cscript\\u003e\\u0026');
    expect(withScript).toContain('\\u2028\\u2029');

    // Hydrate from that escaped payload to verify round-trip decoding.
    const host = document.createElement('div');
    host.innerHTML = withScript;
    document.body.appendChild(host);
    let hydratedView!: StoreView<{ loaded: boolean; userName: string }>;
    const handle = hydrate(host, () => {
      const [s] = store({ loaded: false, userName: 'client-default' }, { key: 'profile' });
      hydratedView = s;
      return clientHtml`<p>${() => s.userName}</p>` as Node;
    });
    expect(hydratedView.loaded).toBe(true);
    expect(hydratedView.userName).toBe('</script><script>&"\u2028\u2029"');
    handle.unmount();

    const withoutScript = await renderToString(renderView, { serializeResources: false });
    expect(withoutScript).not.toContain('__purity_resources__');
  });

  it('keeps store({ key }) and resource({ key }) namespaces isolated on the same key', async () => {
    const out = await renderToString(() => {
      const r = resource(async () => 'resource-value', { key: 'shared' });
      const [s] = store({ from: 'store-value' }, { key: 'shared' });
      return ssrHtml`<div><span>${() => r() ?? 'wait'}</span><strong>${() => s.from}</strong></div>`;
    });

    const host = document.createElement('div');
    host.innerHTML = out;
    document.body.appendChild(host);

    let resourceFetches = 0;
    let clientStoreValue = '';
    let clientResourceValue: string | undefined;
    const handle = hydrate(host, () => {
      const r = resource(
        async () => {
          resourceFetches++;
          return 'client-resource';
        },
        { key: 'shared' },
      );
      const [s] = store({ from: 'client-store' }, { key: 'shared' });
      clientStoreValue = s.from;
      clientResourceValue = r();
      return clientHtml`<div><span>${() => r() ?? 'wait'}</span><strong>${() => s.from}</strong></div>` as Node;
    });

    await tick();
    expect(resourceFetches).toBe(0);
    expect(clientResourceValue).toBe('resource-value');
    expect(clientStoreValue).toBe('store-value');
    handle.unmount();
  });

  it('hydrates store DOM in place, updates fine-grained via reconcile(), and clones away from cached payload', async () => {
    const out = await renderToString(() => {
      const [s] = store(
        {
          heading: 'Server Heading',
          rows: [
            { id: 1, label: 'Alpha' },
            { id: 2, label: 'Beta' },
          ],
        },
        { key: 'board' },
      );
      return ssrHtml`<section><h2>${() => s.heading}</h2><ul>${each(
        () => s.rows,
        (row) => ssrHtml`<li>${() => row().label}</li>`,
        (row) => row.id,
      )}</ul></section>`;
    });

    const host = document.createElement('div');
    host.innerHTML = out;
    document.body.appendChild(host);
    const serverH2 = host.querySelector('h2');
    const serverLis = [...host.querySelectorAll('li')];

    let view!: StoreView<{ heading: string; rows: { id: number; label: string }[] }>;
    let update!: StoreUpdate<{ heading: string; rows: { id: number; label: string }[] }>;
    const handle = hydrate(host, () => {
      [view, update] = store(
        {
          heading: 'Client Placeholder',
          rows: [],
        },
        { key: 'board' },
      );
      return clientHtml`<section><h2>${() => view.heading}</h2><ul>${each(
        () => view.rows,
        (row) => clientHtml`<li>${() => row().label}</li>`,
        (row) => row.id,
      )}</ul></section>` as Node;
    });

    expect(host.querySelector('h2')).toBe(serverH2);
    expect([...host.querySelectorAll('li')]).toEqual(serverLis);
    expect(serverH2!.textContent).toBe('Server Heading');

    // Mutate hydrated store and check SSR node preservation across keyed reconcile.
    const row0Proxy = view.rows[0];
    update((d) => {
      reconcile(d, {
        heading: 'Server Heading',
        rows: [
          { id: 2, label: 'Beta Edited' },
          { id: 1, label: 'Alpha' },
        ],
      });
    });
    await tick();

    expect(view.rows[1]).toBe(row0Proxy);
    expect([...host.querySelectorAll('li')]).toEqual([serverLis[1], serverLis[0]]);
    expect(serverLis[1]!.textContent).toBe('Beta Edited');

    // Rollback/fresh hydrate in another container using cached payload stays detached from prior mutations.
    const secondHost = document.createElement('div');
    secondHost.innerHTML = out;
    document.body.appendChild(secondHost);
    const secondHandle = hydrate(secondHost, () => {
      const [s2] = store(
        { heading: 'Default', rows: [] as { id: number; label: string }[] },
        { key: 'board' },
      );
      return clientHtml`<section><h2>${() => s2.heading}</h2><ul>${each(
        () => s2.rows,
        (row) => clientHtml`<li>${() => row().label}</li>`,
        (row) => row.id,
      )}</ul></section>` as Node;
    });
    expect(secondHost.querySelector('h2')!.textContent).toBe('Server Heading');
    expect([...secondHost.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'Alpha',
      'Beta',
    ]);

    secondHandle.unmount();
    handle.unmount();
  });

  it('serializes and hydrates keyed stores in renderToStream shell and streaming suspense boundaries', async () => {
    const out = await new Response(
      renderToStream(() => {
        const [shellStore] = store({ banner: 'Shell Banner' }, { key: 'shell' });
        return ssrHtml`<div><header>${() => shellStore.banner}</header>${suspense(
          () => {
            const panel = resource(async () => ({ count: 42 }));
            const [panelStore, update] = store({ count: 0 }, { key: 'panel' });
            const resolved = panel();
            if (resolved) {
              update((d) => {
                d.count = resolved.count;
              });
            }
            return ssrHtml`<span>${() => panelStore.count}</span>`;
          },
          () => ssrHtml`<span>Loading</span>`,
        )}</div>`;
      }),
    ).text();

    expect(out).toContain('Shell Banner');
    expect(out).toContain('42');
    expect(out).toContain('__purity_resources_');

    // Verify streamed shell + boundary swap + client hydration without fallback.
    const host = document.createElement('div');
    host.innerHTML = out;
    document.body.appendChild(host);
    // Replay the inline `__purity_swap(N)` that browsers execute as streamed chunks arrive.
    const scripts = [...host.querySelectorAll('script[type="application/json"]')];
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    for (const tpl of [...host.querySelectorAll('template[id^="purity-s-"]')]) {
      const id = Number(tpl.id.slice('purity-s-'.length));
      __purity_swap(id);
    }
    const serverHeader = host.querySelector('header');
    let shellSeen = '';
    let panelSeen = -1;
    const handle = hydrate(host, () => {
      const [sShell] = store({ banner: 'fallback' }, { key: 'shell' });
      return clientHtml`<div><header>${() => sShell.banner}</header>${suspense(
        () => {
          const [sPanel] = store({ count: -1 }, { key: 'panel' });
          shellSeen = sShell.banner;
          panelSeen = sPanel.count;
          return clientHtml`<span>${() => sPanel.count}</span>`;
        },
        () => clientHtml`<span>Loading</span>`,
      )}</div>` as Node;
    });
    expect(host.querySelector('header')).toBe(serverHeader);
    expect(shellSeen).toBe('Shell Banner');
    expect(panelSeen).toBe(42);
    expect(host.querySelector('span')!.textContent).toBe('42');
    handle.unmount();
  });

  it('ignores mismatched cached hydration shapes and falls back to initial', () => {
    primeHydrationCache({
      ordered: [],
      keyed: {
        '\0purity.store:obj': ['not', 'an', 'object'],
        '\0purity.store:arr': { not: 'an array' },
        '\0purity.store:prim': 123,
      },
    });

    const [obj] = store({ ok: true }, { key: 'obj' });
    const [arr] = store([1, 2], { key: 'arr' });
    const [prim] = store({ v: 'kept' }, { key: 'prim' });

    expect(obj.ok).toBe(true);
    expect([...arr]).toEqual([1, 2]);
    expect(prim.v).toBe('kept');
  });
});
