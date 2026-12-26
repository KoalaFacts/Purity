// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { hydrate, mount, onDestroy, onDispose, state, watch } from '@purityjs/core';
import { flattenValue, renderCompiledTemplateAot, swapSlot } from '@purityjs/core/runtime';
import { safeUrl, template, writeText } from '@purityjs/core/csr-runtime';
import { markSSRHtml, valueToHtml } from '@purityjs/ssr/runtime';
import { purity, type PurityPluginOptions } from '../src/index.ts';

const disposers: Array<() => void> = [];
afterEach(() => {
  while (disposers.length) disposers.pop()!();
  document.body.replaceChildren();
});

const source =
  "import { html } from '@purityjs/core/jit'; export const make = (value) => html`<section><p>${value}</p></section>`;";

function compile(code = source, options?: PurityPluginOptions) {
  const result = purity(options).transform(code, 'consumer.ts');
  if (!result) throw new Error('Expected compiled output');
  return result.code;
}

function textSlot(getter: string) {
  return (
    "import { html } from '@purityjs/core/jit'; export const make = (value) => html`<p>${" +
    getter +
    '}</p>`;'
  );
}

function moduleBody(compiled: string) {
  return compiled.replace(/^\s*import .+$/gm, '').replace(/\bexport /g, '');
}

function execute(code: string): (...values: any[]) => Node {
  const body = moduleBody(compile(code));
  return new Function(
    '__purity_watch__',
    '__purity_tx__',
    '__purity_fl__',
    '__purity_sw__',
    '__purity_url__',
    '__purity_tmpl__',
    `${body}\nreturn make;`,
  )(watch, writeText, flattenValue, swapSlot, safeUrl, template);
}

function executeHydratable(code: string): (...values: any[]) => Node {
  const body = moduleBody(compile(code, { hydratable: true }));
  return new Function(
    '__purity_renderCompiled__',
    '__purity_fl__',
    '__purity_sw__',
    '__purity_url__',
    '__purity_tmpl__',
    `${body}\nreturn make;`,
  )(renderCompiledTemplateAot, flattenValue, swapSlot, safeUrl, template);
}

function render(view: () => Node) {
  const host = document.createElement('main');
  document.body.append(host);
  disposers.push(mount(view, host).unmount);
  return host;
}

