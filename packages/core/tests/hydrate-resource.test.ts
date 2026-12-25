import { beforeEach, describe, expect, it } from 'vite-plus/test';
import { html } from '../src/compiler/jit.ts';
import { hydrate, onDispose, onError, resource, state, when } from '../src/index.ts';
import { primeHydrationCache } from '../src/ssr-context.ts';
import { consumeHydrationValue } from '../src/ssr/hydration-cache.ts';
import { tick } from './_helpers.ts';

describe('hydrate + resource cache', () => {
  let host: HTMLElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    // Cache is module-scoped — clear any leftover entries from prior tests.
    primeHydrationCache([]);
  });

  it('reads __purity_resources__ script and primes the cache', async () => {
    // Stage SSR-style markup: rendered content (with marker-wrapped slot) +
    // the resources script.
    host.innerHTML =
      '<p><!--[-->primed<!--]--></p>' +
      '<script type="application/json" id="__purity_resources__">["primed"]</script>';

    let fetcherCalls = 0;
    hydrate(host, () => {
      const r = resource(() => {
        fetcherCalls++;
        return Promise.resolve('refetched');
      });
      return html`<p>${() => r() ?? 'loading'}</p>`;
    });

    await tick();

    // The cached value seeded `data()` so the first render shows "primed".
    expect(host.textContent).toContain('primed');
    // Fetcher fires once for hydration cache priming watch tracking,
    // but the cached data was used as initial. We don't refetch on hydrate.
    // Looser assertion: fetcher does NOT have a second invocation refetching.
    expect(fetcherCalls).toBeLessThanOrEqual(0);
    // The script was removed so a re-mount doesn't re-prime.
    expect(host.querySelector('#__purity_resources__')).toBeNull();
  });

  it('restores both hydration scripts and global cache after a client-only render is refused', async () => {
    primeHydrationCache({ ordered: [], keyed: { unrelated: 'untouched' } });
    host.innerHTML =
      '<p><!--[-->restored<!--]--></p>' +
      '<script type="application/json" id="__purity_resources__">' +
      '{"ordered":[],"keyed":{"test":"initial"}}' +
      '</script>' +
      '<script type="application/json" id="__purity_resources_1__">' +
      '{"keyed":{"test":"restored"}}' +
      '</script>';
    const nodes = Array.from(host.childNodes);

    expect(() => hydrate(host, () => document.createElement('section'))).toThrow(
      'purity({ hydratable: true })',
    );
    expect(Array.from(host.childNodes)).toEqual(nodes);
    expect(consumeHydrationValue('unrelated')).toBe('untouched');
    expect(consumeHydrationValue('test')).toBeUndefined();

    let fetches = 0;
    const handle = hydrate(host, () => {
      const data = resource(
        () => {
          fetches++;
          return Promise.resolve('fetched');
        },
        { key: 'test' },
      );
      return html`<p>${() => data() ?? 'loading'}</p>`;
    });
    await tick();
    expect(fetches).toBe(0);
    expect(host.textContent).toContain('restored');
    expect(host.querySelector('#__purity_resources__')).toBeNull();
    expect(host.querySelector('#__purity_resources_1__')).toBeNull();
    handle.unmount();
  });

  it('preserves a successful reentrant hydration started by an error handler', () => {
    primeHydrationCache({ ordered: [], keyed: { key: 'prior' } });
    host.innerHTML =
      '<p>server</p>' +
      '<script type="application/json" id="__purity_resources__">' +
      '{"ordered":[],"keyed":{"key":"root"}}' +
      '</script>';
    const original = host.querySelector('p')!;
    const shellScript = host.querySelector('script')!;
    let recovered: ReturnType<typeof hydrate> | undefined;
    let failedOwnerDisposals = 0;

    const failed = hydrate(host, () => {
      onDispose(() => failedOwnerDisposals++);
      onError(() => {
        recovered = hydrate(host, () => host.querySelector('p')!);
        expect(host.querySelector('p')).toBe(original);
        expect(consumeHydrationValue('key')).toBe('root');
        expect(shellScript.parentNode).toBeNull();
      });
      throw new Error('initial hydration failed');
    });

    expect(failedOwnerDisposals).toBe(1);
    expect(host.querySelector('p')).toBe(original);
    expect(shellScript.parentNode).toBeNull();
    expect(consumeHydrationValue('key')).toBe('root');
    failed.unmount();
    expect(host.querySelector('p')).toBe(original);
    recovered!.unmount();
    expect(host.querySelector('p')).toBeNull();
    expect(shellScript.parentNode).toBeNull();
  });

  it('does not overwrite a newer hydration started during refused-render disposal', () => {
    primeHydrationCache({ ordered: [], keyed: { key: 'prior' } });
    host.innerHTML =
      '<p>server</p>' +
      '<script type="application/json" id="__purity_resources__">' +
      '{"ordered":[],"keyed":{"key":"new"}}' +
      '</script>';
    const server = host.querySelector('p')!;
    const script = host.querySelector('script')!;
    let recovered: ReturnType<typeof hydrate> | undefined;

    expect(() =>
      hydrate(host, () => {
        onDispose(() => {
          recovered = hydrate(host, () => host.querySelector('p')!);
        });
        return document.createElement('span');
      }),
    ).toThrow('purity({ hydratable: true })');

    expect(host.querySelector('p')).toBe(server);
    expect(script.parentNode).toBeNull();
    expect(consumeHydrationValue('key')).toBe('new');
    recovered!.unmount();
    expect(script.parentNode).toBeNull();
  });

  it('rejects a detached fragment root without deleting SSR nodes', () => {
    host.innerHTML = '<p><input value="server" /></p>';
    const server = host.firstChild;
    const input = host.querySelector('input')!;
    input.value = 'unsaved';
    const first = document.createElement('span');
    const second = document.createElement('span');
    const fragment = document.createDocumentFragment();
    fragment.append(first, second);

    expect(() => hydrate(host, () => fragment)).toThrow('purity({ hydratable: true })');
    expect(host.firstChild).toBe(server);
    expect(input.value).toBe('unsaved');
    expect(fragment.childNodes).toHaveLength(2);
    expect(host.children).toHaveLength(1);
  });

  it('rejects a fresh direct Node root without deleting SSR nodes', () => {
    host.innerHTML = '<p>server</p>';
    const server = host.firstChild;
    const replacement = document.createElement('span');
    replacement.textContent = 'client';

    expect(() => hydrate(host, () => replacement)).toThrow('purity({ hydratable: true })');
    expect(host.firstChild).toBe(server);
    expect(replacement.parentNode).toBeNull();
    expect(host.textContent).toBe('server');
  });

  it('keeps a top-level when control handle and SSR form nodes intact', () => {
    // asyncRoute() uses when() as the top-level application result. This is
    // a deferred control-flow token, not detached client-only AOT markup.
    host.innerHTML =
      '<!--m:false--><form data-purity-enhance><input value="server" /></form><!--/m-->';
    const form = host.querySelector('form')!;
    const input = host.querySelector('input')!;
    input.value = 'unsaved';
    const { unmount } = hydrate(host, () =>
      when(
        () => false,
        () => document.createElement('p'),
      ),
    );
    expect(host.querySelector('form')).toBe(form);
    expect(host.querySelector('input')).toBe(input);
    expect(input.value).toBe('unsaved');
    unmount();
    expect(host.childNodes).toHaveLength(0);
  });

  it('settles a when selector changed by the branch being adopted', async () => {
    host.innerHTML = '<!--m:true--><b>Old</b><!--/m-->';
    const active = state(true);
    let disposed = 0;
    const { unmount } = hydrate(host, () =>
      when(
        active,
        () => {
          onDispose(() => disposed++);
          active(false);
          return html`<b>Old</b>`;
        },
        () => html`<i>New</i>`,
      ),
    );
    await tick();
    expect(host.textContent).toBe('New');
    expect(disposed).toBe(1);
    unmount();
    expect(disposed).toBe(1);
    expect(host.childNodes).toHaveLength(0);
  });

  it('falls back to normal fetching when no script is present', async () => {
    host.innerHTML = '<p><!--[-->loading<!--]--></p>';

    hydrate(host, () => {
      const r = resource(() => Promise.resolve('fetched'));
      return html`<p>${() => r() ?? 'loading'}</p>`;
    });

    // Initial render shows the loading state.
    expect(host.textContent).toContain('loading');
    // After the fetch promise resolves, the value updates.
    await tick();
    await tick();
    expect(host.textContent).toContain('fetched');
  });

  it('respects creation order for multi-resource cache priming', async () => {
    host.innerHTML =
      '<p><!--[-->A<!--]-->-<!--[-->B<!--]-->-<!--[-->C<!--]--></p>' +
      '<script type="application/json" id="__purity_resources__">["A","B","C"]</script>';

    hydrate(host, () => {
      const a = resource(() => Promise.resolve('a-fetched'));
      const b = resource(() => Promise.resolve('b-fetched'));
      const c = resource(() => Promise.resolve('c-fetched'));
      return html`<p>${() => a() ?? '?'}-${() => b() ?? '?'}-${() => c() ?? '?'}</p>`;
    });

    await tick();
    expect(host.textContent).toContain('A-B-C');
  });

  it('still triggers a refetch when the source key changes after hydration', async () => {
    host.innerHTML =
      '<p><!--[-->primed<!--]--></p>' +
      '<script type="application/json" id="__purity_resources__">["primed"]</script>';

    let fetcherCalls = 0;
    let lastKey: string | null = null;
    const id = state('1');
    hydrate(host, () => {
      const r = resource(
        () => id(),
        (key) => {
          fetcherCalls++;
          lastKey = key;
          return Promise.resolve(`fetched-${key}`);
        },
      );
      return html`<p>${() => r() ?? 'loading'}</p>`;
    });

    await tick();
    expect(host.textContent).toContain('primed');
    expect(fetcherCalls).toBe(0);

    id('2');
    await tick();
    await tick();
    expect(fetcherCalls).toBe(1);
    expect(lastKey).toBe('2');
    expect(host.textContent).toContain('fetched-2');
  });
});

