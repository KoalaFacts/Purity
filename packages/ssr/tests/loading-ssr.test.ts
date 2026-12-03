// @vitest-environment jsdom
import { component, css, each, hydrate, state, suspense, when } from '@purityjs/core';
import { asyncCompute } from '@purityjs/core/async';
import { html as clientHtml } from '@purityjs/core/jit';
import { loading, reveal } from '@purityjs/core/loading';
import { __purity_swap } from '@purityjs/core/ssr-bridge';
import { disableHydrationWarnings, enableHydrationWarnings } from '@purityjs/core/runtime';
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

describe('loading() & reveal() — SSR markers & hydration adoption (SV2-004 slices 2-3)', () => {
  let host: HTMLElement;
  let unmounts: (() => void)[];

  beforeEach(() => {
    clearHydrationCache();
    host = document.createElement('div');
    document.body.appendChild(host);
    unmounts = [];
  });

  afterEach(() => {
    disableHydrationWarnings();
    for (const u of unmounts.splice(0)) u();
    host.remove();
    vi.restoreAllMocks();
  });

  it('adopts SSR view (ld:v) in place preserving focused input, custom elements, and refetch state', async () => {
    let connects = 0;
    let disconnects = 0;
    if (!customElements.get('ssr-ld-connected-1')) {
      customElements.define(
        'ssr-ld-connected-1',
        class extends HTMLElement {
          connectedCallback() {
            connects++;
          }
          disconnectedCallback() {
            disconnects++;
          }
        },
      );
    }

    const id = state(1);
    const reqs: ReturnType<typeof deferred<string>>[] = [];
    const clientVal = asyncCompute(() => {
      id();
      const d = deferred<string>();
      reqs.push(d);
      return d.promise;
    });
    // Prime first synchronous settlement before hydrate().
    try {
      clientVal();
    } catch {
      // expected initial PendingError starts lazy asyncCompute
    }
    reqs[0]!.resolve('Alice');
    await flush();

    const ssr = await renderToString(() =>
      loading(
        () =>
          ssrHtml`<section><input class="edit" value="note" /><ssr-ld-connected-1></ssr-ld-connected-1><span class="name">${() => 'Alice'}</span></section>`,
        () => ssrHtml`<p class="fb">Loading…</p>`,
      ),
    );
    expect(ssr).toContain('<!--ld:v-->');
    host.innerHTML = ssr;
    const input = host.querySelector('input.edit') as HTMLInputElement;
    const span = host.querySelector('span.name')!;
    input.focus();
    input.setSelectionRange(1, 3);
    expect(connects).toBe(1);
    expect(disconnects).toBe(0);

    unmounts.push(
      hydrate(
        host,
        () =>
          loading(
            () =>
              clientHtml`<section><input class="edit" value="note" /><ssr-ld-connected-1></ssr-ld-connected-1><span class="name">${() => clientVal()}</span></section>`,
            () => clientHtml`<p class="fb">Loading…</p>`,
          ) as Node,
      ).unmount,
    );

    expect(host.querySelector('input.edit')).toBe(input);
    expect(host.querySelector('span.name')).toBe(span);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(1);
    expect(input.selectionEnd).toBe(3);
    expect(disconnects).toBe(0);

    // Refetch keeps the live input & DOM without re-entering fallback.
    id(2);
    await flush();
    expect(host.querySelector('.fb')).toBeNull();
    expect(host.querySelector('input.edit')).toBe(input);
    reqs[1]!.resolve('Bob');
    await flush();
    expect(span.textContent).toBe('Bob');
    expect(disconnects).toBe(0);
  });

  it('shows fallback and resolves cleanly when SSR rendered view (ld:v) but client value is still pending', async () => {
    const ssr = await renderToString(
      () =>
        ssrHtml`<div>${loading(
          () => ssrHtml`<p class="v">${() => 'ssr-ready'}</p>`,
          () => ssrHtml`<p class="fb">Loading…</p>`,
        )}</div>`,
    );
    host.innerHTML = ssr;

    const d = deferred<string>();
    const clientVal = asyncCompute(() => d.promise);

    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<div>${loading(
            () => clientHtml`<p class="v">${() => clientVal()}</p>`,
            () => clientHtml`<p class="fb">Loading…</p>`,
          )}</div>` as Node,
      ).unmount,
    );

    expect(host.querySelector('.v')).toBeNull();
    expect(host.querySelector('.fb')!.textContent).toBe('Loading…');

    d.resolve('resolved-client');
    await flush();
    expect(host.querySelector('.fb')).toBeNull();
    expect(host.querySelector('.v')!.textContent).toBe('resolved-client');
  });

  it('adopts SSR fallback (ld:f) in place including listeners and reveals view on settlement', async () => {
    const pendingServer = asyncCompute(() => new Promise<string>(() => {}));
    let clicks = 0;
    const ssr = await renderToString(
      () =>
        ssrHtml`<div>${loading(
          () => ssrHtml`<p class="v">${pendingServer()}</p>`,
          () => ssrHtml`<button class="fb-btn">${() => 'Retry-waiting'}</button>`,
        )}</div>`,
    );
    pendingServer.dispose();
    expect(ssr).toContain('<!--ld:f-->');

    host.innerHTML = ssr;
    const serverBtn = host.querySelector('button.fb-btn') as HTMLButtonElement;

    const d = deferred<string>();
    const clientVal = asyncCompute(() => d.promise);
    const label = state('Retry-waiting');

    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<div>${loading(
            () => clientHtml`<p class="v">${() => clientVal()}</p>`,
            () =>
              clientHtml`<button class="fb-btn" @click=${() => clicks++}>${() => label()}</button>`,
          )}</div>` as Node,
      ).unmount,
    );

    expect(host.querySelector('button.fb-btn')).toBe(serverBtn);
    serverBtn.click();
    expect(clicks).toBe(1);

    d.resolve('arrived');
    await flush();
    expect(host.querySelector('button.fb-btn')).toBeNull();
    expect(host.querySelector('p.v')!.textContent).toBe('arrived');
  });

  it('replaces stale SSR fallback (ld:f) when client value is already settled, with zero mismatch warnings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    enableHydrationWarnings();

    const pendingServer = asyncCompute(() => new Promise<string>(() => {}));
    const ssr = await renderToString(
      () =>
        ssrHtml`<div>${loading(
          () => ssrHtml`<p>${pendingServer()}</p>`,
          () => ssrHtml`<span class="old-fb">wait</span>`,
        )}</div>`,
    );
    pendingServer.dispose();
    host.innerHTML = ssr;

    const d = deferred<string>();
    const clientVal = asyncCompute(() => d.promise);
    try {
      clientVal();
    } catch {
      // start lazy asyncCompute before resolving
    }
    d.resolve('ready-now');
    await flush();

    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<div>${loading(
            () => clientHtml`<p class="live">${() => clientVal()}</p>`,
            () => clientHtml`<span class="old-fb">wait</span>`,
          )}</div>` as Node,
      ).unmount,
    );

    expect(warn).not.toHaveBeenCalled();
    expect(host.querySelector('.old-fb')).toBeNull();
    expect(host.querySelector('.live')!.textContent).toBe('ready-now');
  });

  it('supports root hydrate(), when(), each() rows, DSD shadow DOM, suspense streaming, and unmarked DOM', async () => {
    // 1. Root-level hydrate() + each() rows + when()
    const rows = state([{ id: 1, t: 'one' }]);
    const ssr = await renderToString(() =>
      loading(
        () =>
          ssrHtml`<ul>${each(
            rows,
            (r) =>
              loading(
                () => ssrHtml`<li data-id="${r().id}">${r().t}</li>`,
                () => ssrHtml`<li>...</li>`,
              ),
            (r) => r.id,
          )}</ul>${when(
            () => true,
            () =>
              loading(
                () => ssrHtml`<span class="w">w-ok</span>`,
                () => ssrHtml`<span>w-fb</span>`,
              ),
          )}`,
        () => ssrHtml`<p>root-fb</p>`,
      ),
    );
    host.innerHTML = ssr;
    const serverLi = host.querySelector('li[data-id="1"]')!;
    const serverSpan = host.querySelector('span.w')!;

    unmounts.push(
      hydrate(
        host,
        () =>
          loading(
            () =>
              clientHtml`<ul>${each(
                rows,
                (r) =>
                  loading(
                    () => clientHtml`<li data-id="${r().id}">${r().t}</li>`,
                    () => clientHtml`<li>...</li>`,
                  ),
                (r) => r.id,
              )}</ul>${when(
                () => true,
                () =>
                  loading(
                    () => clientHtml`<span class="w">w-ok</span>`,
                    () => clientHtml`<span>w-fb</span>`,
                  ),
              )}`,
            () => clientHtml`<p>root-fb</p>`,
          ) as Node,
      ).unmount,
    );

    expect(host.querySelector('li[data-id="1"]')).toBe(serverLi);
    expect(host.querySelector('span.w')).toBe(serverSpan);

    // 2. DSD shadow-DOM component returning loading()
    let server = true;
    const dsdReq = deferred<string>();
    const dsdVal = asyncCompute(() => dsdReq.promise);
    component('ssr-ld-dsd-1', () => {
      css`.dsd-v {
        color: blue;
      }`;
      const tag = (server ? ssrHtml : clientHtml) as typeof clientHtml;
      return loading(
        () => tag`<span class="dsd-v">${() => dsdVal()}</span>`,
        () => tag`<span class="dsd-fb">dsd-wait</span>`,
      );
    });
    const dsdMarkup = await renderToString(() => ssrHtml`<ssr-ld-dsd-1></ssr-ld-dsd-1>`);
    server = false;
    const dsdHost = document.createElement('div');
    dsdHost.innerHTML = dsdMarkup;
    const el = dsdHost.querySelector('ssr-ld-dsd-1')!;
    const tpl = el.querySelector('template')!;
    const shadow = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
    shadow.appendChild(tpl.content);
    tpl.remove();
    document.body.appendChild(dsdHost);
    unmounts.push(() => dsdHost.remove());
    const serverStyle = shadow.querySelector('style')!;
    const serverDsdFb = shadow.querySelector('span.dsd-fb')!;

    unmounts.push(
      hydrate(dsdHost, () => clientHtml`<ssr-ld-dsd-1></ssr-ld-dsd-1>` as Node).unmount,
    );
    expect(shadow.querySelector('style')).toBe(serverStyle);
    expect(shadow.querySelector('span.dsd-fb')).toBe(serverDsdFb);

    dsdReq.resolve('dsd-done');
    await flush();
    expect(shadow.querySelector('style')).toBe(serverStyle);
    expect(shadow.querySelector('span.dsd-v')!.textContent).toBe('dsd-done');

    // 3. Streamed suspense() + unmarked DOM fallback
    const streamed = await new Response(
      renderToStream(
        () =>
          ssrHtml`<div>${suspense<unknown>(
            () =>
              loading(
                () => ssrHtml`<p class="str-v">stream-ok</p>`,
                () => ssrHtml`<p>wait</p>`,
              ),
            () => ssrHtml`<p>suspense-wait</p>`,
          )}</div>`,
      ),
    ).text();
    const sHost = document.createElement('div');
    document.body.appendChild(sHost);
    unmounts.push(() => sHost.remove());
    sHost.innerHTML = streamed;
    for (const st of [...sHost.querySelectorAll('template[id^="purity-s-"]')]) {
      __purity_swap(Number(st.id.slice('purity-s-'.length)));
    }
    const strP = sHost.querySelector('p.str-v')!;
    unmounts.push(
      hydrate(
        sHost,
        () =>
          clientHtml`<div>${suspense(
            () =>
              loading(
                () => clientHtml`<p class="str-v">stream-ok</p>`,
                () => clientHtml`<p>wait</p>`,
              ),
            () => clientHtml`<p>suspense-wait</p>`,
          )}</div>` as Node,
      ).unmount,
    );
    expect(sHost.querySelector('p.str-v')).toBe(strP);

    const unmarked = document.createElement('div');
    document.body.appendChild(unmarked);
    unmounts.push(() => unmarked.remove());
    unmarked.innerHTML = '<div><!--[--><p>legacy</p><!--]--></div>';
    unmounts.push(
      hydrate(
        unmarked,
        () =>
          clientHtml`<div>${loading(
            () => clientHtml`<p class="fresh">live</p>`,
            () => clientHtml`<p>wait</p>`,
          )}</div>` as Node,
      ).unmount,
    );
    expect(unmarked.querySelector('p.fresh')!.textContent).toBe('live');
  });

  it('coordinates sibling reveal() across SSR fallback hydration and settles in forwards/collapsed order', async () => {
    const ssrPending1 = asyncCompute(() => new Promise<string>(() => {}));
    const ssrPending2 = asyncCompute(() => new Promise<string>(() => {}));
    const out = await renderToString(
      () =>
        ssrHtml`<section>${reveal(
          () =>
            ssrHtml`${loading(
              () => ssrHtml`<p class="r1">${ssrPending1()}</p>`,
              () => ssrHtml`<span class="f1">Wait-1</span>`,
            )}${loading(
              () => ssrHtml`<p class="r2">${ssrPending2()}</p>`,
              () => ssrHtml`<span class="f2">Wait-2</span>`,
            )}`,
        )}</section>`,
    );
    ssrPending1.dispose();
    ssrPending2.dispose();
    host.innerHTML = out;
    const serverF1 = host.querySelector('.f1')!;

    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const c1 = asyncCompute(() => d1.promise);
    const c2 = asyncCompute(() => d2.promise);

    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<section>${reveal(
            () =>
              clientHtml`${loading(
                () => clientHtml`<p class="r1">${() => c1()}</p>`,
                () => clientHtml`<span class="f1">Wait-1</span>`,
              )}${loading(
                () => clientHtml`<p class="r2">${() => c2()}</p>`,
                () => clientHtml`<span class="f2">Wait-2</span>`,
              )}`,
            { order: 'forwards', tail: 'collapsed' },
          )}</section>` as Node,
      ).unmount,
    );

    // First waiting fallback is adopted in place; collapsed second fallback is hidden.
    expect(host.querySelector('.f1')).toBe(serverF1);
    expect(host.querySelector('.f2')).toBeNull();

    // Even if 2 finishes before 1, forwards order keeps 2 staged behind 1.
    d2.resolve('two');
    await flush();
    expect(host.querySelector('.r1')).toBeNull();
    expect(host.querySelector('.r2')).toBeNull();

    d1.resolve('one');
    await flush();
    expect(host.querySelector('.r1')!.textContent).toBe('one');
    expect(host.querySelector('.r2')!.textContent).toBe('two');
    expect(host.querySelector('.f1')).toBeNull();
  });
});
