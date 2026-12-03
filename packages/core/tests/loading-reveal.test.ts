import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { asyncCompute } from '../src/async.ts';
import { errorBoundary } from '../src/boundary.ts';
import { html } from '../src/compiler/compile.ts';
import { mount, onDispose, onMount } from '../src/component.ts';
import { loading, reveal } from '../src/loading.ts';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => queueMicrotask(resolve));
};

const unmounts: (() => void)[] = [];

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function render(app: () => Node): HTMLElement {
  const host = document.createElement('div');
  unmounts.push(mount(app, host).unmount);
  return host;
}

describe('reveal() sibling coordination (SV2-004 slice 2)', () => {
  it('coordinates forwards order by default: later ready siblings wait behind earlier pending ones', async () => {
    const a = deferred<string>();
    const b = deferred<string>();
    const va = asyncCompute(() => a.promise);
    const vb = asyncCompute(() => b.promise);

    const mounted: string[] = [];
    const host = render(
      () =>
        reveal(
          () =>
            html`<section>${loading(
              () => {
                onMount(() => mounted.push('A'));
                return html`<span class="a">${va()}</span>`;
              },
              () => html`<em class="fa">wait-A</em>`,
            )}${loading(
              () => {
                onMount(() => mounted.push('B'));
                return html`<span class="b">${vb()}</span>`;
              },
              () => html`<em class="fb">wait-B</em>`,
            )}</section>`,
        ) as Node,
    );

    expect(host.querySelector('.fa')!.textContent).toBe('wait-A');
    expect(host.querySelector('.fb')!.textContent).toBe('wait-B');
    expect(mounted).toEqual([]);

    b.resolve('B1');
    await flush();
    expect(host.querySelector('.a')).toBeNull();
    expect(host.querySelector('.b')).toBeNull();
    expect(host.querySelector('.fb')!.textContent).toBe('wait-B');
    expect(mounted).toEqual([]);

    a.resolve('A1');
    await flush();
    expect(host.querySelector('.a')!.textContent).toBe('A1');
    expect(host.querySelector('.b')!.textContent).toBe('B1');
    expect(host.querySelector('.fa')).toBeNull();
    expect(host.querySelector('.fb')).toBeNull();
    expect(mounted).toEqual(['A', 'B']);
  });

  it('supports backwards reveal order', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const v1 = asyncCompute(() => first.promise);
    const v2 = asyncCompute(() => second.promise);

    const mounted: string[] = [];
    const host = render(
      () =>
        reveal(
          () =>
            html`<div>${loading(
              () => {
                onMount(() => mounted.push('1'));
                return html`<b>${v1()}</b>`;
              },
              () => html`<i>w1</i>`,
            )}${loading(
              () => {
                onMount(() => mounted.push('2'));
                return html`<u>${v2()}</u>`;
              },
              () => html`<i>w2</i>`,
            )}</div>`,
          { order: 'backwards' },
        ) as Node,
    );

    first.resolve('one');
    await flush();
    // Second is still pending, so in backwards order first waits behind second.
    expect(host.querySelector('b')).toBeNull();
    expect(host.querySelector('u')).toBeNull();

    second.resolve('two');
    await flush();
    expect(host.querySelector('u')!.textContent).toBe('two');
    expect(host.querySelector('b')!.textContent).toBe('one');
    expect(mounted).toEqual(['2', '1']);
  });

  it('supports together order (including synchronous ready sibling + async pending sibling)', async () => {
    const slow = deferred<string>();
    const vSlow = asyncCompute(() => slow.promise);

    const host = render(
      () =>
        reveal(
          () =>
            html`<div>${loading(
              () => html`<span class="sync">sync-ok</span>`,
              () => html`<span class="fs">wait-sync</span>`,
            )}${loading(
              () => html`<span class="slow">${vSlow()}</span>`,
              () => html`<span class="fl">wait-slow</span>`,
            )}</div>`,
          { order: 'together' },
        ) as Node,
    );

    expect(host.querySelector('.sync')).toBeNull();
    expect(host.querySelector('.fs')!.textContent).toBe('wait-sync');
    expect(host.querySelector('.fl')!.textContent).toBe('wait-slow');

    slow.resolve('done');
    await flush();
    expect(host.querySelector('.sync')!.textContent).toBe('sync-ok');
    expect(host.querySelector('.slow')!.textContent).toBe('done');
    expect(host.querySelector('.fs')).toBeNull();
    expect(host.querySelector('.fl')).toBeNull();
  });

  it('supports tail: "collapsed" (both forwards and backwards) and tail: "hidden"', async () => {
    const p1 = deferred<string>();
    const p2 = deferred<string>();
    const p3 = deferred<string>();
    const v1 = asyncCompute(() => p1.promise);
    const v2 = asyncCompute(() => p2.promise);
    const v3 = asyncCompute(() => p3.promise);

    const collapsedHost = render(
      () =>
        reveal(
          () =>
            html`<div>${loading(
              () => html`<p class="c1">${v1()}</p>`,
              () => html`<span class="f1">wait-1</span>`,
            )}${loading(
              () => html`<p class="c2">${v2()}</p>`,
              () => html`<span class="f2">wait-2</span>`,
            )}${loading(
              () => html`<p class="c3">${v3()}</p>`,
              () => html`<span class="f3">wait-3</span>`,
            )}</div>`,
          { order: 'forwards', tail: 'collapsed' },
        ) as Node,
    );

    expect(collapsedHost.querySelector('.f1')!.textContent).toBe('wait-1');
    expect(collapsedHost.querySelector('.f2')).toBeNull();
    expect(collapsedHost.querySelector('.f3')).toBeNull();

    p1.resolve('1');
    await flush();
    expect(collapsedHost.querySelector('.c1')!.textContent).toBe('1');
    expect(collapsedHost.querySelector('.f2')!.textContent).toBe('wait-2');
    expect(collapsedHost.querySelector('.f3')).toBeNull();

    p2.resolve('2');
    await flush();
    expect(collapsedHost.querySelector('.c2')!.textContent).toBe('2');
    expect(collapsedHost.querySelector('.f3')!.textContent).toBe('wait-3');

    p3.resolve('3');
    await flush();
    expect(collapsedHost.querySelector('.c3')!.textContent).toBe('3');
    expect(collapsedHost.querySelectorAll('span')).toHaveLength(0);

    const b1 = deferred<string>();
    const b2 = deferred<string>();
    const bv1 = asyncCompute(() => b1.promise);
    const bv2 = asyncCompute(() => b2.promise);
    const backHost = render(
      () =>
        reveal(
          () =>
            html`<div>${loading(
              () => html`<p class="b1">${bv1()}</p>`,
              () => html`<span class="bf1">wait-b1</span>`,
            )}${loading(
              () => html`<p class="b2">${bv2()}</p>`,
              () => html`<span class="bf2">wait-b2</span>`,
            )}</div>`,
          { order: 'backwards', tail: 'collapsed' },
        ) as Node,
    );
    expect(backHost.querySelector('.bf1')).toBeNull();
    expect(backHost.querySelector('.bf2')!.textContent).toBe('wait-b2');

    const h1 = deferred<string>();
    const hv1 = asyncCompute(() => h1.promise);
    const hiddenHost = render(
      () =>
        reveal(
          () =>
            html`<div>${loading(
              () => html`<p class="h1">${hv1()}</p>`,
              () => html`<span class="hf1">never-shown</span>`,
            )}</div>`,
          { tail: 'hidden' },
        ) as Node,
    );
    expect(hiddenHost.querySelector('.hf1')).toBeNull();
    h1.resolve('shown');
    await flush();
    expect(hiddenHost.querySelector('.h1')!.textContent).toBe('shown');
  });

  it('unblocks later siblings when an earlier sibling rejects into errorBoundary', async () => {
    const a = deferred<string>();
    const b = deferred<string>();
    const va = asyncCompute(() => a.promise);
    const vb = asyncCompute(() => b.promise);

    const host = render(
      () =>
        errorBoundary(
          () =>
            reveal(
              () =>
                html`<div>${loading(
                  () => html`<p class="a">${va()}</p>`,
                  () => html`<span class="fa">wait-a</span>`,
                )}${loading(
                  () => html`<p class="b">${vb()}</p>`,
                  () => html`<span class="fb">wait-b</span>`,
                )}</div>`,
            ),
          (err) => html`<p class="eb">${(err as Error).message}</p>`,
        ) as Node,
    );

    b.resolve('B-ready');
    await flush();
    expect(host.querySelector('.b')).toBeNull();

    a.reject(new Error('a-failed'));
    await flush();
    expect(host.querySelector('.eb')!.textContent).toBe('a-failed');
  });

  it('unblocks sibling coordination when a sibling errors independently via console.error', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const a = deferred<string>();
    const b = deferred<string>();
    const va = asyncCompute(() => a.promise);
    const vb = asyncCompute(() => b.promise);

    const host = render(
      () =>
        reveal(
          () =>
            html`<div>${loading(
              () => html`<p class="a">${va()}</p>`,
              () => html`<span class="fa">wait-a</span>`,
            )}${loading(
              () => html`<p class="b">${vb()}</p>`,
              () => html`<span class="fb">wait-b</span>`,
            )}</div>`,
        ) as Node,
    );

    b.resolve('B-ready');
    await flush();
    expect(host.querySelector('.b')).toBeNull();

    a.reject(new Error('isolated-boom'));
    await flush();
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.b')!.textContent).toBe('B-ready');
  });

  it('disposes staged owners cleanly if outer owner tears down before reveal and keeps nested loading() independent', async () => {
    const slow = deferred<string>();
    const fast = deferred<string>();
    const inner = deferred<string>();
    const vSlow = asyncCompute(() => slow.promise);
    const vFast = asyncCompute(() => fast.promise);
    const vInner = asyncCompute(() => inner.promise);

    let stagedDisposed = 0;
    const host = document.createElement('div');
    const handle = mount(
      () =>
        reveal(
          () =>
            html`<div>${loading(
              () => html`<span class="s">${vSlow()}</span>`,
              () => html`<em>w1</em>`,
            )}${loading(
              () => {
                onDispose(() => stagedDisposed++);
                return html`<span class="f">${vFast()}</span>${loading(
                  () => html`<b>${vInner()}</b>`,
                  () => html`<u>inner-wait</u>`,
                )}`;
              },
              () => html`<em>w2</em>`,
            )}</div>`,
        ) as Node,
      host,
    );

    fast.resolve('fast-ok');
    await flush();
    expect(host.querySelector('.f')).toBeNull();
    // 1 from the initial aborted pending attempt; staged attempt stays alive until reveal or unmount.
    expect(stagedDisposed).toBe(1);

    handle.unmount();
    expect(stagedDisposed).toBe(2);
    slow.resolve('late');
    inner.resolve('late-inner');
    await flush();
    expect(host.innerHTML).toBe('');
  });
});