describe('hydrate + keyed resource cache', () => {
  let host: HTMLElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    primeHydrationCache([]);
  });

  it('reads the new { ordered, keyed } payload shape and serves keyed values', async () => {
    host.innerHTML =
      '<p><!--[-->primed<!--]--></p>' +
      '<script type="application/json" id="__purity_resources__">' +
      '{"ordered":[],"keyed":{"todos":"primed"}}' +
      '</script>';

    let fetcherCalls = 0;
    hydrate(host, () => {
      const r = resource(
        () => {
          fetcherCalls++;
          return Promise.resolve('refetched');
        },
        { key: 'todos' },
      );
      return html`<p>${() => r() ?? 'loading'}</p>`;
    });
    await tick();

    expect(host.textContent).toContain('primed');
    expect(fetcherCalls).toBeLessThanOrEqual(0);
  });

  it('retains reserved shell-cache keys without inherited properties or refetch', async () => {
    host.innerHTML =
      '<p><!--[-->X<!--]--></p>' +
      '<script type="application/json" id="__purity_resources__">' +
      '{"ordered":[],"keyed":{"__proto__":"shell-proto","constructor":"shell-ctor"}}' +
      '</script>';

    let fetches = 0;
    hydrate(host, () => {
      const proto = resource(
        () => {
          fetches++;
          return Promise.resolve('refetched');
        },
        { key: '__proto__' },
      );
      const ctor = resource(
        () => {
          fetches++;
          return Promise.resolve('refetched');
        },
        { key: 'constructor' },
      );
      return html`<p>${() => `${proto() ?? '?'}/${ctor() ?? '?'}`}</p>`;
    });
    await tick();

    expect(host.textContent).toContain('shell-proto/shell-ctor');
    expect(fetches).toBe(0);
    expect(Object.prototype).not.toHaveProperty('shell-proto');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('matches keyed resources even when conditional resources reorder unkeyed neighbors', async () => {
    // Stage a payload where the keyed value is preserved by name even
    // though the ordered array's first slot belongs to a different
    // (conditional, skipped) resource.
    host.innerHTML =
      '<p><!--[-->primed-by-key<!--]--></p>' +
      '<script type="application/json" id="__purity_resources__">' +
      '{"ordered":["wrong-pos-0"],"keyed":{"primary":"primed-by-key"}}' +
      '</script>';

    hydrate(host, () => {
      // Conditional unkeyed resource — never created on the client; would
      // shift the auto-index for the keyed one if we relied on positions.
      const skip = false;
      if (skip) {
        resource(() => Promise.resolve('skipped'));
      }
      const r = resource(() => Promise.resolve('refetched'), { key: 'primary' });
      return html`<p>${() => r() ?? 'loading'}</p>`;
    });
    await tick();

    expect(host.textContent).toContain('primed-by-key');
    expect(host.textContent).not.toContain('wrong-pos-0');
  });

  it('falls back to ordered cache when no key is supplied (legacy path intact)', async () => {
    host.innerHTML =
      '<p><!--[-->A<!--]--></p>' +
      '<script type="application/json" id="__purity_resources__">["A"]</script>';

    hydrate(host, () => {
      const r = resource(() => Promise.resolve('refetched'));
      return html`<p>${() => r() ?? '?'}</p>`;
    });
    await tick();
    expect(host.textContent).toContain('A');
  });
});

