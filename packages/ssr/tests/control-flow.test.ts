import { eachSSR, listSSR, matchSSR, whenSSR } from '@purityjs/ssr/runtime';
import { state } from '@purityjs/core';
import { asyncCompute } from '@purityjs/core/async';
import { errorBoundary } from '@purityjs/core/boundary';
import { loading } from '@purityjs/core/loading';
import { describe, expect, it } from 'vite-plus/test';
import { html, renderToString } from '../src/index.ts';

describe('whenSSR + html', () => {
  it('renders the then branch', async () => {
    const ok = state(true);
    const out = await renderToString(
      () =>
        html`<div>
          ${whenSSR(
            () => ok(),
            () => html`<p>yes</p>`,
          )}
        </div>`,
    );
    expect(out).toBe('<div><!--[--><!--m:true--><p>yes</p><!--/m--><!--]--></div>');
  });

  it('renders the else branch', async () => {
    const ok = state(false);
    const out = await renderToString(
      () =>
        html`<div>
          ${whenSSR(
            () => ok(),
            () => html`<p>yes</p>`,
            () => html`<p>no</p>`,
          )}
        </div>`,
    );
    expect(out).toBe('<div><!--[--><!--m:false--><p>no</p><!--/m--><!--]--></div>');
  });
});

describe('matchSSR + html', () => {
  it('renders the matching case', async () => {
    const status = state<'loading' | 'ready' | 'error'>('ready');
    const out = await renderToString(
      () =>
        html`<section>
          ${matchSSR(() => status(), {
            loading: () => html`<p>...</p>`,
            ready: () => html`<p>OK</p>`,
            error: () => html`<p>!</p>`,
          })}
        </section>`,
    );
    expect(out).toBe('<section><!--[--><!--m:ready--><p>OK</p><!--/m--><!--]--></section>');
  });

  it('falls through to fallback', async () => {
    const out = await renderToString(
      () =>
        html`<section>
          ${matchSSR(
            () => 'unknown' as string,
            { a: () => html`<p>A</p>` },
            () => html`<p>fallback</p>`,
          )}
        </section>`,
    );
    expect(out).toBe('<section><!--[--><!--m:unknown--><p>fallback</p><!--/m--><!--]--></section>');
  });
});

describe('eachSSR + html', () => {
  it('renders a list of items', async () => {
    const items = state(['a', 'b', 'c']);
    const out = await renderToString(
      () =>
        html`<ul>
          ${eachSSR(
            () => items(),
            (item) => html`<li>${() => item()}</li>`,
          )}
        </ul>`,
    );
    expect(out).toBe(
      '<ul><!--[--><!--e-->' +
        '<!--er:a--><li><!--[-->a<!--]--></li><!--/er-->' +
        '<!--er:b--><li><!--[-->b<!--]--></li><!--/er-->' +
        '<!--er:c--><li><!--[-->c<!--]--></li><!--/er-->' +
        '<!--/e--><!--]--></ul>',
    );
  });

  it('passes the current position as the third argument (SV2-008)', async () => {
    const out = await renderToString(
      () =>
        html`<ol>
          ${eachSSR(
            () => ['x', 'x', 'y'],
            (item, _index, position) => html`<li>${() => `${position()}:${item()}`}</li>`,
            (item) => item,
          )}
        </ol>`,
    );
    // Duplicate key 'x' renders once; 'y' is the second rendered row but its
    // position is its index in the source list, matching the client.
    expect(out).toContain('<li><!--[-->0:x<!--]--></li>');
    expect(out).toContain('<li><!--[-->2:y<!--]--></li>');
  });

  it('renders an empty list', async () => {
    const out = await renderToString(
      () =>
        html`<ul>
          ${eachSSR(
            () => [],
            (item) => html`<li>${() => item()}</li>`,
          )}
        </ul>`,
    );
    expect(out).toBe('<ul><!--[--><!--e--><!--/e--><!--]--></ul>');
  });

  it('renders objects with multiple bindings per row', async () => {
    interface Todo {
      id: number;
      text: string;
      done: boolean;
    }
    const todos = state<Todo[]>([
      { id: 1, text: 'Write tests', done: true },
      { id: 2, text: 'Ship SSR', done: false },
    ]);
    const out = await renderToString(
      () =>
        html`<ul>
          ${eachSSR(
            () => todos(),
            (todo) =>
              html`<li class=${() => (todo().done ? 'done' : '')}>${() => todo().text}</li>`,
            (todo) => todo.id,
          )}
        </ul>`,
    );
    expect(out).toContain('<li class="done"><!--[-->Write tests<!--]--></li>');
    // Empty-string dynamic attr renders as the bare-name boolean form —
    // semantically equivalent to `class=""` for the `class` attribute.
    expect(out).toContain('<li class><!--[-->Ship SSR<!--]--></li>');
  });
});