describe('client-first AOT build contract', () => {
  it('does not import reactive watchers for static or event-only templates', () => {
    const staticSource =
      "import { html } from '@purityjs/core/jit'; export const make = () => html`<p>Hello</p>`;";
    const eventSource =
      "import { html } from '@purityjs/core/jit'; export const make = (handler) => html`<button @click=${handler}>Go</button>`;";
    expect(compile(staticSource)).not.toContain('watchEffectInternal as __purity_watch__');
    expect(compile(eventSource)).not.toContain('watchEffectInternal as __purity_watch__');
    expect(compile(staticSource)).not.toContain("from '@purityjs/core/csr-runtime'");
    expect(compile(eventSource)).not.toContain("from '@purityjs/core/csr-runtime'");
    let clicks = 0;
    const button = execute(eventSource)(() => clicks++) as HTMLButtonElement;
    button.click();
    expect(clicks).toBe(1);
  });

  it('eliminates constant slots and returns independent single-root elements', () => {
    const code =
      "import { html } from '@purityjs/core/jit'; export const make = () => html`<div class=${'row-' + 2} title=${() => '<&\"'}><b>${() => 6 * 7}</b><i>${'<strong>&'}</i></div>`;";
    const compiled = compile(code);
    expect(compiled).not.toContain("from '@purityjs/core/csr-runtime'");
    expect(compiled).toContain('__purity_tpl_0()');
    const make = execute(code);
    const first = make() as HTMLElement;
    expect(first).toBeInstanceOf(HTMLDivElement);
    first.className = 'edited';
    first.firstChild!.textContent = 'edited';
    const second = make() as HTMLElement;
    expect(second).not.toBe(first);
    expect(second.className).toBe('row-2');
    expect(second.title).toBe('<&"');
    expect(second.textContent).toBe('42<strong>&');
    expect(second.querySelector('strong')).toBeNull();
  });

  it('eliminates a constant surrounded by text in a simple element', () => {
    const code =
      "import { html } from '@purityjs/core/jit'; export const make = () => html`<p>Hello ${() => 'world'}!</p>`;";
    expect(compile(code)).not.toContain("from '@purityjs/core/csr-runtime'");
    const paragraph = execute(code)();
    expect(paragraph).toBeInstanceOf(HTMLParagraphElement);
    expect(paragraph.textContent).toBe('Hello world!');
  });

  it.each([
    '() => value() * 2',
    '() => "n=" + value()',
    '() => value() === 1',
    '() => !value()',
    '() => `value=${value()}`',
    '() => value() ? 1n : null',
    '() => (value() * 2 as number) satisfies number',
    '() => (value() + 1)!',
  ])('omits the node swapper for scalar text from %s', (getter) => {
    const code = textSlot(getter);
    const output = compile(code);
    expect(output).toContain('watchEffectInternal as __purity_watch__');
    expect(output).not.toContain('__purity_sw__');
    expect(compile(code, { hydratable: true })).toContain('swapSlot as __purity_sw__');
  });

  it.each([
    '() => value()',
    '() => value() as string',
    '() => String(value())',
    '() => value() ? 1 : other()',
    '() => value() && other()',
    '() => value() ?? 0',
    '() => tag`value=${value()}`',
    '() => /pattern/',
    'async () => value() + 1',
    'function* () { yield 1 }',
  ])('retains general slot handling for %s', (getter) => {
    expect(compile(textSlot(getter))).toContain('swapSlot as __purity_sw__');
  });

  it('keeps parser-created placeholders, raw content and attributes on their existing paths', () => {
    const code =
      "import { html } from '@purityjs/core/jit'; export const make = (n) => html`<div title=${() => n() + 1}><b>${() => n() * 2}</b><textarea>${() => n() - 1}</textarea></div>`;";
    const output = compile(code);
    expect(output).not.toContain('writeText as');
    expect(output).toContain('swapSlot as');
    expect(output).toContain('flattenValue as');
    const make = execute(code);
    const host = render(() => make(() => 3));
    expect(host.querySelector('div')!.title).toBe('4');
    expect(host.querySelector('b')!.textContent).toBe('6');
    expect(host.querySelector('textarea')!.value).toBe('2');
  });

  it('keeps dynamic interpolation text inert even with a shadowed String binding', () => {
    const make = execute(
      "const String = () => 'shadow';\n" + textSlot('() => `<b>${value()}</b>`'),
    );
    const host = render(() => make(() => 'item'));
    expect(host.textContent).toBe('<b>item</b>');
    expect(host.querySelector('b')).toBeNull();
  });

  it('updates primitive slots in order and skips equal writes on shared invalidation', async () => {
    const code =
      "import { html } from '@purityjs/core/jit'; export const make = (read) => html`<p>${() => read(1) % 2}${() => read(2) === 3}${() => read(3) ? null : 0n}</p>`;";
    expect(compile(code)).not.toContain('__purity_sw__');
    const make = execute(code);
    const value = state(1);
    const read = vi.fn((_slot: number) => value());
    const host = render(() => make(read));
    const paragraph = host.firstElementChild!;
    const [first, second, third] = paragraph.childNodes;
    expect(paragraph.textContent).toBe('1');
    const writes: Node[] = [];
    const observer = new MutationObserver((records) =>
      writes.push(...records.map((r) => r.target)),
    );
    observer.observe(paragraph, { characterData: true, subtree: true });
    try {
      value(3);
      await Promise.resolve();
      expect(paragraph.textContent).toBe('1true');
      expect(writes.concat(observer.takeRecords().map((r) => r.target))).toEqual([second]);
      expect(read.mock.calls).toEqual([[1], [2], [3], [1], [2], [3]]);
      first.nodeValue = 'edited';
      value(5);
      await Promise.resolve();
      expect(paragraph.textContent).toBe('1');
      value(0);
      await Promise.resolve();
      expect(paragraph.textContent).toBe('00');
      expect(paragraph.childNodes[0]).toBe(first);
      expect(paragraph.childNodes[1]).toBe(second);
      expect(paragraph.childNodes[2]).toBe(third);
    } finally {
      observer.disconnect();
    }
  });

  it('retains node and array transitions beside direct text after constant folding', async () => {
    const code =
      "import { html } from '@purityjs/core/jit'; export const make = (n, child) => html`<p>${'label:'}${() => n() + 1}${() => child()}</p>`;";
    expect(compile(code)).toContain('swapSlot as __purity_sw__');
    const make = execute(code);
    const value = state(0);
    const node = document.createElement('b');
    node.textContent = 'bold';
    const child = state<unknown>(node);
    const host = render(() => make(value, child));
    expect(host.querySelector('b')).toBe(node);
    expect(host.textContent).toBe('label:1bold');
    value(1);
    child(['<b>', node, '!']);
    await Promise.resolve();
    expect(host.textContent).toBe('label:2<b>bold!');
    expect(host.querySelectorAll('b')).toHaveLength(1);
    child(false);
    await Promise.resolve();
    expect(host.textContent).toBe('label:2');
  });

  it('compacts mixed slots without changing call order, nested updates or events', async () => {
    const code =
      "import { html } from '@purityjs/core/jit'; export const make = (value, mark, click) => html`<button class=${'card'} title=${mark('label')} data-n=${() => 3 + 4} @click=${click}><!--${mark('ignored')}--><b>${() => 6 * 7}</b><i>${mark('body')}</i>${html`<small>${() => value()}</small>`}</button>`;";
    const compiled = compile(code);
    expect(compiled).not.toContain('3 + 4');
    expect(compiled).not.toContain('6 * 7');
    const calls: string[] = [];
    const mark = (text: string) => {
      calls.push(text);
      return text;
    };
    const make = execute(code);
    const value = state('before');
    const host = render(() => make(value, mark, () => value('after')));
    const button = host.querySelector('button')!;
    expect(button.className).toBe('card');
    expect(button.title).toBe('label');
    expect(button.dataset.n).toBe('7');
    expect(button.textContent).toBe('42bodybefore');
    button.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(button.textContent).toBe('42bodyafter');
    // An interpolation in a comment has no DOM slot, but still runs once.
    expect(calls).toEqual(['label', 'ignored', 'body']);
  });

  it('keeps an element root when only ignored expressions remain', () => {
    const make = execute(
      "import { html } from '@purityjs/core/jit'; export const make = (call) => html`<div title=${'folded'}><!--${call()}--></div>`;",
    );
    const call = vi.fn();
    const el = make(call);
    expect(call).toHaveBeenCalledTimes(1);
    expect(el).toBeInstanceOf(HTMLDivElement);
    expect((el as HTMLElement).title).toBe('folded');
  });

  it('preserves reflected ARIA writes in source order', () => {
    const make = execute(
      "import { html } from '@purityjs/core/jit'; export const make = (label) => html`<div .ariaLabel=${label} aria-label=${() => 'last'}></div>`;",
    );
    const host = render(() => make(() => 'first'));
    expect(host.firstElementChild!.getAttribute('aria-label')).toBe('last');
  });

  it('does not evaluate application calls when folding sibling literals', () => {
    const read = vi.fn(() => 'runtime');
    vi.stubGlobal('readLabel', read);
    try {
      const make = execute(
        "import { html } from '@purityjs/core/jit'; export const make = () => html`<p class=${'row'}>${() => globalThis.readLabel()}</p>`;",
      );
      expect(read).not.toHaveBeenCalled();
      expect(render(() => make()).textContent).toBe('runtime');
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves write order when a property and a constant attribute target the same class', async () => {
    const code =
      "import { html } from '@purityjs/core/jit'; export const make = (value) => html`<div .className=${value} class=${() => 'last'}>${'text'}</div>`;";
    const value = state('first');
    const make = execute(code);
    const host = render(() => make(value));
    expect(host.firstElementChild!.className).toBe('last');
    value('changed');
    await Promise.resolve();
    expect(host.firstElementChild!.className).toBe('changed');
  });

  it.each([
    '<style>${() => "p{color:red}"}</style>',
    '<textarea>${() => "value"}</textarea>',
    '<select><option>${() => "value"}</option></select>',
    '<div><p id="a" id="b">${"value"}</p></div>',
    '<section><b>${"safe"}</b><template>inner</template></section>',
    '<x-row title=${() => "row"}></x-row>',
    '<svg><text>${() => 42}</text></svg>',
  ])('keeps the original binding for %s', (markup) => {
    const code =
      "import { html } from '@purityjs/core/jit'; export const make = () => html`" + markup + '`;';
    expect(compile(code)).toContain('watchEffectInternal as __purity_watch__');
  });

  it('retains typed property writes and URL and script checks for literal bindings', () => {
    const code =
      "import { html } from '@purityjs/core/jit'; export const make = () => html`<a title=${'go'} .payload=${() => 42} href=${'/safe'}>${'link'}</a>`;";
    expect(compile(code)).toContain('safeUrl as __purity_url__');
    const link = execute(code)() as HTMLAnchorElement & { payload: number };
    expect(link.payload).toBe(42);
    expect(link.getAttribute('href')).toBe('/safe');
    const unsafe = execute(code.replace('/safe', 'javascript:alert(1)'));
    expect(() => unsafe()).toThrow('Unsafe URL binding');
    expect(() =>
      compile(
        "import { html } from '@purityjs/core/jit'; export const make = () => html`<script>${() => 'literal'}</script>`;",
      ),
    ).toThrow('Unsafe dynamic binding in <script>');
  });

  it('preserves server markers and hydrates the corresponding constant slot', () => {
    const code =
      "import { html } from '@purityjs/core/jit'; export const make = () => html`<p>${() => 6 * 7}</p>`;";
    const server = purity().transform(code, 'consumer.ts', { ssr: true });
    if (!server) throw new Error('Expected server output');
    const html = valueToHtml(
      new Function(
        '__purity_ssr_mark__',
        '__purity_ssr_toHtml__',
        `${moduleBody(server.code)}\nreturn make();`,
      )(markSSRHtml, valueToHtml),
    );
    expect(html).toBe('<p><!--[-->42<!--]--></p>');
    const make = executeHydratable(code);
    const host = document.createElement('main');
    host.innerHTML = html;
    const paragraph = host.firstElementChild!;
    const text = paragraph.childNodes[1];
    document.body.append(host);
    disposers.push(hydrate(host, () => make()).unmount);
    expect(host.firstElementChild).toBe(paragraph);
    expect(paragraph.childNodes[1]).toBe(text);
    expect(paragraph.textContent).toBe('42');
  });

  it('retains watch for reactive templates alongside a static template', async () => {
    const code =
      "import { html } from '@purityjs/core/jit'; export const make = (value) => html`<section>${html`<span>Static</span>`}<p>${() => value()}</p></section>`;";
    const compiled = compile(code);
    expect(compiled).toContain('watchEffectInternal as __purity_watch__');
    const value = state('before');
    const make = execute(code);
    const root = render(() => make(value));
    expect(root.textContent).toBe('Staticbefore');
    value('after');
    await Promise.resolve();
    expect(root.textContent).toBe('Staticafter');
  });

  it('links lazy template and URL helpers from the client runtime', () => {
    const code = compile(
      "import { html } from '@purityjs/core/jit'; export const make = (url) => html`<a href=${url}><span>go</span></a>`;",
    );
    expect(code).toContain("from '@purityjs/core/csr-runtime'");
    expect(code).toContain('template as __purity_tmpl__');
    expect(code).toContain('safeUrl as __purity_url__');
    expect(code).toContain('__purity_tmpl__(');
    expect(code).toContain('__purity_url__(');
  });

  it('default client output omits hydration walkers and mode selection', () => {
    const code = compile();
    expect(code).not.toContain('_hydrate');
    expect(code).not.toContain('renderCompiledTemplate');
    expect(code).toContain('watchEffectInternal as __purity_watch__');
    expect(code).toContain('__purity_tpl_0([(value)], __purity_watch__)');
  });

  it('generates hydration only when explicitly requested', () => {
    const code = compile(source, { hydratable: true } as PurityPluginOptions);
    expect(code).toContain('_hydrate');
    expect(code).toContain('renderCompiledTemplate');
    expect(code).not.toContain('watchEffectInternal as __purity_watch__');
  });

  it('uses the specialized renderer for hydratable generated templates', () => {
    const code = compile(source, { hydratable: true });
    expect(code).toContain('renderCompiledTemplateAot as __purity_renderCompiled__');
  });

  it('shares hydration slot handling only when the module uses multiple slots', () => {
    const single = compile(source, { hydratable: true });
    expect(single).not.toContain('__purity_hslot__');
    const two = compile(
      "import { html } from '@purityjs/core/jit'; export const make = (a,b) => html`<p>${a}</p><p>${b}</p>`;",
      { hydratable: true },
    );
    expect(two).toContain('__purity_hslot__');
    expect(two.match(/function __purity_hslot__/g)).toHaveLength(1);
    const acrossTemplates = compile(
      "import { html } from '@purityjs/core/jit'; const __purity_hslot__ = 1; export const make = (a,b) => [html`<p>${a}</p>`, html`<p>${b}</p>`];",
      { hydratable: true },
    );
    expect(acrossTemplates.match(/function __purity0_hslot__/g)).toHaveLength(1);
    expect(acrossTemplates).not.toContain(' as __purity0_hslot__');
  });

  it('defaults to strict AOT instead of silently retaining a malformed template', () => {
    expect(() =>
      compile(
        "import { html } from '@purityjs/core/jit'; export const make = () => html`<p>broken;",
      ),
    ).toThrow(/strictAot/);
  });

  it('allows an intentional runtime fallback only with strictAot false', () => {
    const plugin = purity({ strictAot: false });
    expect(() =>
      plugin.transform(
        "import { html } from '@purityjs/core/jit'; const view = html`<p>broken;",
        'broken.ts',
      ),
    ).not.toThrow();
  });

  it('removes walkers from all nested client templates', () => {
    const code = compile(
      "import { html } from '@purityjs/core/jit'; export const make = (value) => html`<section>${[html`<p>${value}</p>`, html`<span>tail</span>`]}</section>`;",
    );
    expect(code).not.toContain('_hydrate');
    expect(code).not.toContain('renderCompiledTemplate');
    expect((code.match(/const __purity_tpl_/g) ?? []).length).toBe(3);
  });

  it('keeps injected watch names collision-safe', () => {
    const code = compile(
      "import { html } from '@purityjs/core/jit'; const __purity_watch__ = 'user'; export const make = () => html`<p>${__purity_watch__}</p>`;",
    );
    expect(code).toContain('watchEffectInternal as __purity0_watch__');
    expect(code).toContain('[(__purity_watch__)], __purity0_watch__)');
  });

  it('runs nested reactive DOM and events without runtime code generation', async () => {
    const make = execute(
      "import { html } from '@purityjs/core/jit'; export const make = (value, click) => html`<section>${[html`<button @click=${click}>${value}</button>`, html`<span>tail</span>`]}</section>`;",
    );
    const count = state(1);
    const originalFunction = globalThis.Function;
    let host: HTMLElement;
    try {
      globalThis.Function = (() => {
        throw new Error('Unexpected runtime code generation');
      }) as unknown as FunctionConstructor;
      host = render(() => make(count, () => count((n) => n + 1)));
      expect(host.querySelector('button')!.textContent).toBe('1');
      host.querySelector('button')!.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(host.querySelector('button')!.textContent).toBe('2');
      expect(host.querySelector('span')!.textContent).toBe('tail');
    } finally {
      globalThis.Function = originalFunction;
    }
  });

  it('keeps two-way form binding and owner disposal', async () => {
    const make = execute(
      "import { html } from '@purityjs/core/jit'; export const make = (value, text) => html`<section><input ::value=${value} /><p>${text}</p></section>`;",
    );
    const value = state('Ada');
    let reads = 0;
    const host = render(() =>
      make(value, () => {
        reads++;
        return value();
      }),
    );
    const input = host.querySelector('input')!;
    expect(input.value).toBe('Ada');
    input.value = 'Grace';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    expect(value()).toBe('Grace');
    expect(host.querySelector('p')!.textContent).toBe('Grace');
    value('Lin');
    await Promise.resolve();
    await Promise.resolve();
    expect(input.value).toBe('Lin');
    disposers.pop()!();
    const before = reads;
    value('After disposal');
    await Promise.resolve();
    await Promise.resolve();
    expect(reads).toBe(before);
    expect(host.childNodes.length).toBe(0);
  });

  it.each(['javascript:alert(1)', 'vbscript:msgbox(1)', 'data:text/html,<script></script>'])(
    'retains URL safety for %s',
    (url) => {
      const make = execute(
        "import { html } from '@purityjs/core/jit'; export const make = (url) => html`<a href=${url}>go</a>`;",
      );
      expect(() => make(url)).toThrow('Unsafe URL binding');
    },
  );

  it('coerces URL values once and creates independent instances', () => {
    const make = execute(
      "import { html } from '@purityjs/core/jit'; export const make = (url) => html`<a href=${url}>go</a>`;",
    );
    let calls = 0;
    const url = {
      toString() {
        calls++;
        return calls === 1 ? '/safe' : 'javascript:alert(1)';
      },
    };
    const first = make(url) as HTMLElement;
    const second = make('/other') as HTMLElement;
    expect(first.getAttribute('href')).toBe('/safe');
    expect(second.getAttribute('href')).toBe('/other');
    expect(first).not.toBe(second);
    expect(calls).toBe(1);
  });

  it('rejects client-only output passed to hydrate without replacing SSR DOM', async () => {
    const make = execute(
      "import { html } from '@purityjs/core/jit'; export const make = (value) => html`<section><input /><p>${value}</p></section>`;",
    );
    const host = document.createElement('main');
    host.innerHTML = '<section><input value="server" /><p>server</p></section>';
    document.body.append(host);
    const original = host.firstElementChild;
    const input = host.querySelector('input')!;
    input.value = 'unsaved';
    input.focus();

    const signal = state('client');
    let reads = 0;
    let disposed = 0;
    let destroyed = 0;
    expect(() =>
      hydrate(host, () => {
        onDispose(() => disposed++);
        onDestroy(() => destroyed++);
        watch(() => {
          signal();
          reads++;
        });
        return make(signal);
      }),
    ).toThrow('purity({ hydratable: true })');

    expect(host.firstElementChild).toBe(original);
    expect(host.querySelector('input')).toBe(input);
    expect(input.value).toBe('unsaved');
    expect(document.activeElement).toBe(input);
    expect(disposed).toBe(1);
    expect(destroyed).toBe(0);
    signal('later');
    await Promise.resolve();
    await Promise.resolve();
    expect(reads).toBe(1);
  });

  it('adopts existing SSR nodes with explicitly hydratable compiled output', () => {
    const make = executeHydratable(
      "import { html } from '@purityjs/core/jit'; export const make = () => html`<section><p>server</p></section>`;",
    );
    const host = document.createElement('main');
    host.innerHTML = '<section><p>server</p></section>';
    document.body.append(host);
    const original = host.firstElementChild;
    disposers.push(hydrate(host, () => make()).unmount);
    expect(host.firstElementChild).toBe(original);
    expect(host.querySelector('p')!.textContent).toBe('server');
  });

  it('adopts and updates multiple shared hydration slots', async () => {
    const make = executeHydratable(
      "import { html } from '@purityjs/core/jit'; export const make = (a,b) => html`<section><p>${a}</p><p>${b}</p></section>`;",
    );
    const host = document.createElement('main');
    host.innerHTML = '<section><p><!--[-->first<!--]--></p><p><!--[-->second<!--]--></p></section>';
    const paragraphs = [...host.querySelectorAll('p')];
    const first = paragraphs[0].childNodes[1];
    const second = paragraphs[1].childNodes[1];
    const a = state('first');
    const b = state('second');
    document.body.append(host);
    disposers.push(hydrate(host, () => make(a, b)).unmount);
    expect(paragraphs[0].childNodes[1]).toBe(first);
    expect(paragraphs[1].childNodes[1]).toBe(second);
    a('updated');
    b('changed');
    await Promise.resolve();
    await Promise.resolve();
    expect(paragraphs.map((p) => p.textContent)).toEqual(['updated', 'changed']);
  });

  it.each([false, true])('preserves explicit server output with hydratable=%s', (hydratable) => {
    const plugin = purity({ hydratable } as PurityPluginOptions);
    const result = plugin.transform(source, 'consumer.ts', { ssr: true });
    expect(result?.code).toContain("from '@purityjs/ssr/runtime'");
    expect(result?.code).not.toContain('document.createElement');
    expect(result?.code).not.toContain('watchEffectInternal as __purity_watch__');
  });
});