describe('hydrate + per-boundary streaming cache (ADR 0006 Phase 6 second-half)', () => {
  let host: HTMLElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    primeHydrationCache([]);
  });

  it("does not steal another root's in-root shell and boundary scripts", async () => {
    host.innerHTML = '<p>root-a</p>';
    const other = document.createElement('div');
    other.innerHTML =
      '<p><!--[-->B-shell/B-stream<!--]--></p>' +
      '<script type="application/json" id="__purity_resources__">' +
      '{"ordered":[],"keyed":{"shell":"B-shell"}}' +
      '</script>' +
      '<script type="application/json" id="__purity_resources_1__">' +
      '{"keyed":{"stream":"B-stream"}}' +
      '</script>';
    document.body.appendChild(other);
    const shell = other.querySelector('#__purity_resources__')!;
    const boundary = other.querySelector('#__purity_resources_1__')!;
    let ownerA: ReturnType<typeof hydrate> | undefined;
    let ownerB: ReturnType<typeof hydrate> | undefined;
    try {
      const originalA = host.firstChild!;
      ownerA = hydrate(host, () => originalA);
      expect(other.contains(shell)).toBe(true);
      expect(other.contains(boundary)).toBe(true);
      expect(consumeHydrationValue('shell')).toBeUndefined();
      expect(consumeHydrationValue('stream')).toBeUndefined();

      let fetches = 0;
      ownerB = hydrate(other, () => {
        const shellResource = resource(
          () => {
            fetches++;
            return Promise.resolve('refetched-shell');
          },
          { key: 'shell' },
        );
        const streamResource = resource(
          () => {
            fetches++;
            return Promise.resolve('refetched-stream');
          },
          { key: 'stream' },
        );
        return html`<p>${() => `${shellResource() ?? '?'}/${streamResource() ?? '?'}`}</p>`;
      });
      await tick();
      expect(fetches).toBe(0);
      expect(other.textContent).toContain('B-shell/B-stream');
      expect(shell.parentNode).toBeNull();
      expect(boundary.parentNode).toBeNull();
    } finally {
      ownerA?.unmount();
      ownerB?.unmount();
      other.remove();
    }
  });

  it('associates document-level cache scripts with their adjacent SSR root only', async () => {
    host.innerHTML = '<p>root-a</p>';
    const other = document.createElement('div');
    other.innerHTML = '<p><!--[-->B-shell/B-stream<!--]--></p>';
    document.body.appendChild(other);
    other.insertAdjacentHTML(
      'afterend',
      '<script type="application/json" id="__purity_resources__">' +
        '{"ordered":[],"keyed":{"shell":"B-shell"}}' +
        '</script>' +
        '<script type="application/json" id="__purity_resources_2__">' +
        '{"keyed":{"stream":"B-stream"}}' +
        '</script>',
    );
    const shell = other.nextElementSibling!;
    const boundary = shell.nextElementSibling!;
    let ownerA: ReturnType<typeof hydrate> | undefined;
    let ownerB: ReturnType<typeof hydrate> | undefined;
    try {
      ownerA = hydrate(host, () => host.querySelector('p')!);
      expect(shell.isConnected).toBe(true);
      expect(boundary.isConnected).toBe(true);

      let fetches = 0;
      ownerB = hydrate(other, () => {
        const shellResource = resource(
          () => {
            fetches++;
            return Promise.resolve('network-shell');
          },
          { key: 'shell' },
        );
        const streamResource = resource(
          () => {
            fetches++;
            return Promise.resolve('network-stream');
          },
          { key: 'stream' },
        );
        return html`<p>${() => `${shellResource() ?? '?'}/${streamResource() ?? '?'}`}</p>`;
      });
      await tick();
      expect(fetches).toBe(0);
      expect(other.textContent).toContain('B-shell/B-stream');
      expect(shell.isConnected).toBe(false);
      expect(boundary.isConnected).toBe(false);
    } finally {
      ownerA?.unmount();
      ownerB?.unmount();
      shell.remove();
      boundary.remove();
      other.remove();
    }
  });

  it("does not reuse a previous root's keyed cache when the next root has no scripts", async () => {
    host.innerHTML = '<p><!--[-->loading<!--]--></p>';
    const other = document.createElement('div');
    other.innerHTML =
      '<p>root-b</p>' +
      '<script type="application/json" id="__purity_resources__">' +
      '{"ordered":[],"keyed":{"private":"from-root-b"}}' +
      '</script>';
    document.body.appendChild(other);
    let ownerA: ReturnType<typeof hydrate> | undefined;
    let ownerB: ReturnType<typeof hydrate> | undefined;
    try {
      ownerB = hydrate(other, () => other.querySelector('p')!);
      expect(consumeHydrationValue('private')).toBe('from-root-b');
      let fetches = 0;
      ownerA = hydrate(host, () => {
        const data = resource(
          () => {
            fetches++;
            return Promise.resolve('fetched-for-a');
          },
          { key: 'private' },
        );
        return html`<p>${() => data() ?? 'loading'}</p>`;
      });
      await tick();
      expect(fetches).toBe(1);
      expect(host.textContent).toContain('fetched-for-a');
      expect(host.textContent).not.toContain('from-root-b');
    } finally {
      ownerA?.unmount();
      ownerB?.unmount();
      other.remove();
    }
  });

  it('prefers adjacent boundary keys over in-root keys', async () => {
    host.innerHTML =
      '<p><!--[-->adjacent-wins<!--]--></p>' +
      '<script type="application/json" id="__purity_resources_1__">' +
      '{"keyed":{"shared":"inside-loses"}}' +
      '</script>';
    host.insertAdjacentHTML(
      'afterend',
      '<script type="application/json" id="__purity_resources_2__">' +
        '{"keyed":{"shared":"adjacent-wins"}}' +
        '</script>',
    );
    const outside = host.nextElementSibling!;
    let fetches = 0;
    const owner = hydrate(host, () => {
      const cached = resource(
        () => {
          fetches++;
          return Promise.resolve('network');
        },
        { key: 'shared' },
      );
      return html`<p>${() => cached() ?? '?'}</p>`;
    });
    try {
      await tick();
      expect(fetches).toBe(0);
      expect(host.textContent).toContain('adjacent-wins');
      expect(host.textContent).not.toContain('inside-loses');
      expect(outside.isConnected).toBe(false);
    } finally {
      owner.unmount();
      outside.remove();
    }
  });
  it('merges in-root and adjacent boundary scripts for one SSR root', async () => {
    host.innerHTML =
      '<p><!--[-->in-root/adjacent<!--]--></p>' +
      '<script type="application/json" id="__purity_resources_1__">' +
      '{"keyed":{"inside":"in-root"}}' +
      '</script>';
    host.insertAdjacentHTML(
      'afterend',
      '<script type="application/json" id="__purity_resources_2__">' +
        '{"keyed":{"outside":"adjacent"}}' +
        '</script>',
    );
    const internal = host.querySelector('#__purity_resources_1__')!;
    const external = host.nextElementSibling!;
    let owner: ReturnType<typeof hydrate> | undefined;
    try {
      let fetches = 0;
      owner = hydrate(host, () => {
        const inside = resource(
          () => {
            fetches++;
            return Promise.resolve('refetched-inside');
          },
          { key: 'inside' },
        );
        const outside = resource(
          () => {
            fetches++;
            return Promise.resolve('refetched-outside');
          },
          { key: 'outside' },
        );
        return html`<p>${() => `${inside() ?? '?'}/${outside() ?? '?'}`}</p>`;
      });
      await tick();
      expect(fetches).toBe(0);
      expect(host.textContent).toContain('in-root/adjacent');
      expect(internal.parentNode).toBeNull();
      expect(external.isConnected).toBe(false);
    } finally {
      owner?.unmount();
      external.remove();
    }
  });

  it('merges per-boundary <script id="__purity_resources_N__"> into the keyed cache', async () => {
    // Stage what a streamed renderToStream output looks like AFTER all
    // boundaries have swapped: shell prime + two per-boundary primes already
    // sitting in the document.
    host.innerHTML = '<p><!--[-->shell<!--]--></p>';
    document.body.insertAdjacentHTML(
      'beforeend',
      '<script type="application/json" id="__purity_resources__">' +
        '{"ordered":[],"keyed":{"shell":"shell"}}' +
        '</script>' +
        '<script type="application/json" id="__purity_resources_1__">' +
        '{"keyed":{"b1":"first"}}' +
        '</script>' +
        '<script type="application/json" id="__purity_resources_2__">' +
        '{"keyed":{"b2":"second"}}' +
        '</script>',
    );

    let fetches = 0;
    hydrate(host, () => {
      const r1 = resource(
        () => {
          fetches++;
          return Promise.resolve('refetch-1');
        },
        { key: 'b1' },
      );
      const r2 = resource(
        () => {
          fetches++;
          return Promise.resolve('refetch-2');
        },
        { key: 'b2' },
      );
      const shell = resource(
        () => {
          fetches++;
          return Promise.resolve('refetch-shell');
        },
        { key: 'shell' },
      );
      return html`<p>${() => `${shell() ?? '?'}/${r1() ?? '?'}/${r2() ?? '?'}`}</p>`;
    });
    await tick();

    // All three keyed values primed from their respective scripts; no fetches.
    expect(host.textContent).toContain('shell/first/second');
    expect(fetches).toBe(0);
  });

  it('drops per-boundary scripts from the DOM after priming', async () => {
    host.innerHTML = '<p><!--[-->X<!--]--></p>';
    document.body.insertAdjacentHTML(
      'beforeend',
      '<script type="application/json" id="__purity_resources_1__">' +
        '{"keyed":{"k":"v"}}' +
        '</script>',
    );

    hydrate(host, () => {
      const r = resource(() => Promise.resolve('refetched'), { key: 'k' });
      return html`<p>${() => r() ?? '?'}</p>`;
    });
    await tick();

    // The boundary cache script is removed from the DOM after priming so a
    // subsequent re-mount (hot reload, error recovery) doesn't double-prime.
    expect(document.querySelector('script#__purity_resources_1__')).toBeNull();
  });

  it('merges a boundary resource keyed with a reserved name without prototype pollution', async () => {
    // A resource keyed `__proto__` arrives from JSON.parse as an own data
    // property. The merge must store it as plain data (not route it through
    // the prototype setter, which would drop the value) and must never
    // pollute Object.prototype.
    host.innerHTML = '<p><!--[-->X<!--]--></p>';
    document.body.insertAdjacentHTML(
      'beforeend',
      '<script type="application/json" id="__purity_resources_1__">' +
        '{"keyed":{"__proto__":"polluted","constructor":"ctor"}}' +
        '</script>',
    );

    let fetches = 0;
    hydrate(host, () => {
      const r1 = resource(
        () => {
          fetches++;
          return Promise.resolve('refetch');
        },
        { key: '__proto__' },
      );
      const r2 = resource(
        () => {
          fetches++;
          return Promise.resolve('refetch');
        },
        { key: 'constructor' },
      );
      return html`<p>${() => `${r1() ?? '?'}/${r2() ?? '?'}`}</p>`;
    });
    await tick();

    // Both reserved-key values primed from the boundary script; no refetch.
    expect(host.textContent).toContain('polluted/ctor');
    expect(fetches).toBe(0);
    // Global prototype is untouched.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('works without a shell script — boundary-only cache', async () => {
    // No shell-level resources, only a per-boundary prime. The shell script
    // is absent; the boundary script alone should still drive the cache.
    host.innerHTML = '<p><!--[-->X<!--]--></p>';
    document.body.insertAdjacentHTML(
      'beforeend',
      '<script type="application/json" id="__purity_resources_1__">' +
        '{"keyed":{"only":"primed"}}' +
        '</script>',
    );

    let fetches = 0;
    hydrate(host, () => {
      const r = resource(
        () => {
          fetches++;
          return Promise.resolve('refetched');
        },
        { key: 'only' },
      );
      return html`<p>${() => r() ?? '?'}</p>`;
    });
    await tick();

    expect(host.textContent).toContain('primed');
    expect(fetches).toBe(0);
  });
});
