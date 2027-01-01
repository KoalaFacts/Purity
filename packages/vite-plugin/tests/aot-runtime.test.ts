// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';
import { each, hydrate, list, mount, state, when } from '@purityjs/core';
import { elementEach, fixedEach, stableEach, virtualEach } from '@purityjs/core/virtual';
import { addDisposer, compute } from '@purityjs/signals';
import {
  enterHydration,
  exitHydration,
  flattenValue,
  swapSlot,
  inflateDeferred,
  isDeferred,
  renderCompiledTemplateAot,
} from '@purityjs/core/runtime';
import * as ssrRuntime from '@purityjs/ssr/runtime';
import {
  safeUrl,
  template,
  untracked,
  watchEffectInternal,
  writeText,
} from '@purityjs/core/csr-runtime';
import { purity } from '../src/index.ts';

describe('AOT output runs correctly under jsdom', () => {
  const plugin = purity({ hydratable: true, strictAot: true });

  it('hydrates nested template arrays without runtime code generation or changing property data', async () => {
    const { make } = evalAot(
      "import { html } from '@purityjs/core/jit';\nconst make = (label, click, payload) => html`<main>${[html`<section .payload=${payload}><header>Summary</header><div>${[html`<button @click=${click}>${label}</button>`, html`<span>source</span>`]}</div></section>`]}</main>`;",
    );
    const root = document.createElement('div');
    root.innerHTML =
      '<main><!--[--><section><header>Summary</header><div><button>one</button><span>source</span></div></section><!--]--></main>';
    const label = state('one'),
      payload = [['x']];
    let clicks = 0;
    const originalFunction = globalThis.Function;
    try {
      globalThis.Function = (() => {
        throw new Error('runtime code generation during nested AOT hydration');
      }) as unknown as FunctionConstructor;
      enterHydration();
      let deferred: unknown;
      try {
        deferred = make(label, () => clicks++, payload);
      } finally {
        exitHydration();
      }
      inflateDeferred(deferred as Parameters<typeof inflateDeferred>[0], root);
    } finally {
      globalThis.Function = originalFunction;
    }
    expect(root.querySelectorAll('button')).toHaveLength(1);
    expect(root.textContent).toBe('Summaryonesource');
    expect((root.querySelector('section') as HTMLElement & { payload: unknown }).payload).toBe(
      payload,
    );
    root.querySelector('button')!.click();
    expect(clicks).toBe(1);
    label('two');
    await vi.waitFor(() => expect(root.querySelector('button')?.textContent).toBe('two'));
  });

  function evalAot(userCode: string, compiler = plugin): { make: (...args: any[]) => Node } {
    const result = compiler.transform(userCode, 'app.ts');
    if (!result) throw new Error('plugin returned null');
    // Strip top-level imports; expose the user-code body as a function we can call.
    const body = result.code
      .replace(/^\s*import .+$/gm, '')
      .replace(/^export /gm, '')
      .trim();
    const fn = new Function(
      '__purity_renderCompiled__',
      '__purity_fl__',
      '__purity_sw__',
      '__purity_url__',
      '__purity_tmpl__',
      '__purity_watch__',
      '__purity_tx__',
      '__purity_untracked__',
      '__purity_window__',
      '__purity_fixed__',
      '__purity_stable__',
      '__purity_element__',
      'compute',
      'each',
      'virtualEach',
      'list',
      'state',
      'document',
      'when',
      `${body}\nreturn make;`,
    );
    return {
      make: fn(
        renderCompiledTemplateAot,
        flattenValue,
        swapSlot,
        safeUrl,
        template,
        watchEffectInternal,
        writeText,
        untracked,
        virtualEach,
        fixedEach,
        stableEach,
        elementEach,
        compute,
        each,
        virtualEach,
        list,
        state,
        globalThis.document,
        when,
      ),
    };
  }

  const windowCompiler = purity({ windowedEach: true, incrementalFilter: false });
  function stableSource(row: string) {
    return [
      "import { each, state, compute } from '@purityjs/core';",
      "import { html } from '@purityjs/core/jit';",
      'const make = (expose, read, click) => {',
      'const rows = Object.freeze(Array.from({length: 5}, (_, id) => Object.freeze({id, stage: state(1)})));',
      'const first = state(0), chosen = state(0);',
      'const matches = compute(() => Object.freeze(rows.filter(r => r.id >= first())));',
      'expose(rows, first, chosen);',
      'return html`<div style="height:320px;overflow:auto" data-purity-window>${each(matches,',
      '(item, index, position) => html`<div style="height:32px" data-id=${() => String(item().id)} ' +
        row +
        '</div>`, r => r.id)}</div>`;',
      '};',
    ].join('\n');
  }

  it.each([false, true])(
    'fills frozen display rows on mount and after filtering (cloned %s)',
    async (clone) => {
      const contents =
        '${() => item().label}|${() => item().id}|${() => item().flag}|${() => item().empty}|${() => String(item().flag)}';
      const source = stableSource(
        'title=${() => item().label}>' + (clone ? '<span>' + contents + '</span>' : contents),
      ).replace('stage: state(1)', 'label: `<b>${id}</b>`, flag: id === 1, empty: null');
      const code = windowCompiler.transform(source, 'app.ts')!.code;
      expect(code).toContain('__purity_elements__)');
      expect(code).not.toContain('__purity_watch__');
      const { make } = evalAot(source, windowCompiler);
      const expose = vi.fn();
      const host = document.createElement('main');
      const app = mount(() => make(expose), host);
      const [[, first]] = expose.mock.calls;
      const row = (n: number) => host.querySelector<HTMLElement>('[data-id="' + n + '"]');
      try {
        const [zero, one] = [row(0)!, row(1)!];
        expect(zero.title).toBe('<b>0</b>');
        expect(zero.textContent).toBe('<b>0</b>|0|||false');
        expect(one.textContent).toBe('<b>1</b>|1|true||true');
        expect(host.querySelector('b')).toBeNull();
        first(1);
        await vi.waitFor(() => expect(row(0)).toBeNull());
        expect(row(1)).toBe(one);
        first(0);
        await vi.waitFor(() => expect(row(0)?.textContent).toBe(zero.textContent));
        expect(row(0)).not.toBe(zero);
        expect(row(1)).toBe(one);
      } finally {
        app.unmount();
      }
      expect(host.childNodes).toHaveLength(0);
    },
  );

  it.each([false, true])(
    'keeps reactive coercion in the row watch (custom String %s)',
    async (custom) => {
      let source = stableSource('>${() => String(item().id)}');
      if (custom)
        source = source.replace(
          'const matches',
          'const String = id => id + "-" + chosen(); const matches',
        );
      else
        source = source
          .replace('stage: state(1)', 'label: { toString() { return id + "-" + chosen() } }')
          .replace('>${() => String(item().id)}', '>${() => item().label}');
      const code = windowCompiler.transform(source, 'app.ts')!.code;
      expect(code).toContain('__purity_slide__,1)');
      expect(code).toContain('__purity_watch__');
      const { make } = evalAot(source, windowCompiler);
      const expose = vi.fn(),
        host = document.createElement('main');
      const app = mount(() => make(expose), host);
      const [[, , chosen]] = expose.mock.calls;
      const row = host.querySelector('[data-id]')!;
      try {
        expect(row.textContent).toBe('0-0');
        chosen(2);
        await vi.waitFor(() => expect(row.textContent).toBe('0-2'));
        expect(host.querySelector('[data-id]')).toBe(row);
      } finally {
        app.unmount();
      }
      chosen(3);
      await Promise.resolve();
      expect(row.textContent).toBe('0-2');
    },
  );

  it('tracks a String replacement through a computed global key', async () => {
    const source = stableSource('>Row ${() => String(item().id)}')
      .replace(' data-id=${() => String(item().id)}', ' data-row')
      .replace(
        'const matches',
        [
          'const native = window["String"];',
          'window[`String`] = n => n === 1 ? native(n) + "-" + chosen() : native(n);',
          'const matches',
        ].join(' '),
      );
    const original = window.String;
    const { make } = evalAot(source, windowCompiler);
    const expose = vi.fn(),
      host = document.createElement('main');
    try {
      const app = mount(() => make(expose), host);
      try {
        const [[, , chosen]] = expose.mock.calls;
        const row = host.querySelectorAll('[data-row]')[1];
        expect(row.textContent).toBe('Row 1-0');
        chosen(2);
        await vi.waitFor(() => expect(row.textContent).toBe('Row 1-2'));
      } finally {
        app.unmount();
      }
    } finally {
      window.String = original;
    }
  });

  it('retains a direct record, tracks its current position and disposes its nested reads', async () => {
    const source = stableSource(
      'class=${() => chosen() === item().id ? "yes" : "no"} ' +
        'data-position=${() => position()} @click=${() => click(item(),position())}>' +
        '<span>${() => read(item().id,item().stage())}</span>${() => index}',
    );
    const code = windowCompiler.transform(source, 'app.ts')!.code;
    expect(code).toContain('__purity_slide__,2)');
    expect(code).toContain('__purity_select__(chosen,');
    expect(code).not.toMatch(/=>\s*(?:read|position)\(/);
    const { make } = evalAot(source, windowCompiler);
    const expose = vi.fn(),
      click = vi.fn(),
      read = vi.fn((id, stage) => id + '-' + stage);
    const host = document.createElement('main');
    const app = mount(() => make(expose, read, click), host);
    const [[rows, first, chosen]] = expose.mock.calls;
    const second = () => host.querySelector<HTMLElement>('[data-id="1"]')!;
    const retained = second();
    try {
      expect(retained.dataset.position).toBe('1');
      expect(retained.textContent).toBe('1-11');
      chosen(1);
      first(1);
      await vi.waitFor(() => expect(second().dataset.position).toBe('0'));
      expect(second()).toBe(retained);
      expect(retained.className).toBe('yes');
      retained.click();
      expect(click).toHaveBeenCalledWith(rows[1], 0);
      read.mockClear();
      rows[0].stage(5);
      rows[1].stage(7);
      await vi.waitFor(() => expect(retained.textContent).toBe('1-71'));
      expect(read.mock.calls).toEqual([[1, 7]]);
    } finally {
      app.unmount();
    }
    read.mockClear();
    rows[1].stage(9);
    await Promise.resolve();
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps a literal cloned row attached to its key across a clear and refill', async () => {
    const source = stableSource('><strong>Ready</strong>').replace(
      ' data-id=${() => String(item().id)}',
      '',
    );
    expect(windowCompiler.transform(source, 'app.ts')!.code).toContain('__purity_elements__)');
    const { make } = evalAot(source, windowCompiler);
    const expose = vi.fn(),
      host = document.createElement('main');
    const app = mount(() => make(expose), host);
    const [[, first]] = expose.mock.calls;
    const rows = () => host.querySelectorAll('strong');
    try {
      expect(rows()).toHaveLength(5);
      const retained = rows()[2];
      first(2);
      await vi.waitFor(() => expect(rows()).toHaveLength(3));
      expect(rows()[0]).toBe(retained);
      first(5);
      await vi.waitFor(() => expect(rows()).toHaveLength(0));
      first(0);
      await vi.waitFor(() => expect(rows()).toHaveLength(5));
      expect(rows()[2]).not.toBe(retained);
    } finally {
      app.unmount();
    }
    expect(host.childNodes).toHaveLength(0);
  });

  it('rolls back an interrupted display-only mount and can render again', () => {
    const source = stableSource('>${() => item().id}');
    expect(windowCompiler.transform(source, 'app.ts')!.code).toContain('__purity_elements__)');
    const { make } = evalAot(source, windowCompiler);
    const host = document.createElement('main');
    const create = document.createTextNode.bind(document);
    const fail = vi.spyOn(document, 'createTextNode').mockImplementation((text) => {
      if (String(text) === '2') throw Error('third text node');
      return create(text);
    });
    try {
      expect(() => mount(() => make(vi.fn()), host)).toThrow('third text node');
      expect(host.childNodes).toHaveLength(0);
    } finally {
      fail.mockRestore();
    }
    const app = mount(() => make(vi.fn()), host);
    try {
      expect(host.textContent).toBe('01234');
    } finally {
      app.unmount();
    }
  });

  it('owns cleanup from immediate row setup through filtering and unmount', async () => {
    const source = stableSource('>${read(item().id)}').replace(
      '${() => String(item().id)}',
      '"id"',
    );
    const code = windowCompiler.transform(source, 'app.ts')!.code;
    expect(code).toContain('__purity_slide__,1)');
    const { make } = evalAot(source, windowCompiler);
    const expose = vi.fn(),
      host = document.createElement('main');
    const released: number[] = [];
    const app = mount(
      () =>
        make(expose, (id: number) => {
          addDisposer(() => released.push(id));
          return String(id);
        }),
      host,
    );
    const [[, first]] = expose.mock.calls;
    try {
      expect(released).toEqual([]);
      first(2);
      await vi.waitFor(() => expect(released).toEqual([0, 1]));
      expect(host.textContent).toBe('234');
    } finally {
      app.unmount();
    }
    expect(released).toEqual([0, 1, 2, 3, 4]);
  });

  it('rolls back earlier rows and the failing watch if a direct read throws', async () => {
    const source = stableSource('>${() => read(item().id,item().stage())}');
    expect(windowCompiler.transform(source, 'app.ts')!.code).toContain('__purity_slide__,1)');
    const { make } = evalAot(source, windowCompiler);
    const expose = vi.fn(),
      read = vi.fn((id) => {
        if (id === 2) throw Error('third row');
        return id;
      });
    const host = document.createElement('main');
    expect(() => mount(() => make(expose, read), host)).toThrow('third row');
    const [[rows]] = expose.mock.calls;
    expect(host.textContent).toBe('');
    read.mockClear();
    rows[0].stage(3);
    rows[2].stage(3);
    await Promise.resolve();
    expect(read).not.toHaveBeenCalled();
  });

  const selectedClass = '${() => chosen() === item().id ? "yes" : "no"}';
  function listSource(row: string) {
    return [
      "import { each, state } from '@purityjs/core';",
      "import { html } from '@purityjs/core/jit';",
      'const chosen = state(1);',
      'const make = (rows, expose) => {',
      '  expose(chosen);',
      '  return html`<ul>${each(rows, item => { return html`' +
        row +
        '` }, ((x) => x.id) /*key*/, /*end*/ )}</ul>`;',
      '};',
    ].join('\n');
  }

  it.each([undefined, 'js', 'wasm'] as const)(
    'indexes nested keyed rows after create and adoption with %s',
    async (execution) => {
      const source = listSource('<li class=' + selectedClass + '>row</li>');
      for (const hydratable of [false, true]) {
        const compiler = purity({ execution, hydratable, strictAot: true });
        expect(compiler.transform(source, 'app.ts')!.code).toContain('__purity_select__');
        const { make } = evalAot(source, compiler);
        const host = document.createElement('div');
        if (hydratable)
          host.innerHTML =
            '<ul><!--[--><!--e--><!--er:1--><li class="yes">row</li><!--/er--><!--er:2--><li class="no">row</li><!--/er--><!--/e--><!--]--></ul>';
        const existing = host.querySelector('li');
        let reads = 0;
        const row = (id: number) => ({
          get id() {
            reads++;
            return id;
          },
        });
        const rows = state([row(1), row(2)]);
        let select!: (value: number) => void;
        const view = () =>
          make(rows, (setter: typeof select) => {
            select = setter;
          });
        const app = hydratable ? hydrate(host, view) : mount(view, host);
        const classes = () => Array.from(host.querySelectorAll('li'), (li) => li.className);
        try {
          if (hydratable) expect(host.querySelector('li')).toBe(existing);
          expect(classes()).toEqual(['yes', 'no']);
          reads = 0;
          select(2);
          await Promise.resolve();
          expect(classes()).toEqual(['no', 'yes']);
          expect(reads).toBe(0);
          rows([row(2), row(NaN)]);
          await Promise.resolve();
          select(NaN);
          await Promise.resolve();
          expect(classes()).toEqual(['no', 'no']);
          select(2);
          await Promise.resolve();
          expect(classes()).toEqual(['yes', 'no']);
        } finally {
          app.unmount();
        }
      }
    },
  );

  it.each(['local', 'row', 'key'])(
    'indexes a %s predicate without rereading row keys',
    async (kind) => {
      const local = kind === 'local';
      const byKey = kind === 'key';
      const test = local ? 'active()' : byKey ? 'active(item().id)' : 'active(item())';
      const source = listSource(
        '<li class=${() => ' +
          test +
          ' ? "yes" : "no"} aria-current=${() => ' +
          test +
          ' ? "true" : "false"}>row</li>',
      )
        .replace(
          'const make',
          local
            ? 'const make'
            : 'const active = x => chosen() === ' + (byKey ? 'x' : 'x.id') + '; const make',
        )
        .replace(
          'item => {',
          local ? 'item => { const active = () => chosen() === item().id;' : 'item => {',
        );
      for (const keyedSelection of [false, true]) {
        const compiler = purity({ keyedSelection, execution: 'js' });
        const { make } = evalAot(source, compiler);
        const host = document.createElement('div');
        let reads = 0;
        const rows = Array.from({ length: 100 }, (_, id) => ({
          get id() {
            reads++;
            return id;
          },
        }));
        let select!: (key: number) => void;
        const app = mount(
          () =>
            make(rows, (send: typeof select) => {
              select = send;
            }),
          host,
        );
        try {
          const items = host.querySelectorAll('li');
          expect(items[1].className).toBe('yes');
          reads = 0;
          select(99);
          await Promise.resolve();
          expect(host.querySelectorAll('.yes[aria-current="true"]')).toHaveLength(1);
          expect(items[99].className).toBe('yes');
          expect(items[1].getAttribute('aria-current')).toBe('false');
          if (keyedSelection) expect(reads).toBe(0);
          else expect(reads).toBeGreaterThanOrEqual(rows.length);
        } finally {
          app.unmount();
        }
      }
    },
  );

  it('keeps other uses of a local predicate reactive during adoption and key replacement', async () => {
    const source = listSource(
      '<li class=${() => active() ? "yes" : "no"}>${() => active() ? item().label : "-"}</li>',
    ).replace('item => {', 'item => { const active = () => chosen() === item().id;');
    const compiler = purity({ hydratable: true, execution: 'wasm' });
    expect(compiler.transform(source, 'app.ts')!.code).toContain('__purity_select__');
    const { make } = evalAot(source, compiler);
    const host = document.createElement('div');
    host.innerHTML =
      '<ul><!--[--><!--e--><!--er:1--><li><!--[-->A<!--]--></li><!--/er--><!--er:2--><li><!--[-->-<!--]--></li><!--/er--><!--/e--><!--]--></ul>';
    const second = host.querySelectorAll('li')[1];
    const rows = state([
      { id: 1, label: 'A' },
      { id: 2, label: 'B' },
    ]);
    let select!: (key: number) => void;
    const app = hydrate(host, () =>
      make(rows, (send: typeof select) => {
        select = send;
      }),
    );
    try {
      select(2);
      await Promise.resolve();
      expect(host.querySelector('.yes')).toBe(second);
      expect(host.textContent).toBe('-B');
      rows([{ id: 2, label: 'New' }]);
      await Promise.resolve();
      expect(host.querySelector('.yes')).toBe(second);
      expect(host.textContent).toBe('New');
    } finally {
      app.unmount();
    }
  });

  it.each([false, true])('indexes only mounted virtual rows (adopt=%s)', async (hydratable) => {
    const source = listSource('<li class=' + selectedClass + '>row</li>')
      .replace(
        'import { each, state }',
        "import { virtualEach } from '@purityjs/core/virtual';\nimport { state }",
      )
      .replace('each(rows', 'virtualEach(rows');
    const compiler = purity({ hydratable });
    expect(compiler.transform(source, 'app.ts')!.code).toContain('__purity_select__');
    const { make } = evalAot(source, compiler);
    const host = document.createElement('div');
    if (hydratable)
      host.innerHTML =
        '<ul><!--[--><!--e--><!--er:1--><li class="yes">row</li><!--/er--><!--er:2--><li class="no">row</li><!--/er--><!--/e--><!--]--></ul>';
    const first = host.querySelector('li');
    let reads = 0;
    const row = (id: number) => ({
      get id() {
        reads++;
        return id;
      },
    });
    const rows = state([row(1), row(2)]);
    let select!: (id: number) => void;
    const view = () =>
      make(rows, (setter: typeof select) => {
        select = setter;
      });
    const app = hydratable ? hydrate(host, view) : mount(view, host);
    const selected = () => host.querySelector('li.yes');
    try {
      if (hydratable) expect(selected()).toBe(first);
      const old = selected()!;
      expect(old).toBeTruthy();
      reads = 0;
      select(2);
      await Promise.resolve();
      expect(old.className).toBe('no');
      expect(selected()).toBeTruthy();
      expect(reads).toBe(0);
      rows(Array.from({ length: 1000 }, (_, i) => row(i + 3)));
      await Promise.resolve();
      expect(selected()).toBeNull();
      expect(host.querySelectorAll('li.no').length).toBeLessThan(100);
      reads = 0;
      select(1001);
      await Promise.resolve();
      expect(selected()).toBeNull();
      expect(reads).toBe(0);
      rows([row(1001), row(1)]);
      await Promise.resolve();
      expect(selected()).toBeTruthy();
      select(1);
      await Promise.resolve();
      expect(selected()).toBeTruthy();
      expect(old.className).toBe('no');
    } finally {
      app.unmount();
    }
  });

  it.each([
    ['each', 'each(rows, item => html`<b>${() => item().id}</b>`, x => x.id)'],
    ['list', 'list("b", rows, x => x.id, x => x.id)'],
  ])(
    'keeps an initially empty %s between sibling roots through refill and disposal',
    async (helper, call) => {
      const source = [
        "import { html } from '@purityjs/core/jit';",
        `import { ${helper} } from '@purityjs/core';`,
        'const make = rows => html`<i>start</i>${' + call + '}<i>end</i>`;',
      ].join('\n');
      const { make } = evalAot(source, purity());
      const rows = state<{ id: number }[]>([]);
      const host = document.createElement('div');
      const app = mount(() => make(rows), host);
      const a = { id: 1 },
        b = { id: 2 };
      try {
        expect(host.textContent).toBe('startend');
        rows([a, b]);
        await Promise.resolve();
        expect(host.textContent).toBe('start12end');
        const first = host.querySelector('b');
        rows([b, a]);
        await Promise.resolve();
        expect(host.textContent).toBe('start21end');
        expect(host.querySelectorAll('b')[1]).toBe(first);
        rows([]);
        await Promise.resolve();
        expect(host.textContent).toBe('startend');
        rows([a]);
        await Promise.resolve();
        expect(host.textContent).toBe('start1end');
      } finally {
        app.unmount();
      }
      rows([b]);
      await Promise.resolve();
      expect(host.childNodes).toHaveLength(0);
    },
  );

  it.each([
    ['320px', 18],
    ['32px', 9],
    ['321.5px', 19],
    ['0px', 40],
    ['-32px', 40],
    ['50vh', 40],
    ['calc(100vh - 41px)', 40],
    ['', 40],
  ] as const)(
    'uses a resolved root length of "%s" only as a first estimate',
    async (value, count) => {
      const source = listSource('<li>row</li>').replace(
        '<ul>',
        '<ul style="overflow:auto;height:192px" data-purity-window data-purity-row-height="32" data-purity-window-height="--available">',
      );
      const { make } = evalAot(source, purity({ windowedEach: true }));
      const host = document.createElement('div');
      document.body.append(host);
      document.documentElement.style.setProperty('--available', value);
      const rows = state(Array.from({ length: 100 }, (_, id) => ({ id })));
      const app = mount(() => make(rows, () => {}), host);
      try {
        const ul = host.querySelector('ul')!;
        Object.defineProperty(ul, 'clientHeight', { value: 192 });
        const items = () => ul.querySelectorAll('li:not([data-purity-window-spacer])');
        expect(items()).toHaveLength(count);
        const first = items()[0];
        await Promise.resolve();
        await Promise.resolve();
        expect(items()).toHaveLength(14);
        expect(items()[0]).toBe(first);
      } finally {
        app.unmount();
        document.documentElement.style.removeProperty('--available');
        host.remove();
      }
    },
  );

  it.each([
    ['ul', 'li', '<li>row</li>'],
    ['tbody', 'tr', '<tr><td>row</td></tr>'],
  ])('mounts the final fixed spacers directly in %s', async (parent, tag, row) => {
    const list = parent === 'ul';
    const source = listSource(row)
      .replace(
        '<ul>',
        (list ? '<ul' : '<table><tbody') + ' data-purity-window data-purity-row-height="60">',
      )
      .replace('</ul>', list ? '</ul>' : '</tbody></table>');
    const { make } = evalAot(source, purity({ windowedEach: true }));
    const host = document.createElement('div');
    const rows = state(Array.from({ length: 100 }, (_, id) => ({ id })));
    const app = mount(() => make(rows, () => {}), host);
    try {
      const spacers = () => host.querySelectorAll<HTMLElement>('[data-purity-window-spacer]');
      const [top, bottom] = spacers();
      expect([top.localName, bottom.localName]).toEqual([tag, tag]);
      expect(bottom.style.height).toBe('4680px');
      if (!list) expect(bottom.firstElementChild?.localName).toBe('td');
      await Promise.resolve();
      expect(spacers()[0]).toBe(top);
      expect(spacers()[1]).toBe(bottom);
      rows([]);
      await Promise.resolve();
      expect(bottom.style.height).toBe('0px');
    } finally {
      app.unmount();
    }
    expect(host.childNodes).toHaveLength(0);
  });

  it.each([
    ['ul', 'li', '<li class=' + selectedClass + '>row</li>'],
    ['tbody', 'tr', '<tr class=' + selectedClass + '><td>row</td></tr>'],
  ])('mounts only marked %s rows with the window option', async (parent, tag, row) => {
    const source = listSource(row)
      .replace(
        '<ul>',
        parent === 'ul' ? '<ul data-purity-window>' : '<table><tbody data-purity-window>',
      )
      .replace('</ul>', parent === 'ul' ? '</ul>' : '</tbody></table>');
    const data = Array.from({ length: 200 }, (_, id) => ({ id }));
    for (const windowedEach of [false, true]) {
      const { make } = evalAot(source, purity({ windowedEach, execution: 'wasm' }));
      const host = document.createElement('div');
      const rows = state(data);
      let select!: (id: number) => void;
      const app = mount(
        () =>
          make(rows, (set: typeof select) => {
            select = set;
          }),
        host,
      );
      const body = host.querySelector(parent)!;
      const live = () => body.querySelectorAll(tag + ':not([data-purity-window-spacer])');
      try {
        expect(live()).toHaveLength(windowedEach ? 40 : data.length);
        await Promise.resolve();
        expect(body.querySelectorAll(tag + '[data-purity-window-spacer]')).toHaveLength(
          windowedEach ? 2 : 0,
        );
        select(199);
        await Promise.resolve();
        expect(body.querySelectorAll('.yes')).toHaveLength(windowedEach ? 0 : 1);
        rows([]);
        await Promise.resolve();
        expect(live()).toHaveLength(0);
        rows([data[199]]);
        await Promise.resolve();
        expect(live()).toHaveLength(1);
        expect(live()[0].className).toBe('yes');
      } finally {
        app.unmount();
      }
      expect(host.childNodes).toHaveLength(0);
    }
  });

  it('keeps object key coercion reactive and replaces a changed primitive key', async () => {
    const source = listSource(
      '<li class=' + selectedClass + '>${() => String(item().id)}</li>',
    ).replace(' /*key*/, /*end*/', '');
    const { make } = evalAot(source, purity({ execution: 'js' }));
    const label = state('one');
    const id = state(1);
    const rows = [
      { id: { toString: () => label() } },
      {
        get id() {
          return id();
        },
      },
    ];
    const host = document.createElement('div');
    const app = mount(() => make(rows, () => {}), host);
    try {
      const before = host.querySelectorAll('li');
      expect(host.textContent).toBe('one1');
      expect(before[1].className).toBe('yes');
      label('two');
      id(3);
      await Promise.resolve();
      const after = host.querySelectorAll('li');
      expect(host.textContent).toBe('two3');
      expect(after[0]).toBe(before[0]);
      expect(after[1]).not.toBe(before[1]);
      expect(after[1].className).toBe('no');
    } finally {
      app.unmount();
    }
  });

  it('repairs stale key text when adopting and leaves non-text slots reactive', async () => {
    const text = '${() => String(item().id)}';
    const source = listSource(
      '<li class=' + selectedClass + ' title=' + text + '>' + text + '</li>',
    );
    const compiler = purity({ execution: 'js', hydratable: true });
    const { make } = evalAot(source, compiler);
    const host = document.createElement('div');
    host.innerHTML =
      '<ul><!--[--><!--e--><!--er:1--><li class="no"><!--[-->stale<!--]--></li><!--/er--><!--/e--><!--]--></ul>';
    const node = host.querySelector('li')!;
    const app = hydrate(host, () => make([{ id: 1 }], () => {}));
    try {
      expect(host.querySelector('li')).toBe(node);
      expect(node.className).toBe('yes');
      expect(node.title).toBe('1');
      expect(node.textContent).toBe('1');
    } finally {
      app.unmount();
    }
    const csr = purity({ execution: 'js' }).transform(source, 'app.ts')!.code;
    expect(csr.match(/const __purity_key__/g)).toHaveLength(1);
  });

  it.each(['selected', 'pressed', 'current'])(
    'preserves competing aria-%s property and attribute write order',
    async (suffix) => {
      const name = 'aria-' + suffix;
      const prop = 'aria' + suffix[0].toUpperCase() + suffix.slice(1);
      const source = listSource(
        '<button .' +
          prop +
          '=${() => "mixed"} ' +
          name +
          '=${() => chosen() === item().id ? "true" : "false"}></button>',
      );
      const compiler = purity();
      expect(compiler.transform(source, 'app.ts')!.code).not.toContain('__purity_select__');
      const { make } = evalAot(source, compiler);
      const host = document.createElement('div');
      let select!: (key: number) => void;
      const app = mount(
        () =>
          make([{ id: 1 }, { id: 2 }], (setter: typeof select) => {
            select = setter;
          }),
        host,
      );
      const values = () =>
        Array.from(host.querySelectorAll('button'), (el) => el.getAttribute(name));
      try {
        expect(values()).toEqual(['true', 'false']);
        select(2);
        await Promise.resolve();
        expect(values()).toEqual(['false', 'true']);
      } finally {
        app.unmount();
      }
    },
  );

  it('keeps per-row tracking when eager child setup changes selection during insertion', async () => {
    const source = listSource(
      '<li class=' + selectedClass + '>${register(item().id)}</li>',
    ).replace(
      'const make',
      'function register(id) { if (id === 2) chosen(id); return id; } const make',
    );
    const compiler = purity();
    expect(compiler.transform(source, 'app.ts')!.code).not.toContain('__purity_select__');
    const { make } = evalAot(source, compiler);
    const host = document.createElement('div');
    let select!: (key: number) => void;
    const app = mount(
      () =>
        make([{ id: 1 }, { id: 2 }], (setter: typeof select) => {
          select = setter;
        }),
      host,
    );
    const classes = () => Array.from(host.querySelectorAll('li'), (el) => el.className);
    try {
      await Promise.resolve();
      expect(classes()).toEqual(['no', 'yes']);
      select(9);
      await Promise.resolve();
      expect(classes()).toEqual(['no', 'no']);
    } finally {
      app.unmount();
    }
  });

  it('keeps ordinary tracking unless a single root owns the entire class', () => {
    const compiler = purity({ execution: 'js' });
    for (const row of [
      '<li><i class=' + selectedClass + '></i></li>',
      '<li class=' + selectedClass + '></li><li></li>',
      '<li title=' + selectedClass + '></li>',
      '<li class=' + selectedClass + ' .className=${other}></li>',
      '<li class=' + selectedClass + ' title=' + selectedClass + '></li>',
      '<li tabindex="1" .tabIndex=${()=>chosen()===item().id?0:-1}></li>',
      '<li aria-selected="false" aria-selected=' + selectedClass + '></li>',
      '<my-row class=' + selectedClass + '></my-row>',
    ]) {
      expect(compiler.transform(listSource(row), 'app.ts')!.code).not.toContain(
        '__purity_select__',
      );
    }
    const source = listSource('<li class=' + selectedClass + '>row</li>');
    expect(purity({ keyedSelection: false }).transform(source, 'app.ts')!.code).not.toContain(
      '__purity_select__',
    );
    expect(compiler.transform(source, 'app.ts', { ssr: true })!.code).not.toContain(
      '__purity_select__',
    );
  });

  it.each([
    [false, '.tabIndex'],
    [true, '.tabIndex'],
    [false, 'tabindex'],
    [true, 'tabindex'],
  ] as const)(
    'updates class, ARIA state and tab order with one subscription (adopt=%s, %s)',
    async (hydratable, tabIndex) => {
      const source = listSource(
        '<button class=' +
          selectedClass +
          ' aria-selected=${() => item().id !== chosen() ? "false" : "true"}' +
          ' ' +
          tabIndex +
          '=${() => chosen() === item().id ? 0 : -1}>tab</button>',
      );
      const compiler = purity({ hydratable });
      const code = compiler.transform(source, 'app.ts')!.code;
      expect(code.match(/__purity_select__\(/g)).toHaveLength(2);
      const { make } = evalAot(source, compiler);
      const host = document.createElement('div');
      if (hydratable)
        host.innerHTML =
          '<ul><!--[--><!--e--><!--er:1--><button>tab</button><!--/er--><!--er:2--><button>tab</button><!--/er--><!--/e--><!--]--></ul>';
      const existing = host.querySelector('button');
      let ids = 0;
      const rows = [1, 2].map((id) => ({
        get id() {
          ids++;
          return id;
        },
      }));
      let select!: (key: number) => void;
      const view = () =>
        make(rows, (setter: typeof select) => {
          select = setter;
        });
      const app = hydratable ? hydrate(host, view) : mount(view, host);
      const snapshot = () =>
        Array.from(host.querySelectorAll('button'), (b) => [
          b.className,
          b.getAttribute('aria-selected'),
          b.tabIndex,
        ]);
      try {
        if (hydratable) expect(host.querySelector('button')).toBe(existing);
        const yes = ['yes', 'true', 0],
          no = ['no', 'false', -1];
        expect(snapshot()).toEqual([yes, no]);
        ids = 0;
        select(2);
        await Promise.resolve();
        expect(snapshot()).toEqual([no, yes]);
        select(99);
        await Promise.resolve();
        expect(snapshot()).toEqual([no, no]);
        expect(ids).toBe(0);
      } finally {
        app.unmount();
      }
    },
  );

  it('compiles list without any tags, preserves reactive text and skips SSR and opt-out', async () => {
    const source = [
      "import { list, state } from '@purityjs/core';",
      'const chosen=state("a");',
      'const make=(rows,expose)=>{expose(chosen);return list("li",rows,({',
      '  class: r => chosen() !== r.id ? "no" : "yes",',
      '  text: r => r.text(), key: r => r.id,',
      '}), /* trailing */);};',
    ].join('\n');
    expect(plugin.transform(source, 'app.ts', { ssr: true })).toBeNull();
    expect(plugin.transform(source + 'const =', 'app.ts')).toBeNull();
    expect(purity({ keyedSelection: false }).transform(source, 'app.ts')).toBeNull();
    expect(plugin.transform(source, 'app.ts')!.code).not.toContain('renderCompiledTemplateAot');
    const { make } = evalAot(source);
    const a = state('a'),
      b = state('b');
    const rows = [
      { id: 'a', text: vi.fn(() => a()) },
      { id: 'b', text: vi.fn(() => b()) },
    ];
    let select!: (key: string) => void;
    const host = document.createElement('ul');
    const app = mount(
      () =>
        make(rows, (setter: typeof select) => {
          select = setter;
        }),
      host,
    );
    try {
      const nodes = host.querySelectorAll('li');
      expect(nodes[0].className).toBe('yes');
      select('b');
      await Promise.resolve();
      expect(nodes[1].className).toBe('yes');
      expect(nodes[0].className).toBe('no');
      for (const r of rows) expect(r.text).toHaveBeenCalledTimes(1);
      b('new');
      await Promise.resolve();
      expect(host.textContent).toBe('anew');
      expect(nodes[1].className).toBe('yes');
    } finally {
      app.unmount();
    }
  });

  it('writes only changed list text and classes, including repairs after external edits', async () => {
    const { make } = evalAot(
      [
        "import { list, state } from '@purityjs/core';",
        'const selected=state(2);',
        'const make=rows=>list("li",rows,{key:r=>r.id,text:r=>r.label,',
        '  class:r=>selected()===r.id?"active":""});',
      ].join('\n'),
    );
    const rows = state([
      { id: 1, label: 'one' },
      { id: 2, label: 'two' },
    ]);
    const host = document.createElement('ul');
    const app = mount(() => make(rows), host);
    const writes: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) writes.push(record.target);
    });
    const takeWrites = () => writes.splice(0).concat(observer.takeRecords().map((r) => r.target));
    observer.observe(host, { subtree: true, attributeFilter: ['class'], characterData: true });
    try {
      const [one, two] = host.querySelectorAll('li');
      rows([rows()[0], { id: 2, label: 'updated' }]);
      await Promise.resolve();
      expect(host.textContent).toBe('oneupdated');
      expect(takeWrites()).toEqual([two.firstChild]);

      rows([rows()[1], rows()[0]]);
      await Promise.resolve();
      expect(host.firstChild).toBe(two);
      expect(takeWrites()).toEqual([]);

      one.removeAttribute('class');
      two.firstChild!.nodeValue = 'edited';
      expect(takeWrites()).toEqual([one, two.firstChild]);
      rows(rows().slice());
      await Promise.resolve();
      expect(host.textContent).toBe('updatedone');
      expect(one.getAttribute('class')).toBe('');
      expect(takeWrites()).toEqual([two.firstChild, one]);
    } finally {
      observer.disconnect();
      app.unmount();
    }
  });

  it('compiles list and identity each in sibling slots, including a nested event template', async () => {
    const source = [
      "import { each, list, state } from '@purityjs/core';",
      "import { html } from '@purityjs/core/jit';",
      'const chosen = state(1);',
      'const make=(rows,expose)=>{expose(chosen);return html`<main>',
      '${list("li",rows,{class:r=>chosen()===r?"a":"b",text:r=>String(r),events:{click:r=>()=>html`<em>${r}</em>`}})}',
      '${each(rows,(r,i)=>html`<div class=${()=>r()===chosen()?"a":"b"}>${i}</div>`,)}',
      '</main>`;};',
    ].join('\n');
    const compiler = purity();
    const code = compiler.transform(source, 'app.ts')!.code;
    expect(code).not.toContain('html`');
    expect(code.match(/function __purity_select__/g)).toHaveLength(1);
    const { make } = evalAot(source, compiler);
    let select!: (key: number) => void;
    const host = document.createElement('div');
    const app = mount(
      () =>
        make([1, 2], (setter: typeof select) => {
          select = setter;
        }),
      host,
    );
    try {
      const read = () => Array.from(host.querySelectorAll('.a'), (el) => el.textContent);
      expect(read()).toEqual(['1', '0']);
      select(2);
      await Promise.resolve();
      expect(read()).toEqual(['2', '1']);
    } finally {
      app.unmount();
    }
  });

  it.each(['js', 'wasm'] as const)(
    'tracks only related reads after create and adoption with %s',
    async (execution) => {
      for (const hydratable of [false, true]) {
        const { make } = evalAot(
          'const make=(a,b)=>html`<section title=${a}><p>${()=>a()*2}</p><b>${()=>b()+1}</b></section>`;',
          purity({ execution, hydratable }),
        );
        const left = state(3);
        const right = state(2);
        const a = vi.fn(() => left());
        const b = vi.fn(() => right());
        const host = document.createElement('div');
        const view = () => make(a, b);
        if (hydratable)
          host.innerHTML =
            '<section title="3"><p><!--[-->6<!--]--></p><b><!--[-->3<!--]--></b></section>';
        const existing = host.querySelector('b');
        const app = hydratable ? hydrate(host, view) : mount(view, host);
        try {
          if (hydratable) expect(host.querySelector('b')).toBe(existing);
          expect(host.textContent).toBe('63');
          a.mockClear();
          b.mockClear();
          left(4);
          await Promise.resolve();
          expect(host.textContent).toBe('83');
          expect(host.firstElementChild!.getAttribute('title')).toBe('4');
          expect(a).toHaveBeenCalledTimes(2);
          expect(b).not.toHaveBeenCalled();
          right(5);
          await Promise.resolve();
          expect(host.textContent).toBe('86');
          expect(a).toHaveBeenCalledTimes(2);
          expect(b).toHaveBeenCalledTimes(1);
        } finally {
          app.unmount();
        }
        left(10);
        right(10);
        await Promise.resolve();
        expect(a).toHaveBeenCalledTimes(2);
        expect(b).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(['js', 'wasm'] as const)(
    'preserves positional updates around folded slots in %s',
    async (execution) => {
      const { make } = evalAot(
        'const make=(left,right)=>html`<section title=${()=>"fixed"}><p>${()=>1+2}</p><b>${()=>left()*2}</b><i>${()=>4}</i>${right}</section>`;',
        purity({ execution }),
      );
      const left = state(3);
      const right = state('five');
      const host = document.createElement('div');
      const app = mount(() => make(left, right), host);
      try {
        expect(host.textContent).toBe('364five');
        const first = host.querySelector('p');
        right('six');
        left(4);
        await Promise.resolve();
        expect(host.innerHTML).toBe('<section title="fixed"><p>3</p><b>8</b><i>4</i>six</section>');
        expect(host.querySelector('p')).toBe(first);
      } finally {
        app.unmount();
      }
    },
  );

  it('retains dynamic subscriptions hidden inside a getter and switches between JS and f64', async () => {
    const { make } = evalAot(
      'const make=(a,b)=>html`<p>${()=> (a() + b()) * 2}</p>`;',
      purity({ execution: 'wasm' }),
    );
    const choose = state(true);
    const left = state<string | number>('3');
    const right = state(4);
    const read = vi.fn(() => (choose() ? left() : right()));
    const host = document.createElement('div');
    const app = mount(() => make(read, () => 2), host);
    try {
      expect(host.textContent).toBe('64');
      choose(false);
      await Promise.resolve();
      expect(host.textContent).toBe('12');
      left(7);
      await Promise.resolve();
      expect(read).toHaveBeenCalledTimes(2);
      choose(true);
      await Promise.resolve();
      expect(host.textContent).toBe('18');
      left('4');
      await Promise.resolve();
      expect(host.textContent).toBe('84');
    } finally {
      app.unmount();
    }
  });

  it.each([undefined, 'js', 'wasm'] as const)(
    'separates selection, row ID and label reads with execution=%s',
    async (execution) => {
      const { make } = evalAot(
        'const make=(selectedId,item)=>html`<tr class=${() => selectedId() === item().id ? "danger" : ""}><td>${()=>String(item().id)}</td><td>${()=>item().label()}</td></tr>`;',
        purity({ execution }),
      );
      const selection = state(0);
      const label = state('alpha');
      const selectedId = vi.fn(() => selection());
      const row = { id: 1, label: vi.fn(() => label()) };
      const item = vi.fn(() => row);
      const host = document.createElement('tbody');
      const app = mount(() => make(selectedId, item), host);
      try {
        item.mockClear();
        row.label.mockClear();
        selection(1);
        await Promise.resolve();
        expect(host.firstElementChild?.className).toBe('danger');
        expect(item).toHaveBeenCalledTimes(execution ? 1 : 3);
        expect(row.label).toHaveBeenCalledTimes(execution ? 0 : 1);
        selectedId.mockClear();
        item.mockClear();
        label('beta');
        await Promise.resolve();
        expect(host.textContent).toBe('1beta');
        expect(selectedId).toHaveBeenCalledTimes(execution ? 0 : 1);
        expect(item).toHaveBeenCalledTimes(execution ? 1 : 3);
      } finally {
        app.unmount();
      }
    },
  );

  it('hoisted template produces correct DOM and reuses across calls', () => {
    const { make } = evalAot(
      `import { html } from '@purityjs/core/jit';\nconst make = (label) => html\`<div><span>\${label}</span></div>\`;`,
    );
    const a = make('Hi') as HTMLElement;
    const b = make('Bye') as HTMLElement;
    expect((a.querySelector('span') as HTMLElement).textContent).toBe('Hi');
    expect((b.querySelector('span') as HTMLElement).textContent).toBe('Bye');
    // Both calls produce <div><span>...</span></div>
    expect(a.nodeName).toBe('DIV');
    expect(b.nodeName).toBe('DIV');
    // Different DOM trees — cloneNode produces fresh nodes per call
    expect(a).not.toBe(b);
  });

  it('keeps a lone slot inside <tbody> in place (no foster-parented text placeholder)', () => {
    const source =
      "import { html } from '@purityjs/core/jit';\nconst make = (rows) => html`<table><tbody>${rows}</tbody></table>`;";
    expect(plugin.transform(source, 'app.ts')!.code).not.toContain('​');
    const { make } = evalAot(source);
    const rows = () =>
      ['a', 'b'].map((name) => {
        const tr = document.createElement('tr');
        tr.textContent = name;
        return tr;
      });
    for (let i = 0; i < 2; i++) {
      const table = make(rows()) as HTMLTableElement;
      expect(table.nodeName).toBe('TABLE');
      expect(table.outerHTML).toBe('<table><tbody><tr>a</tr><tr>b</tr></tbody></table>');
    }
  });

  it('rejects executable URL values in AOT factories', () => {
    const { make } = evalAot(
      "import { html } from '@purityjs/core/jit';\nconst make = (url) => html`<a href=${url}>go</a>`;",
    );
    expect(() => make('javascript:attack()')).toThrow(/Unsafe URL binding/);
    expect((make('/safe') as HTMLAnchorElement).getAttribute('href')).toBe('/safe');
  });

  it('rejects dynamic inline handlers during AOT compilation', () => {
    expect(() =>
      plugin.transform(
        "import { html } from '@purityjs/core/jit'; const view = html`<button onclick=${handler}>go</button>`;",
        'app.ts',
      ),
    ).toThrow(/Unsafe dynamic binding/);
  });

  it.each([false, true])('propagates nested unsafe bindings for SSR=%s', (ssr) => {
    for (const nested of [
      'html`<button onclick=${handler}>go</button>`',
      'html`<x-widget onclick=${handler}></x-widget>`',
      'html`<section>${html`<iframe srcdoc=${value}></iframe>`}</section>`',
      'html`<script>${value}</script>`',
      'html`<script .text=${value}></script>`',
      'html`<section>${html`<script .text=${value}></script>`}</section>`',
      'html`<section>${html`<script>${value}</script>`}</section>`',
    ]) {
      expect(() =>
        plugin.transform(
          "import { html } from '@purityjs/core/jit'; const view = html`<div>${cond ? " +
            nested +
            ' : null}</div>`;',
          'app.ts',
          { ssr },
        ),
      ).toThrow(/Unsafe dynamic binding/);
    }
  });

  it.each([false, true])('rejects interpolated quoted attributes during AOT (ssr=%s)', (ssr) => {
    for (const source of [
      'html`<a title="x ${v} y"></a>`',
      'html`<div class="a-${b}"></div>`',
      'html`<section>${html`<div class="a-${b}"></div>`}</section>`',
    ]) {
      expect(() =>
        plugin.transform(
          "import { html } from '@purityjs/core/jit'; const view = " + source + ';',
          'app.ts',
          { ssr },
        ),
      ).toThrow(/\[Purity\] Unsupported template/);
    }
  });

  it.each([false, true])(
    'compiles a whole-value binding example kept in a dependency JSDoc (ssr=%s)',
    (ssr) => {
      // Dev pre-bundles keep JSDoc, so the plugin sees examples from library comments.
      const code = [
        "import { html } from '@purityjs/core/jit';",
        '/**',
        ' * head(html`<link rel="canonical" href="${canonical}">`);',
        ' */',
        'export const view = (canonical) => html`<p>ok</p>`;',
      ].join('\n');
      expect(() => plugin.transform(code, 'dep.js', { ssr })).not.toThrow();
    },
  );

  it.each([false, true])('keeps full dynamic attribute bindings compiling (ssr=%s)', (ssr) => {
    const result = plugin.transform(
      'import { html } from \'@purityjs/core\'; const view = html`<a title=${t} class="x y" data-q="${q}"></a>`;',
      'app.ts',
      { ssr },
    );
    expect(result).not.toBeNull();
    expect(result!.code).not.toContain('html`');
  });

  it('hoisted simple template (single element) still works', () => {
    const { make } = evalAot(
      `import { html } from '@purityjs/core/jit';\nconst make = (text) => html\`<p>\${text}</p>\`;`,
    );
    const a = make('first') as HTMLElement;
    const b = make('second') as HTMLElement;
    expect((a.firstChild as HTMLElement).textContent).toBe('first');
    expect((b.firstChild as HTMLElement).textContent).toBe('second');
  });

  it('hoisted template with reactive expression updates from a signal', async () => {
    const { make } = evalAot(
      `import { html } from '@purityjs/core/jit';\nconst make = (fn) => html\`<div><p>\${fn}</p></div>\`;`,
    );
    const value = state('reactive-text');
    const el = make(value) as HTMLElement;
    expect((el.querySelector('p') as HTMLElement).textContent).toBe('reactive-text');
    value('updated');
    await vi.waitFor(() =>
      expect((el.querySelector('p') as HTMLElement).textContent).toBe('updated'),
    );
  });

  it('hydrates the existing nodes without runtime code generation', () => {
    const { make } = evalAot(
      `import { html } from '@purityjs/core/jit';\nconst make = (label) => html\`<p>\${label}</p>\`;`,
    );
    const root = document.createElement('div');
    root.innerHTML = '<p><!--[-->hello<!--]--></p>';
    const paragraph = root.firstChild;
    const text = paragraph?.childNodes[1];
    const originalFunction = globalThis.Function;
    try {
      globalThis.Function = (() => {
        throw new Error('runtime code generation during AOT hydration');
      }) as unknown as FunctionConstructor;
      enterHydration();
      let deferred: unknown;
      try {
        deferred = make('hello');
      } finally {
        exitHydration();
      }
      expect(isDeferred(deferred)).toBe(true);
      inflateDeferred(deferred as Parameters<typeof inflateDeferred>[0], root);
    } finally {
      globalThis.Function = originalFunction;
    }
    expect(root.firstChild).toBe(paragraph);
    expect(paragraph?.childNodes[1]).toBe(text);
    expect(paragraph?.textContent).toBe('hello');
  });

  it.each([false, true])(
    'keeps focus and neighboring nodes while hydrating a nested template (shared slots %s)',
    (shared) => {
      const extra = shared ? '${"tail"}' : 'tail';
      const { make } = evalAot(
        `import { html } from '@purityjs/core/jit';\nconst make = (change) => html\`<main><b>start</b>\${html\`<input @change=\${change}>\`}<i>${extra}</i></main>\`;`,
      );
      const root = document.body.appendChild(document.createElement('div'));
      try {
        const tail = shared ? '<!--[-->tail<!--]-->' : 'tail';
        root.innerHTML = `<main><b>start</b><!--[--><input><!--]--><i>${tail}</i></main>`;
        const input = root.querySelector('input')!;
        const siblings = Array.from(root.querySelector('main')!.childNodes);
        const change = vi.fn();
        input.value = 'typed';
        input.focus();
        input.setSelectionRange(1, 4);
        enterHydration();
        let deferred: unknown;
        try {
          deferred = make(change);
        } finally {
          exitHydration();
        }
        if (!isDeferred(deferred)) throw new Error('Expected a deferred template');
        inflateDeferred(deferred, root);
        expect(document.activeElement).toBe(input);
        expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(['typed', 1, 4]);
        const nodes = root.querySelector('main')!.childNodes;
        expect(nodes).toHaveLength(siblings.length);
        siblings.forEach((node, index) => expect(nodes[index]).toBe(node));
        input.dispatchEvent(new Event('change'));
        expect(change).toHaveBeenCalledOnce();
      } finally {
        root.remove();
      }
    },
  );

  it('creates an AOT template and nested template when no SSR nodes exist', () => {
    const { make } = evalAot(
      `import { html } from '@purityjs/core/jit';\nconst make = (label) => html\`<li><strong>\${html\`<span>\${label}</span>\`}</strong></li>\`;`,
    );
    enterHydration();
    let deferred: unknown;
    try {
      deferred = make('new row');
    } finally {
      exitHydration();
    }
    const root = document.createDocumentFragment();
    inflateDeferred(deferred as Parameters<typeof inflateDeferred>[0], root);
    expect(root.querySelector('li strong span')?.textContent).toBe('new row');
  });

  it.each([false, true])(
    'adopts fragment siblings around a nested %s match boundary',
    async (initial) => {
      const { make } = evalAot(
        `import { html } from '@purityjs/core/jit'; import { when } from '@purityjs/core';\nconst make = (outer, inner, label) => html\`<section>\${when(outer, () => html\`<div>\${label}</div>\${when(inner, () => html\`<button>Details</button>\`)}<p>Tail</p>\`)}</section>\`;`,
      );
      const root = document.createElement('div');
      root.innerHTML = `<section><!--[--><!--m:true--><div><!--[-->Member<!--]--></div><!--[--><!--m:${initial}-->${initial ? '<button>Details</button>' : ''}<!--/m--><!--]--><p>Tail</p><!--/m--><!--]--></section>`;
      const section = root.firstChild;
      const identity = root.querySelector('div');
      const tail = root.querySelector('p');
      const outer = state(true);
      const inner = state(initial);
      const label = state('Member');
      enterHydration();
      let deferred: unknown;
      try {
        deferred = make(outer, inner, label);
      } finally {
        exitHydration();
      }
      inflateDeferred(deferred as Parameters<typeof inflateDeferred>[0], root);
      expect(root.firstChild).toBe(section);
      expect(root.querySelector('div')).toBe(identity);
      expect(root.querySelector('p')).toBe(tail);
      inner(!initial);
      label('Updated');
      await vi.waitFor(() => expect(identity?.textContent).toBe('Updated'));
      expect(!!root.querySelector('button')).toBe(!initial);
      outer(false);
      await vi.waitFor(() => expect(root.querySelector('div')).toBeNull());
      // The hidden branch was disposed; showing it again renders fresh DOM.
      outer(true);
      await vi.waitFor(() => expect(root.querySelector('div')).not.toBeNull());
      expect(root.querySelector('div')).not.toBe(identity);
      expect(root.querySelector('div')?.textContent).toBe('Updated');
      expect(root.querySelector('p')).not.toBe(tail);
    },
  );

  it('starts after stripped suspense markers and the retained SSR style', () => {
    const { make } = evalAot(
      `import { html } from '@purityjs/core/jit';\nconst make = (label) => html\`<button>\${label}</button>\`;`,
    );
    const root = document.createElement('div');
    root.innerHTML =
      '<!--s:0--><style>.x{color:red}</style><button><!--[-->Go<!--]--></button><!--/s:0-->';
    const button = root.querySelector('button')!;
    enterHydration();
    let deferred: unknown;
    try {
      deferred = make('Go');
    } finally {
      exitHydration();
    }
    inflateDeferred(deferred as Parameters<typeof inflateDeferred>[0], root, true);
    expect(root.querySelector('button')).toBe(button);
    expect(root.firstChild?.nodeName).toBe('STYLE');
    expect(root.querySelectorAll('button')).toHaveLength(1);
  });
});

// The plugin injects module-level identifiers. A user module that declares one
// of them must still transform and run, with the user's binding intact (#224).
describe('injected identifiers do not collide with user bindings', () => {
  const plugin = purity({ hydratable: true, strictAot: false });

  // Run transformed module code with its imports turned into `const`
  // destructuring, so a duplicate declaration fails as it would in a module.
  function runModule(code: string, ssr: boolean): Record<string, any> {
    const result = plugin.transform(code, 'app.ts', ssr ? { ssr: true } : undefined);
    if (!result) throw new Error('plugin returned null');
    const body = result.code
      .replace(
        /import\s*\{([^}]*)\}\s*from\s*'([^']+)';?/g,
        (_, names: string, from: string) =>
          `const {${names.replace(/\s+as\s+/g, ': ')}} = __modules[${JSON.stringify(from)}];`,
      )
      .replace(/^import\s*'[^']+';?$/gm, '');
    const modules = {
      '@purityjs/core': { state },
      '@purityjs/core/runtime': {
        renderCompiledTemplateAot,
        flattenValue,
        swapSlot,
      },
      '@purityjs/core/csr-runtime': { flattenValue, swapSlot, safeUrl, template, writeText },
    };
    Object.assign(modules, { '@purityjs/ssr/runtime': ssrRuntime });
    return new Function('__modules', `${body}\nreturn { make, v, user };`)(modules);
  }

  const source = (name: string) =>
    `import { html } from '@purityjs/core/jit'; import { state } from '@purityjs/core';\n` +
    `const ${name} = 'mine';\nconst user = ${name};\n` +
    `const v = state('a');\nconst make = () => html\`<p>\${() => v()}</p>\`;`;

  it.each([
    '__purity_renderCompiled__',
    '__purity_fl__',
    '__purity_tx__',
    '__purity_sw__',
    '__purity_tpl_0',
    '__purity_tpl_0_hydrate',
  ])('client build with a user %s', async (name) => {
    const { make, v, user } = runModule(source(name), false);
    expect(user).toBe('mine');
    const el = (make() as DocumentFragment).firstChild as HTMLElement;
    expect(el.textContent).toBe('a');
    v('b');
    await vi.waitFor(() => expect(el.textContent).toBe('b'));
  });

  it.each(['__purity_h__', '__purity_tpl_0'])('SSR build with a user %s', (name) => {
    const { make, user } = runModule(source(name), true);
    expect(user).toBe('mine');
    expect(ssrRuntime.valueToHtml(make())).toContain('<p>');
    expect(ssrRuntime.valueToHtml(make())).toContain('a');
  });

  it.each(['__purity_url__', '__purity_tmpl__'])(
    'keeps user binding %s while linking lazy template and URL helpers',
    async (name) => {
      const { make, v, user } = runModule(
        `import { html } from '@purityjs/core/jit'; import { state } from '@purityjs/core';\n` +
          `const ${name} = 'mine'; const user = ${name}; const v = state('/safe');\n` +
          'const make = () => html`<a href=$' +
          '{v}><span>go</span></a>`;',
        false,
      );
      expect(user).toBe('mine');
      const link = make() as HTMLElement;
      expect(link.getAttribute('href')).toBe('/safe');
      v('/other');
      await vi.waitFor(() => expect(link.getAttribute('href')).toBe('/other'));
    },
  );

  it.each(['__purity\\u005ftpl_0', '__purity\\u{5f}renderCompiled__'])(
    'client build with an escaped user %s',
    (name) => {
      const { make, user } = runModule(source(name), false);
      expect(user).toBe('mine');
      expect(((make() as DocumentFragment).firstChild as HTMLElement).textContent).toBe('a');
    },
  );

  it('a local binding does not shadow the injected call', () => {
    const { make } = runModule(
      `import { html } from '@purityjs/core/jit'; import { state } from '@purityjs/core';\nconst user = 0;\nconst v = state('a');\n` +
        `const make = () => { const __purity_renderCompiled__ = null; return html\`<p>\${() => v()}</p>\`; };`,
      false,
    );
    expect(((make() as DocumentFragment).firstChild as HTMLElement).textContent).toBe('a');
  });
});
