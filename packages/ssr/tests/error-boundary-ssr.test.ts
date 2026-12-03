// @vitest-environment jsdom
import {
  component,
  css,
  each,
  hydrate,
  onDispose,
  onError,
  resource,
  state,
  suspense,
  when,
} from '@purityjs/core';
import { errorBoundary } from '@purityjs/core/boundary';
import { html as clientHtml } from '@purityjs/core/jit';
import { __purity_swap } from '@purityjs/core/ssr-bridge';
import { disableHydrationWarnings, enableHydrationWarnings } from '@purityjs/core/runtime';
import { compute } from '@purityjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { clearHydrationCache } from '../../core/src/ssr/hydration-cache.ts';
import { html as ssrHtml, renderToStream, renderToString } from '../src/index.ts';

const tick = () => new Promise<void>((r) => queueMicrotask(r));

describe('errorBoundary() — SSR & hydration adoption (SV2-006 slice 2)', () => {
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

  it('adopts SSR view DOM in place, catches subsequent reactive throws, and resets cleanly', async () => {
    const input = state(1);
    const sibling = state('side');
    const derived = compute(() => {
      if (input() < 0) throw new Error('boom-after-hydrate');
      return `v:${input()}`;
    });

    let viewDisposals = 0;
    let fallbackDisposals = 0;

    const ssr = await renderToString(
      () =>
        ssrHtml`<main>${errorBoundary(
          () => ssrHtml`<p class="ok">${derived}</p>`,
          () => ssrHtml`<p role="alert">err</p>`,
        )}<aside>${sibling}</aside></main>`,
    );
    expect(ssr).toContain('<!--eb:v-->');
    host.innerHTML = ssr;
    const serverP = host.querySelector('p.ok');
    const serverAside = host.querySelector('aside');

    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<main>${errorBoundary(
            () => {
              onDispose(() => viewDisposals++);
              return clientHtml`<p class="ok">${derived}</p>`;
            },
            (err, reset) => {
              onDispose(() => fallbackDisposals++);
              return clientHtml`<p role="alert">${(err as Error).message}</p><button @click=${reset}>Retry</button>`;
            },
          )}<aside>${sibling}</aside></main>` as Node,
      ).unmount,
    );

    expect(host.querySelector('p.ok')).toBe(serverP);
    expect(host.querySelector('aside')).toBe(serverAside);
    expect(serverP!.textContent).toBe('v:1');

    // Sibling and view update normally before throw.
    input(2);
    sibling('updated');
    await tick();
    expect(host.querySelector('p.ok')).toBe(serverP);
    expect(serverP!.textContent).toBe('v:2');
    expect(serverAside!.textContent).toBe('updated');

    // Reactive throw replaces only the boundary; sibling continues updating.
    input(-1);
    await tick();
    expect(viewDisposals).toBe(1);
    expect(host.querySelector('p.ok')).toBeNull();
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('boom-after-hydrate');
    sibling('still-live');
    await tick();
    expect(serverAside!.textContent).toBe('still-live');

    // Reset restores view and disposes fallback work once.
    input(5);
    host.querySelector('button')!.click();
    expect(fallbackDisposals).toBe(1);
    expect(host.querySelector('p.ok')!.textContent).toBe('v:5');
  });

  it('recovers when SSR rendered view (eb:v) but client view throws synchronously on hydrate', () => {
    return renderToString(
      () =>
        ssrHtml`<section>${errorBoundary(
          () => ssrHtml`<p>server-ok</p>`,
          () => ssrHtml`<p>fb</p>`,
        )}</section>`,
    ).then((ssr) => {
      host.innerHTML = ssr;
      let shouldFail = true;

      unmounts.push(
        hydrate(
          host,
          () =>
            clientHtml`<section>${errorBoundary(
              () => {
                if (shouldFail) throw new Error('client-read-fail');
                return clientHtml`<p>recovered</p>`;
              },
              (err, reset) =>
                clientHtml`<p class="fb">${(err as Error).message}</p><button @click=${reset}>Retry</button>`,
            )}</section>` as Node,
        ).unmount,
      );

      expect(host.textContent).not.toContain('server-ok');
      expect(host.querySelector('.fb')!.textContent).toBe('client-read-fail');

      shouldFail = false;
      host.querySelector('button')!.click();
      expect(host.textContent).toBe('recovered');
    });
  });

  it('adopts SSR fallback DOM (eb:f) in place and wires reset() to adopted button', async () => {
    let fail = true;
    const renderView = (h: typeof ssrHtml | typeof clientHtml) =>
      h`<main>${errorBoundary(
        () => {
          if (fail) throw new Error('down');
          return h`<p class="live">healthy</p>`;
        },
        (err, reset) =>
          h`<p class="fb">${(err as Error).message}</p><button @click=${reset}>Reset</button>`,
      )}</main>`;

    const ssr = await renderToString(() => renderView(ssrHtml));
    expect(ssr).toContain('<!--eb:f-->');
    host.innerHTML = ssr;
    const serverFb = host.querySelector('p.fb');
    const serverBtn = host.querySelector('button');

    unmounts.push(hydrate(host, () => renderView(clientHtml) as Node).unmount);

    expect(host.querySelector('p.fb')).toBe(serverFb);
    expect(host.querySelector('button')).toBe(serverBtn);
    expect(serverFb!.textContent).toBe('down');

    fail = false;
    serverBtn!.click();
    expect(host.querySelector('p.fb')).toBeNull();
    expect(host.querySelector('p.live')!.textContent).toBe('healthy');
  });

  it('replaces stale SSR fallback (eb:f) when client view succeeds, with zero mismatch warnings', async () => {
    enableHydrationWarnings();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    let fail = true;
    const ssr = await renderToString(
      () =>
        ssrHtml`<div>${errorBoundary(
          () => {
            if (fail) throw new Error('transient');
            return ssrHtml`<p class="ok">ready</p>`;
          },
          () => ssrHtml`<p class="fb">stale-fb</p>`,
        )}</div>`,
    );
    expect(ssr).toContain('<!--eb:f-->');
    host.innerHTML = ssr;
    fail = false;

    const trigger = state(0);
    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<div>${errorBoundary(
            () =>
              clientHtml`<p class="ok">${() => {
                if (trigger() > 0) throw new Error('later');
                return 'ready';
              }}</p>`,
            (err) => clientHtml`<p class="client-fb">${(err as Error).message}</p>`,
          )}</div>` as Node,
      ).unmount,
    );

    expect(warnSpy).not.toHaveBeenCalled();
    expect(host.querySelector('.fb')).toBeNull();
    expect(host.querySelector('.ok')!.textContent).toBe('ready');

    trigger(1);
    await tick();
    expect(host.querySelector('.client-fb')!.textContent).toBe('later');
  });

  it('escalates throwing fallback during hydration to outer errorBoundary() and component onError', async () => {
    const ssr = await renderToString(
      () =>
        ssrHtml`<main>${errorBoundary(
          () =>
            ssrHtml`<div class="inner">${errorBoundary(
              () => ssrHtml`<span>inner-ssr</span>`,
              () => ssrHtml`<span>inner-fb</span>`,
            )}</div>`,
          (err) => ssrHtml`<p class="outer-fb">${(err as Error).message}</p>`,
        )}</main>`,
    );
    host.innerHTML = ssr;
    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<main>${errorBoundary(
            () =>
              clientHtml`<div class="inner">${errorBoundary(
                () => {
                  throw new Error('inner-view-fail');
                },
                () => {
                  throw new Error('inner-fb-boom');
                },
              )}</div>`,
            (err) => clientHtml`<p class="outer-fb">${(err as Error).message}</p>`,
          )}</main>` as Node,
      ).unmount,
    );
    expect(host.querySelector('.outer-fb')!.textContent).toBe('inner-fb-boom');
    expect(host.querySelector('.inner')).toBeNull();

    // When outermost boundary's fallback throws, route to component onError.
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    host2.innerHTML = await renderToString(
      () =>
        ssrHtml`<main>${errorBoundary(
          () => ssrHtml`<span>ssr</span>`,
          () => ssrHtml`<span>fb</span>`,
        )}</main>`,
    );
    const seen: unknown[] = [];
    unmounts.push(
      hydrate(host2, () => {
        onError((err) => seen.push((err as Error).message));
        return clientHtml`<main>${errorBoundary(
          () => {
            throw new Error('v-fail');
          },
          () => {
            throw new Error('outermost-fb-fail');
          },
        )}</main>` as Node;
      }).unmount,
    );
    expect(seen).toEqual(['outermost-fb-fail']);
    host2.remove();
  });

  it('adopts nested errorBoundary(), control flow inside boundary, and boundary directly in when()', async () => {
    const show = state(true);
    const items = state([
      { id: 1, label: 'A' },
      { id: 2, label: 'B' },
    ]);
    const innerFail = state(false);

    const ssr = await renderToString(
      () =>
        ssrHtml`<div>${when(
          show,
          () =>
            errorBoundary(
              () =>
                ssrHtml`<ul>${each(
                  items,
                  (it) => ssrHtml`<li>${() => it().label}</li>`,
                  (it) => it.id,
                )}</ul>`,
              () => ssrHtml`<p>when-eb-fb</p>`,
            ),
          () => ssrHtml`<p>hidden</p>`,
        )}</div>`,
    );
    host.innerHTML = ssr;
    const serverLis = [...host.querySelectorAll('li')];

    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<div>${when(
            show,
            () =>
              errorBoundary(
                () =>
                  clientHtml`<ul>${each(
                    items,
                    (it) =>
                      clientHtml`<li>${() => {
                        if (innerFail()) throw new Error('row-boom');
                        return it().label;
                      }}</li>`,
                    (it) => it.id,
                  )}</ul>`,
                (err) => clientHtml`<p class="when-fb">${(err as Error).message}</p>`,
              ),
            () => clientHtml`<p>hidden</p>`,
          )}</div>` as Node,
      ).unmount,
    );

    expect([...host.querySelectorAll('li')]).toEqual(serverLis);
    innerFail(true);
    await tick();
    expect(host.querySelector('.when-fb')!.textContent).toBe('row-boom');
  });

  it('supports root-level hydrate(container, () => errorBoundary(...)), recovery, and unmount cleanup', async () => {
    const count = state(1);
    const ssr = await renderToString(() =>
      errorBoundary(
        () =>
          ssrHtml`<p class="root-p">${() => {
            if (count() < 0) throw new Error('root-boom');
            return String(count());
          }}</p>`,
        () => ssrHtml`<p>fb</p>`,
      ),
    );
    host.innerHTML = ssr;
    const serverP = host.querySelector('p.root-p');

    const handle = hydrate(host, () =>
      errorBoundary(
        () =>
          clientHtml`<p class="root-p">${() => {
            if (count() < 0) throw new Error('root-boom');
            return String(count());
          }}</p>`,
        (err, reset) =>
          clientHtml`<p class="root-fb">${(err as Error).message}</p><button @click=${reset}>Reset</button>`,
      ),
    );

    expect(host.querySelector('p.root-p')).toBe(serverP);
    count(-1);
    await tick();
    expect(host.querySelector('.root-fb')!.textContent).toBe('root-boom');

    count(7);
    host.querySelector('button')!.click();
    expect(host.querySelector('p.root-p')!.textContent).toBe('7');

    handle.unmount();
    expect(host.innerHTML).toBe('');
  });

  it('works inside renderToStream() + suspense() streaming boundaries and adopts after swap', async () => {
    const out = await new Response(
      renderToStream(
        () =>
          ssrHtml`<div>${suspense<unknown>(
            () => {
              const msg = resource(async () => 'streamed');
              return errorBoundary(
                () => ssrHtml`<p class="stream-ok">${() => msg() ?? 'wait'}</p>`,
                () => ssrHtml`<p>fb</p>`,
              );
            },
            () => ssrHtml`<p>loading</p>`,
          )}</div>`,
      ),
    ).text();

    host.innerHTML = out;
    for (const tpl of [...host.querySelectorAll('template[id^="purity-s-"]')]) {
      __purity_swap(Number(tpl.id.slice('purity-s-'.length)));
    }
    const serverP = host.querySelector('p.stream-ok');
    expect(serverP!.textContent).toBe('streamed');

    const failAfter = state(false);
    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<div>${suspense(
            () => {
              const msg = resource(async () => 'client-unused');
              return errorBoundary(
                () =>
                  clientHtml`<p class="stream-ok">${() => {
                    if (failAfter()) throw new Error('stream-later');
                    return msg() ?? 'wait';
                  }}</p>`,
                (err) => clientHtml`<p class="stream-fb">${(err as Error).message}</p>`,
              );
            },
            () => clientHtml`<p>loading</p>`,
          )}</div>` as Node,
      ).unmount,
    );

    expect(host.querySelector('p.stream-ok')).toBe(serverP);
    failAfter(true);
    await tick();
    expect(host.querySelector('.stream-fb')!.textContent).toBe('stream-later');
  });

  it('renders a fresh guarded client boundary when SSR markup has no eb markers', async () => {
    host.innerHTML = '<div><!--[--><p>unmarked</p><!--]--></div>';
    const trigger = state(false);
    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<div>${errorBoundary(
            () =>
              clientHtml`<p>${() => {
                if (trigger()) throw new Error('after-unmarked');
                return 'fresh-guarded';
              }}</p>`,
            (err) => clientHtml`<p class="unmarked-fb">${(err as Error).message}</p>`,
          )}</div>` as Node,
      ).unmount,
    );
    expect(host.querySelector('p')!.textContent).toBe('fresh-guarded');

    trigger(true);
    await tick();
    expect(host.querySelector('.unmarked-fb')!.textContent).toBe('after-unmarked');
  });

  it('adopts errorBoundary() directly returned from an each() row mapper and handles reactive faults + new rows', async () => {
    const serverRows = state([
      { id: 1, label: 'one' },
      { id: 2, label: 'two' },
    ]);
    const out = await renderToString(
      () =>
        ssrHtml`<ul>${each(
          serverRows,
          (r) =>
            errorBoundary(
              () => ssrHtml`<li data-id="${r().id}">${() => r().label}</li>`,
              (err) => ssrHtml`<li class="row-fb">${(err as Error).message}</li>`,
            ),
          (r) => r.id,
        )}</ul>`,
    );

    host.innerHTML = out;
    const serverLi1 = host.querySelector('li[data-id="1"]')!;
    const serverLi2 = host.querySelector('li[data-id="2"]')!;
    expect(serverLi1.textContent).toBe('one');
    expect(serverLi2.textContent).toBe('two');

    const badId = state<number | null>(null);
    const clientRows = state([
      { id: 1, label: 'one' },
      { id: 2, label: 'two' },
      { id: 3, label: 'three' },
    ]);

    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<ul>${each(
            clientRows,
            (r) =>
              errorBoundary(
                () =>
                  clientHtml`<li data-id="${r().id}">${() => {
                    if (badId() === r().id) throw new Error(`row-${r().id}-boom`);
                    return r().label;
                  }}</li>`,
                (err, reset) =>
                  clientHtml`<li class="row-fb"><button @click=${reset}>${(err as Error).message}</button></li>`,
              ),
            (r) => r.id,
          )}</ul>` as Node,
      ).unmount,
    );

    expect(host.querySelector('li[data-id="1"]')).toBe(serverLi1);
    expect(host.querySelector('li[data-id="2"]')).toBe(serverLi2);
    expect(host.querySelector('li[data-id="3"]')!.textContent).toBe('three');

    badId(2);
    await tick();
    expect(host.querySelector('li[data-id="1"]')).toBe(serverLi1);
    expect(host.querySelector('li.row-fb button')!.textContent).toBe('row-2-boom');

    badId(null);
    (host.querySelector('li.row-fb button') as HTMLButtonElement).click();
    expect(host.querySelector('li[data-id="2"]')!.textContent).toBe('two');
    expect(host.querySelectorAll('li').length).toBe(3);
  });

  it('adopts errorBoundary() directly returned from a DSD shadow-DOM component', async () => {
    let server = true;
    const fail = state(false);
    const value = state('ready');

    component('ssr-eb-dsd-1', () => {
      css`.dsd-ok {
        color: green;
      }`;
      const tag = (server ? ssrHtml : clientHtml) as typeof clientHtml;
      return errorBoundary(
        () =>
          tag`<span class="dsd-ok">${() => {
            if (fail()) throw new Error('dsd-boom');
            return value();
          }}</span>`,
        (err, reset) =>
          tag`<button class="dsd-fb" @click=${reset}>${(err as Error).message}</button>`,
      );
    });

    const markup = await renderToString(() => ssrHtml`<ssr-eb-dsd-1></ssr-eb-dsd-1>`);
    server = false;
    host.remove();
    host.innerHTML = markup;
    const el = host.querySelector('ssr-eb-dsd-1')!;
    const tpl = el.querySelector('template')!;
    const shadow = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
    shadow.appendChild(tpl.content);
    tpl.remove();
    document.body.appendChild(host);
    const serverStyle = shadow.querySelector('style')!;
    const serverSpan = shadow.querySelector('span.dsd-ok')!;

    unmounts.push(hydrate(host, () => clientHtml`<ssr-eb-dsd-1></ssr-eb-dsd-1>` as Node).unmount);

    expect(shadow.querySelector('style')).toBe(serverStyle);
    expect(shadow.querySelector('span.dsd-ok')).toBe(serverSpan);
    expect(serverSpan.textContent).toBe('ready');

    fail(true);
    await tick();
    expect(shadow.querySelector('style')).toBe(serverStyle);
    const btn = shadow.querySelector('button.dsd-fb') as HTMLButtonElement;
    expect(btn.textContent).toBe('dsd-boom');

    fail(false);
    value('recovered');
    btn.click();
    expect(shadow.querySelector('span.dsd-ok')!.textContent).toBe('recovered');
  });

  it('recovers live DOM cleanly when fallback calls reset() synchronously during hydration', async () => {
    const out = await renderToString(
      () =>
        ssrHtml`<section>${errorBoundary(
          () => {
            throw new Error('ssr-fail');
          },
          () => ssrHtml`<p class="old-fb">ssr-fallback</p>`,
        )}</section>`,
    );

    host.innerHTML = out;
    expect(host.querySelector('.old-fb')!.textContent).toBe('ssr-fallback');

    let attempts = 0;
    const afterRecoverFail = state(false);
    unmounts.push(
      hydrate(
        host,
        () =>
          clientHtml`<section>${errorBoundary(
            () => {
              attempts++;
              if (attempts === 1) throw new Error('client-fail');
              return clientHtml`<span class="recovered">${() => {
                if (afterRecoverFail()) throw new Error('late-fail');
                return `live-ok:${attempts}`;
              }}</span>`;
            },
            (err, reset) => {
              if (attempts === 1) {
                reset();
                return clientHtml`<p class="unused-fb">unused</p>`;
              }
              return clientHtml`<p class="late-fb">${(err as Error).message}</p>`;
            },
          )}</section>` as Node,
      ).unmount,
    );

    expect(host.querySelector('.old-fb')).toBeNull();
    expect(host.querySelector('.unused-fb')).toBeNull();
    expect(host.textContent).not.toContain('[object Object]');
    expect(host.querySelector('span.recovered')!.textContent).toBe('live-ok:2');

    afterRecoverFail(true);
    await tick();
    expect(host.querySelector('.late-fb')!.textContent).toBe('late-fail');
  });

  it('adopts root errorBoundary() in place without disconnecting focused inputs or custom elements', async () => {
    let connects = 0;
    let disconnects = 0;
    if (!customElements.get('ssr-eb-connected-1')) {
      customElements.define(
        'ssr-eb-connected-1',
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

    const label = state('initial');
    const broken = state(false);
    const out = await renderToString(() =>
      errorBoundary(
        () =>
          ssrHtml`<input class="keep-focus" value="hello" /><ssr-eb-connected-1></ssr-eb-connected-1><span class="live">${() => label()}</span>`,
        () => ssrHtml`<p class="fb">fb</p>`,
      ),
    );

    host.innerHTML = out;
    const input = host.querySelector('input.keep-focus') as HTMLInputElement;
    const ce = host.querySelector('ssr-eb-connected-1')!;
    const span = host.querySelector('span.live')!;
    input.focus();
    input.setSelectionRange(1, 4);
    expect(document.activeElement).toBe(input);
    expect(connects).toBe(1);
    expect(disconnects).toBe(0);

    unmounts.push(
      hydrate(
        host,
        () =>
          errorBoundary(
            () =>
              clientHtml`<input class="keep-focus" value="hello" /><ssr-eb-connected-1></ssr-eb-connected-1><span class="live">${() => {
                if (broken()) throw new Error('focus-boom');
                return label();
              }}</span>`,
            (err, reset) =>
              clientHtml`<button class="fb-btn" @click=${reset}>${(err as Error).message}</button>`,
          ) as Node,
      ).unmount,
    );

    expect(host.querySelector('input.keep-focus')).toBe(input);
    expect(host.querySelector('ssr-eb-connected-1')).toBe(ce);
    expect(host.querySelector('span.live')).toBe(span);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(1);
    expect(input.selectionEnd).toBe(4);
    expect(connects).toBe(1);
    expect(disconnects).toBe(0);

    label('updated');
    await tick();
    expect(span.textContent).toBe('updated');
    expect(disconnects).toBe(0);

    broken(true);
    await tick();
    const btn = host.querySelector('button.fb-btn') as HTMLButtonElement;
    expect(btn.textContent).toBe('focus-boom');

    broken(false);
    label('after-reset');
    btn.click();
    expect(host.querySelector('span.live')!.textContent).toBe('after-reset');
  });
});
