// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  countHydrationSlots,
  generate,
  generateHydrate,
  generateHydrateLinked,
  generateLinked,
  generateSSR,
  parse,
} from '../src/index.ts';

const immediate = (fn: () => void) => fn();
const compile = (source: string) => new Function(`return ${source}`)();

const ssrHelpers = {
  toAttr: (value: unknown) => (value == null || value === false ? null : String(value)),
  mark: (value: string) => value,
};

describe('compiler linkage metadata', () => {
  it('shares one AOT writer only across three or more ordinary reactive attributes', () => {
    const ast = parse([
      '<a title=',
      ' data-id=',
      ' class=',
      ' HREF=',
      ' ?hidden=',
      ' .value=',
      ' data-init=',
      ' role=',
      '></a>',
    ]);
    const options = {
      metadata: true,
      getters: [true, 'text', true, true, true, true, false],
    } as const;
    const { code, helpers } = generateLinked(ast, options);
    expect(code.match(/function _attr\(/g)).toHaveLength(1);
    // The three ordinary bindings activate the writer. The boolean
    // getter reuses it, while the URL and property keep separate checks.
    expect(code.match(/=_attr\(/g)).toHaveLength(4);
    expect(code).toContain('"hidden",!!');
    expect(helpers).toEqual(new Set(['url']));
    const check = vi.fn(() => 'checked');
    const render = new Function('__purity_url__', `return ${code}`)(check);
    let hidden: unknown = 'yes';
    let update!: () => void;
    const el = render(
      [() => 't', () => 2, () => true, () => 'raw', () => hidden, () => 7, 'once', 'link'],
      (effect: () => void) => {
        update = effect;
        update();
      },
    );
    expect(check).toHaveBeenCalledWith('raw');
    expect(el.getAttribute('href')).toBe('checked');
    expect(el.hidden).toBe(true);
    const set = vi.spyOn(el, 'setAttribute');
    hidden = 1;
    update();
    expect(set).not.toHaveBeenCalled();
    hidden = 0;
    update();
    expect(el.hidden).toBe(false);
    expect(el.value).toBe(7);
    expect(el.getAttribute('data-init')).toBe('once');
    expect(el.getAttribute('role')).toBe('link');
    for (const getters of [[true], [true, true, false, true, true, true, false]]) {
      expect(generateLinked(ast, { metadata: true, getters }).code).not.toContain('_attr(');
    }
    expect(generateLinked(ast)).not.toContain('_attr(');
    expect(generateHydrateLinked(ast, options).code).not.toContain('_attr(');
  });

  it('keeps independent attribute caches and retries a failed write in a shared AOT factory', () => {
    const ast = parse(['<p title=', '><i data-id=', ' class=', '></i></p>']);
    const { code } = generateLinked(ast, { metadata: true, getters: [true, true, true] });
    expect(code.match(/=_attr\(/g)).toHaveLength(3);
    const render = new Function('__purity_tmpl__', `return ${code}`)((html: string) => () => {
      const t = document.createElement('template');
      t.innerHTML = html;
      return t.content.firstChild;
    });
    let run!: () => void;
    let id: number | null = 0;
    let active = true;
    const values = [() => 'title', () => id, () => active];
    const root = render(values, (effect: () => void) => {
      run = effect;
      run();
    }) as HTMLElement;
    expect(root.outerHTML).toBe('<p title="title"><i data-id="0" class=""></i></p>');
    expect(render(values, immediate).outerHTML).toBe(root.outerHTML);
    const child = root.firstElementChild!;
    const set = vi.spyOn(child, 'setAttribute');
    const remove = vi.spyOn(child, 'removeAttribute');
    run();
    expect(set).not.toHaveBeenCalled();
    id = 1;
    set.mockImplementationOnce(() => {
      throw new Error('interrupted');
    });
    expect(run).toThrow('interrupted');
    run();
    expect(child.getAttribute('data-id')).toBe('1');
    expect(set).toHaveBeenCalledTimes(2);
    id = null;
    active = false;
    run();
    run();
    expect(remove.mock.calls).toEqual([['data-id'], ['class']]);
    expect(child.outerHTML).toBe('<i></i>');
  });

  it('reads a shared ancestor once even when the first two targets lie in the same branch', () => {
    const render = compile(
      generate(
        parse([
          '<main><div><p><i>',
          '</i><b>',
          '</b></p><em>',
          '</em></div><aside>',
          '</aside></main>',
        ]),
      ),
    );
    const values = ['a', 'b', 'c', 'd'].map((s) => () => s);
    render(values, immediate);
    const child = vi.spyOn(Node.prototype, 'firstChild', 'get');
    const sibling = vi.spyOn(Node.prototype, 'nextSibling', 'get');
    try {
      let bind!: () => void;
      const root = render(values, (run: () => void) => {
        bind = run;
      });
      expect(child.mock.calls).toHaveLength(7);
      expect(sibling.mock.calls).toHaveLength(3);
      bind();
      expect(root.textContent).toBe('abcd');
    } finally {
      child.mockRestore();
      sibling.mockRestore();
    }
  });

  it('keeps each hydration holder independent across nested, empty and static ranges', () => {
    const hydrate = compile(generateHydrate(parse(['<p>', '', '', '', '</p>'])));
    const root = document.createElement('div');
    root.innerHTML =
      '<p><!--[--><!--[-->old<!--]--><!--]--><!--[--><!--]--><!--[-->server<!--]--><!--[-->last<!--]--></p>';
    const node = document.createElement('em');
    node.textContent = 'first';
    let n = 0;
    let rerun!: () => void;
    hydrate(
      [node, () => n, 'server', () => n + 1],
      (effect: () => void) => {
        rerun = effect;
        effect();
      },
      root,
    );
    expect(root.textContent).toBe('first0server1');
    const p = root.firstElementChild!;
    const children = [...p.childNodes];
    n++;
    rerun();
    expect(root.textContent).toBe('first1server2');
    expect(p.querySelector('em')).toBe(node);
    expect(children.every((child, i) => child === p.childNodes[i])).toBe(true);
  });

  it('keeps raw element observers and expression captures local to their element', async () => {
    const parts = ['<div><textarea>A', '</textarea><textarea>B', '</textarea></div>'];
    const render = compile(generate(parse(parts)));
    const first = document.createTextNode('one');
    const second = document.createTextNode('two');
    const dispose: Array<() => void> = [];
    const view = render([first, second], (effect: () => () => void) => dispose.push(effect()));
    const contents = () => Array.from(view.children as HTMLCollection, (el) => el.textContent);
    expect(contents()).toEqual(['Aone', 'Btwo']);
    first.data = 'update';
    await Promise.resolve();
    expect(contents()).toEqual(['Aupdate', 'Btwo']);
    for (const stop of dispose) stop();
    second.data = 'after disposal';
    await Promise.resolve();
    expect(contents()).toEqual(['Aupdate', 'Btwo']);
  });

  it('isolates the slot for standalone two-argument inflaters and empty ranges', () => {
    const hydrate = compile(generateHydrate(parse(['<main>', '</main>'])));
    for (const empty of [false, true]) {
      const root = document.createElement('div');
      root.innerHTML = `<main><!--[-->${empty ? '' : '<b>server</b>'}<!--]--></main>`;
      const inflate = vi.fn((_value: unknown, target: DocumentFragment) => {
        expect(target.nodeType).toBe(Node.DOCUMENT_FRAGMENT_NODE);
        expect(target.textContent).toBe(empty ? '' : 'server');
        target.textContent = 'updated';
      });
      hydrate(
        [{ __purity_deferred__: true }],
        immediate,
        root,
        inflate,
        null,
        null,
        null,
        undefined,
        empty,
      );
      expect(inflate).toHaveBeenCalledOnce();
      expect(root.innerHTML).toBe('<main><!--[-->updated<!--]--></main>');
    }
  });

  it('preserves the string API when generators are used as callbacks', () => {
    const templates = [parse(['<p>', '</p>']), parse(['<i>', '</i>'])];
    const create: string[] = templates.map(generateLinked);
    const server: string[] = templates.map(generateSSR);
    for (const source of [...create, ...server]) expect(typeof source).toBe('string');
    const literal = parse(['<b>__purity_url__ __purity_sw__</b>']);
    expect(generate(literal)).toBe(generateLinked(literal));
  });

  it('distinguishes marker slots from raw content, bindings and opaque custom elements', () => {
    const ast = parse([
      '<section><a href=',
      '>',
      '</a><textarea>',
      '</textarea><x-card><b>',
      '</b></x-card></section>',
    ]);
    expect(countHydrationSlots(ast)).toBe(1);
    const create = generateLinked(ast, { metadata: true });
    expect(create.helpers).toEqual(new Set(['tmpl', 'url', 'sw', 'fl']));
    expect(create.watch).toBe(true);
    for (const sharedSlots of [false, true]) {
      const deps = generateHydrateLinked(ast, { sharedSlots, metadata: true });
      expect(deps.watch).toBe(true);
      expect(deps.helpers).toEqual(new Set(['url', 'sw', 'fl', ...(sharedSlots ? ['hslot'] : [])]));
    }
    const server = generateSSR(ast, { metadata: true });
    expect(server.helpers).toEqual(new Set(['mark', 'toHtml', 'toAttr', 'rawText', 'element']));
  });

  it('only reports real helper and watch references, including standalone bind watches', () => {
    for (const [strings, watch] of [
      [['<p>_h.toHtml _w __purity_url__ __purity_sw__</p>'], false],
      [['<button @click=', '>__purity_hslot__</button>'], false],
      [['<x-card .href=', '></x-card>'], true],
      [['<input ::group=', '>'], true],
    ] as const) {
      const ast = parse(strings);
      expect(countHydrationSlots(ast)).toBe(0);
      const create = generateLinked(ast, { metadata: true });
      const hydrate = generateHydrateLinked(ast, { sharedSlots: true, metadata: true });
      for (const factory of [create, hydrate]) {
        expect(factory.helpers.size).toBe(0);
        expect(factory.watch).toBe(watch);
      }
    }
  });
});

describe('extracted compiler', () => {
  it('lazily parses a dynamic single-root template and clones its root for each render', () => {
    const create = vi.spyOn(document, 'createElement');
    const render = compile(generate(parse(['<div class=', '><span>', '</span></div>'])));
    expect(create).not.toHaveBeenCalled();
    const first = render(['first', 'one'], immediate);
    const second = render(['second', 'two'], immediate);
    expect(first.outerHTML).toBe('<div class="first"><span>one</span></div>');
    expect(second.outerHTML).toBe('<div class="second"><span>two</span></div>');
    expect(first).not.toBe(second);
    expect(create.mock.calls.filter(([name]) => name === 'template')).toHaveLength(1);
    create.mockRestore();
  });

  it('creates a static prototype only on first use and preserves the requested root shape', () => {
    const ast = parse(['<article><b>42</b></article>']);
    const create = vi.spyOn(document, 'createElement');
    try {
      const { code, helpers, watch } = generateLinked(ast, { metadata: true, cloneElement: true });
      expect(watch).toBe(false);
      expect(helpers.size).toBe(0);
      const element = compile(code);
      const fragment = compile(generate(ast));
      expect(create).not.toHaveBeenCalled();
      const first = element();
      first.firstChild.remove();
      expect(element().outerHTML).toBe('<article><b>42</b></article>');
      expect(create.mock.calls.filter(([tag]) => tag === 'article')).toHaveLength(1);
      expect(fragment()).toBeInstanceOf(DocumentFragment);
    } finally {
      create.mockRestore();
    }
  });

  it('preserves adjacent dynamic text and multi-root fragments', () => {
    const render = compile(generate(parse(['<p>A', 'B', '</p><p>', '</p>'])));
    const result = render(['1', '2', '3'], immediate);
    const wrapper = document.createElement('div');
    wrapper.append(result);
    expect(wrapper.innerHTML).toBe('<p>A1B2</p><p>3</p>');
  });

  it('locates all markers before replacements and keeps non-getters out of updates', () => {
    const ast = parse(['<main><p><!--keep-->A', '', 'B', '</p><aside>', '', '</aside></main>']);
    const render = compile(generate(ast));
    const calls: string[] = [];
    let value: unknown = 'first';
    const effects: Array<() => void> = [];
    const watch = (effect: () => void) => {
      effects.push(effect);
      effect();
    };
    const stable = document.createElement('b');
    const view = render(
      [
        stable,
        () => value,
        {
          toString() {
            calls.push('coerce');
            return 'C';
          },
        },
        null,
        () => 'tail',
      ],
      watch,
    ) as HTMLElement;
    expect(view.innerHTML).toBe('<p><!--keep-->A<b></b>firstBC</p><aside>tail</aside>');
    expect(effects).toHaveLength(1);
    value = [document.createElement('i'), 'second'];
    effects[0]();
    expect(view.innerHTML).toBe('<p><!--keep-->A<b></b><i></i>secondBC</p><aside>tail</aside>');
    expect(view.querySelector('b')).toBe(stable);
    expect(calls).toEqual(['coerce']);
    const clone = render(['1', '2', '3', '4', '5'], watch);
    expect(clone.innerHTML).toBe('<p><!--keep-->A12B3</p><aside>45</aside>');
    expect(effects).toHaveLength(1);
  });

  it('uses the current value-array entry for shared group bindings', () => {
    const render = compile(
      generate(
        parse([
          '<div><input type="checkbox" value="a" ::group=',
          '><input type="radio" value="b" ::group=',
          '></div>',
        ]),
      ),
    );
    const old = vi.fn(() => []);
    const replacement = vi.fn(() => []);
    const radio = vi.fn(() => '');
    const values = [old, radio];
    const element = render(values, immediate) as HTMLElement;
    const [checkbox, radioButton] = element.querySelectorAll('input');
    values[0] = replacement;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));
    expect(replacement).toHaveBeenCalledWith(['a']);
    expect(old).toHaveBeenCalledTimes(1);
    radioButton.checked = true;
    radioButton.dispatchEvent(new Event('change'));
    expect(radio).toHaveBeenCalledWith('b');
  });

  it('rejects unsafe dynamic URLs while coercing the value only once', () => {
    const render = compile(generate(parse(['<a href=', '><span>link</span></a>'])));
    const value = {
      toString: vi.fn().mockReturnValueOnce('/safe').mockReturnValue('javascript:attack()'),
    };
    const result = render([value], immediate);
    expect(result.getAttribute('href')).toBe('/safe');
    expect(value.toString).toHaveBeenCalledOnce();
    expect(() => render(['java\nscript:attack()'], immediate)).toThrow('Unsafe URL binding');
  });

  it('constructs static templates without assigning innerHTML', () => {
    const setter = vi.spyOn(Element.prototype, 'innerHTML', 'set');
    const render = compile(generate(parse(['<div><span>static</span></div>'])));
    const result = render();
    expect(result.firstChild.outerHTML).toBe('<div><span>static</span></div>');
    expect(setter).not.toHaveBeenCalled();
    setter.mockRestore();
  });

  it('rejects unsafe URL bindings in SSR using the existing helper contract', () => {
    const render = compile(generateSSR(parse(['<a href=', '>link</a>'])));
    expect(render(['/safe'], ssrHelpers)).toContain('href="/safe"');
    expect(() => render(['javascript:alert(1)'], ssrHelpers)).toThrow('Unsafe URL binding');
  });
});

// HTML parsing rules move or drop character data in table contexts: text in
// <table>, <tbody>, <thead>, <tfoot>, <tr> is foster-parented out of the
// table, and non-whitespace text in <colgroup> closes the colgroup and is
// then foster-parented too. A U+200B text placeholder there ends up outside
// the element, so slot paths miss. Comments stay where they are written.
describe('expression slots in table contexts', () => {
  const ZWSP = '​';
  const nodes = (...tags: string[]) => tags.map((tag) => document.createElement(tag));
  const serialize = (result: Node) => {
    const wrapper = document.createElement('div');
    wrapper.append(result);
    return wrapper.innerHTML;
  };

  const cases: Array<{ name: string; strings: string[]; rows: string[]; expected: string }> = [
    {
      name: 'tbody',
      strings: ['<table><tbody>', '</tbody></table>'],
      rows: ['tr', 'tr'],
      expected: '<table><tbody><tr></tr><tr></tr></tbody></table>',
    },
    {
      name: 'thead',
      strings: ['<table><thead>', '</thead></table>'],
      rows: ['tr'],
      expected: '<table><thead><tr></tr></thead></table>',
    },
    {
      name: 'tfoot',
      strings: ['<table><tfoot>', '</tfoot></table>'],
      rows: ['tr'],
      expected: '<table><tfoot><tr></tr></tfoot></table>',
    },
    {
      name: 'tr',
      strings: ['<table><tbody><tr>', '</tr></tbody></table>'],
      rows: ['td', 'td'],
      expected: '<table><tbody><tr><td></td><td></td></tr></tbody></table>',
    },
    {
      name: 'table',
      strings: ['<table>', '</table>'],
      rows: ['tbody'],
      expected: '<table><tbody></tbody></table>',
    },
    {
      name: 'colgroup',
      strings: ['<table><colgroup>', '</colgroup></table>'],
      rows: ['col', 'col'],
      expected: '<table><colgroup><col><col></colgroup></table>',
    },
  ];

  for (const { name, strings, rows, expected } of cases) {
    it(`uses a comment placeholder for a lone expression inside <${name}>`, () => {
      const source = generate(parse(strings));
      expect(source).not.toContain(ZWSP);
      const render = compile(source);
      expect(serialize(render([nodes(...rows)], immediate))).toBe(expected);
      // Second clone reuses the prepared template.
      expect(serialize(render([nodes(...rows)], immediate))).toBe(expected);
    });

    it(`keeps a lone expression inside <${name}> in place within a fragment`, () => {
      const render = compile(generate(parse([`<p>a</p>${strings[0]}`, ...strings.slice(1)])));
      expect(serialize(render([nodes(...rows)], immediate))).toBe(`<p>a</p>${expected}`);
    });
  }

  it('binds reactive text placed in a table row slot', () => {
    const render = compile(
      generate(parse(['<table><tbody><tr><td>', '</td>', '</tr></tbody></table>'])),
    );
    const cell = document.createElement('td');
    cell.textContent = 'x';
    const result = render([() => 'name', [cell]], immediate) as HTMLElement;
    expect(serialize(result)).toBe(
      '<table><tbody><tr><td>name</td><td>x</td></tr></tbody></table>',
    );
  });

  it('keeps the text placeholder outside table contexts', () => {
    expect(generate(parse(['<div><span>', '</span></div>']))).toContain(ZWSP);
    expect(generate(parse(['<table><tbody><tr><td>', '</td></tr></tbody></table>']))).toContain(
      ZWSP,
    );
    expect(generate(parse(['<div><select>', '</select></div>']))).toContain(ZWSP);
  });

  it('keeps <select> option slots working with the text placeholder', () => {
    const render = compile(generate(parse(['<div><select>', '</select></div>'])));
    expect(serialize(render([nodes('option', 'option')], immediate))).toBe(
      '<div><select><option></option><option></option></select></div>',
    );
  });
});

describe('dead-watch guard (CQ-05 slice 2)', () => {
  it('skips _w() on simple and positional templates when all expressions are static', () => {
    const simpleWatch = vi.fn(immediate);
    const simpleRender = compile(generate(parse(['<span class=', '>', '</span>'])));
    const span = simpleRender(['lbl', 'hello'], simpleWatch) as HTMLElement;
    expect(span.outerHTML).toBe('<span class="lbl">hello</span>');
    expect(simpleWatch).not.toHaveBeenCalled();

    const complexWatch = vi.fn(immediate);
    const rowRender = compile(generate(parse(['<tr><td class=', '>', '</td><td>', '</td></tr>'])));
    const row = rowRender(['c', '1', 'label'], complexWatch) as HTMLElement;
    expect(row.outerHTML).toBe('<tr><td class="c">1</td><td>label</td></tr>');
    expect(complexWatch).not.toHaveBeenCalled();

    const activeWatch = vi.fn(immediate);
    const row2 = rowRender(['c', () => '2', 'label'], activeWatch) as HTMLElement;
    expect(row2.outerHTML).toBe('<tr><td class="c">2</td><td>label</td></tr>');
    expect(activeWatch).toHaveBeenCalledTimes(1);
  });

  it('skips _w() on hydrated templates when all expressions are static and calls it once when reactive', () => {
    const hydrateSrc = generateHydrateLinked(
      parse(['<tr><td>', '</td><td class=', '>', '</td></tr>']),
    );
    const hydrateFn = new Function('__purity_sw__', `return ${hydrateSrc}`)(
      (cur: ChildNode, v: unknown) => {
        (cur as Text).data = String(v);
        return cur;
      },
    );

    const host = document.createElement('tbody');
    host.innerHTML = '<tr><td><!--[-->1<!--]--></td><td class="c"><!--[-->a<!--]--></td></tr>';
    const staticWatch = vi.fn(immediate);
    hydrateFn(
      ['1', 'c', 'a'],
      staticWatch,
      host,
      undefined,
      undefined,
      undefined,
      undefined,
      host.firstChild,
    );
    expect(staticWatch).not.toHaveBeenCalled();

    const activeWatch = vi.fn(immediate);
    hydrateFn(
      ['1', 'c', () => 'b'],
      activeWatch,
      host,
      undefined,
      undefined,
      undefined,
      undefined,
      host.firstChild,
    );
    expect(activeWatch).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll('td')[1]!.textContent).toBe('b');
  });
});