describe('listSSR + html', () => {
  it('renders a flat list', async () => {
    const out = await renderToString(
      () =>
        html`<ul>
          ${listSSR('li', ['x', 'y'], (s) => s)}
        </ul>`,
    );
    expect(out).toBe('<ul><!--[--><!--l--><li>x</li><li>y</li><!--/l--><!--]--></ul>');
  });

  it('escapes content and attributes', async () => {
    const out = await renderToString(
      () =>
        html`<ul>
          ${listSSR('li', [{ name: '<x>', cls: 'a"b' }], {
            text: (item) => item.name,
            class: (item) => item.cls,
          })}
        </ul>`,
    );
    expect(out).toContain('<li class="a&quot;b">&lt;x&gt;</li>');
  });
});

describe('errorBoundary() on the server', () => {
  it('renders the view when it does not throw', async () => {
    const out = await renderToString(
      () =>
        html`<div>${errorBoundary(
          () => html`<p>ok</p>`,
          () => html`<p>failed</p>`,
        )}</div>`,
    );
    expect(out).toBe('<div><!--[--><!--eb:v--><p>ok</p><!--/eb--><!--]--></div>');
  });

  it('renders the fallback on a synchronous throw', async () => {
    const out = await renderToString(
      () =>
        html`<div>${errorBoundary(
          () => {
            throw new Error('server view');
          },
          (error) => html`<p>${(error as Error).message}</p>`,
        )}</div>`,
    );
    expect(out).toBe(
      '<div><!--[--><!--eb:f--><p><!--[-->server view<!--]--></p><!--/eb--><!--]--></div>',
    );
  });

  it('escalates a throwing fallback to an outer errorBoundary()', async () => {
    const out = await renderToString(
      () =>
        html`<div>${errorBoundary(
          () =>
            errorBoundary(
              () => {
                throw new Error('inner view');
              },
              () => {
                throw new Error('inner fallback');
              },
            ),
          (error) => html`<p>${(error as Error).message}</p>`,
        )}</div>`,
    );
    expect(out).toBe(
      '<div><!--[--><!--eb:f--><p><!--[-->inner fallback<!--]--></p><!--/eb--><!--]--></div>',
    );
  });
});

describe('loading() on the server', () => {
  it('renders the view when nothing is pending', async () => {
    const out = await renderToString(
      () =>
        html`<div>${loading(
          () => html`<p>ready</p>`,
          () => html`<p>wait</p>`,
        )}</div>`,
    );
    expect(out).toBe('<div><!--[--><!--ld:v--><p>ready</p><!--/ld--><!--]--></div>');
  });

  it('renders the fallback for an unresolved async read and rethrows other errors', async () => {
    const value = asyncCompute(() => new Promise<string>(() => {}));
    const out = await renderToString(
      () =>
        html`<div>${loading(
          () => html`<p>${value()}</p>`,
          () => html`<p>wait</p>`,
        )}</div>`,
    );
    expect(out).toBe('<div><!--[--><!--ld:f--><p>wait</p><!--/ld--><!--]--></div>');
    value.dispose();
    await expect(
      renderToString(
        () =>
          html`<div>${loading(
            () => {
              throw new Error('server view');
            },
            () => html`<p>wait</p>`,
          )}</div>`,
      ),
    ).rejects.toThrow('server view');
  });
});
