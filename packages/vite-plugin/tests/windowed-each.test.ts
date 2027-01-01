import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vite-plus/test';
import { purity, type PurityPluginOptions } from '../src/index.ts';

const imports = `import { each } from '@purityjs/core';
  import { html } from '@purityjs/core/jit';`;
const call = 'each(rows, item => html`<div>${item}</div>`, x => x.id)';
const view = 'html`<div data-purity-window>${' + call + '}</div>`';
const source = `${imports} export const view = ${view};`;
const fixed = source.replace(
  'data-purity-window',
  'data-purity-window data-purity-row-height="32"',
);
const stable = source
  .replace(
    'export const view',
    `
      const rows = Object.freeze(Array.from({length: 10000}, (_,i) => Object.freeze({id: i + 1})));
      export const view`,
  )
  .replace('data-purity-window', 'data-purity-window style="height:320px;overflow:auto"')
  .replace('<div>${item}', '<div style="height:32px">${item}');
const direct = stable.replace('${item}', '${() => item().id}');

function compile(
  code = source,
  options: PurityPluginOptions = { windowedEach: true },
  ssr = false,
) {
  const result = purity(options).transform(code, 'app.ts', { ssr });
  if (!result) throw new Error('Expected compiled output');
  expect(parseSync('app.ts', result.code).errors).toEqual([]);
  return result.code;
}

describe('windowed each', () => {
  it('keeps the dispatch desk on both fast paths', () => {
    const file = new URL('../../../examples/dashboard/src/orders/desk.ts', import.meta.url);
    const plugin = purity({ windowedEach: true });
    plugin.configResolved({
      root: fileURLToPath(new URL('../../../examples/dashboard/', import.meta.url)),
      command: 'build',
    });
    const code = plugin.transform(readFileSync(file, 'utf8'), fileURLToPath(file))!.code;
    expect(code).toContain('__purity_stable__(60,"tbody",');
    expect(code).toContain('__purity_slide__,2)');
    expect(code).not.toContain('data-purity-row-height');
    expect(code).toContain('__purity_refine__');
    expect(code).not.toContain('getComputedStyle');
    expect(code).toContain('globalThis.innerHeight');
    expect(code).toContain('globalThis.innerWidth');
    expect(code).not.toContain('data-purity-window-height');
    expect(code).toContain('__purity_select__(current,');
  });

  it('infers a stride only for dense, stable, keyed snapshots', () => {
    const input = stable;
    const inferred = '__purity_stable__(32,void 0,10,__purity_slide__)';
    const twice = compile(
      input + input.slice(input.indexOf('export const view')).replace('view', 'other'),
    );
    expect(twice.split(inferred)).toHaveLength(3);
    expect(twice.match(/function __purity_slide__/g)).toHaveLength(1);
    expect(compile(fixed)).not.toContain('_slide__');
    expect(compile(input)).toContain(inferred);
    expect(
      compile(input.replace('x.id', 'x'), {
        windowedEach: true,
        keyedSelection: false,
        incrementalFilter: false,
      }),
    ).toContain(inferred);
    expect(compile(input.replace('x.id', 'x').replace('Object.freeze({id:', '({id:'))).toContain(
      inferred,
    );
    for (const unknown of [
      input.replace('Object.freeze(Array.from', '(Array.from'),
      input.replace('Object.freeze({id:', '({id:'),
      input.replace('i + 1', 'i % 2'),
      input.replace('i + 1', '1'),
      input.replace('i + 1', 'i++'),
      input.replace('i + 1', 'i, id:1'),
      input.replace('i + 1', 'i, ...other'),
      input.replace('length: 10000', 'get length(){return 100}'),
      input.replace('const rows', 'const Array = other; const rows'),
      input.replace('const rows', 'const Object = other; const rows'),
      input.replace('const rows', 'import Object from "other"; const rows'),
      input.replace('const rows', 'Array.from = other; const rows'),
      input.replace('const rows', 'eval(s); const rows'),
      input.replace('const rows', 'let rows'),
      input.replace('height:32px', 'height:32px;margin:1px'),
      input.replace('height:32px', 'height:2rem'),
      input.replace('style="height:32px"', 'style=${style}'),
      input.replace('data-purity-window', 'data-purity-window data-purity-row-height="0"'),
      input.replace('data-purity-window', 'data-purity-window data-purity-window-height="--y"'),
      input.replace('x.id', 'x.unknown'),
      input.replace('Object.freeze({id: i + 1})', 'shared').replace('x.id', 'x'),
    ]) {
      const fallback = compile(unknown);
      expect(fallback, unknown).toContain('__purity_window__(rows');
      expect(fallback, unknown).not.toContain('_slide__');
    }
    expect(compile(input.replace('data-purity-window', ''))).not.toContain('/virtual');
    expect(compile(input, { windowedEach: true, hydratable: true })).not.toContain('/virtual');
    expect(compile(input, { windowedEach: true }, true)).not.toContain('/virtual');
  });

  it('passes an inferred row directly and requests a position accessor only if used', () => {
    for (const [params, read, mode] of [
      ['item', 'item().id', 3],
      ['(item, index)', 'item().id + index', 1],
      ['(item, index, position)', 'item().id + index', 1],
      ['(item, _, position)', 'item().id + position()', 2],
    ] as const) {
      const code = compile(direct.replace('item =>', params + ' =>').replace('item().id', read));
      expect(code).toContain(mode === 3 ? '__purity_elements__)' : `__purity_slide__,${mode})`);
      expect(code).not.toContain('item()');
      if (mode === 2) expect(code).toContain('position()');
    }
  });

  it('emits the body of a simple stable row without a slot vector or a wrapper', () => {
    const code = compile(
      direct.replace('height:32px">', 'height:32px" data-id=${() => String(item().id)}>'),
    );
    expect(code).toMatch(/item =>\s*\{var _e=document.createElement/);
    expect(code).not.toContain('__purity_watch__');
    expect(code).not.toContain('__purity_sw__');
    expect(code).toMatch(/createTextNode\(item\s*\.id\)/);
    expect(code).not.toMatch(/String\(item\s*\.id\)/);
    expect(code).not.toMatch(/=>\s*(?:String\(|item\s*\.)/);
    const dynamic = compile(direct.replace('item().id', 'item().id + total()'));
    expect(dynamic).toMatch(/item =>\s*\{const _w=__purity_watch__/);
    for (const arrow of ['item => (html', 'item => html']) {
      const input = direct
        .replace('item => html', arrow)
        .replace('`, x =>', arrow.includes('(') ? '`), x =>' : '` as Node, x =>');
      expect(compile(input)).not.toMatch(/item =>\s*\{/);
    }
  });

  it('initializes only proven frozen display fields, including inside cloned rows', () => {
    const name = direct
      .replace('id: i + 1', 'id: i + 1, title: `Order ${i}`, cost: i * 3')
      .replace(
        '${() => item().id}',
        '<span title=${() => item().title}>${() => item().cost}</span>${() => " " }${() => item().id}',
      );
    for (const input of [
      name,
      name.replace('x => x.id', 'x => x'),
      direct,
      'let root: HTMLElement;' + direct,
      direct.replace('item => html`', 'item => html`\n    '),
      direct.replace('id: i + 1', 'id: `sku-${i}`'),
      direct.replace('${() => item().id}', 'Ready'),
      direct.replace('${() => item().id}', '<strong>Ready</strong>'),
      direct.replace('${() => item().id}', '${() => "Ready"}'),
    ]) {
      const code = compile(input);
      expect(code).toContain('__purity_element__(32,void 0,10,__purity_elements__)');
      expect(code).not.toMatch(/__purity_slide__|\.nodes\[0\]|\._o\b/);
      expect(code).not.toContain('__purity_watch__');
      expect(code).not.toContain('item()');
    }
    expect(
      compile(name.replace('Object.freeze({id:', '({id:').replace('x => x.id', 'x => x')),
    ).toContain('__purity_watch__');
  });

  it.each([
    'item().missing',
    'item().stage()',
    'item().details.name',
    'item().label',
    'String(item().label)',
    'item()[field()]',
    'read(item().id)',
    'String(item().id, extra())',
    '+counter()',
    'counter() + 1',
    '`${counter()}`',
    'flag() ? item().id : 0',
  ])('keeps the shared watch when one value may track %s', (value) => {
    const code = compile(
      direct
        .replace('id: i + 1', 'id: i + 1, label: userValue')
        .replace('</div>', '${() => ' + value + '}</div>'),
    );
    expect(code).toContain('__purity_slide__,1)');
    expect(code).toContain('__purity_watch__');
  });

  it('retains the watch for non-display bindings and mutable or shadowed conversion', () => {
    const text = direct.replace('item().id', 'String(item().id)');
    for (const setup of [
      'const String = format;',
      'import String from "other";',
      'String = format;',
      'window.String = format;',
      'window["String"] = format;',
      'window[`String`] = format;',
      'window[key] = format;',
      'const target = window; target[key] = format;',
      '({ format: window["String"] } = obj);',
      'Reflect.set(window, "String", format);',
      'Reflect.set(self, "String", format);',
      'window.self[key] = format;',
      'document.defaultView[key] = format;',
      'document["defaultView"][key] = format;',
      '({String} = format);',
    ]) {
      expect(compile(setup + text)).toContain('__purity_watch__');
    }
    for (const binding of ['.value', '::value', 'href', '?hidden', '@click']) {
      const code = compile(
        direct.replace('height:32px">', 'height:32px" ' + binding + '=${() => item().id}>'),
      );
      expect(code).toContain('__purity_watch__');
    }
    for (const nested of ['<my-view>', '<span is="my-view">', '<textarea>']) {
      const tag = nested.slice(1, -1).split(' ')[0];
      const input = direct.replace(
        '${() => item().id}',
        nested + '${() => item().id}</' + tag + '>',
      );
      expect(compile(input)).toContain('__purity_watch__');
      expect(compile(input.replace('item => html`', 'item => html`\n    '))).toContain(
        '__purity_watch__',
      );
    }
  });

  it('keeps lexical reads outside generated locals and preserves unknown bind receivers', () => {
    for (const read of ['this.label', 'arguments[0]', '_e', '_w', 'v23', '_p1']) {
      const code = compile(direct.replace('</div>', '${() => ' + read + '}</div>'));
      expect(code).toContain('() => ' + read);
    }
    for (const extra of [
      '<input ::value=${custom} />',
      '<input ::group=${custom} />',
      '<textarea>${label}</textarea>',
    ]) {
      const code = compile(direct.replace('</div>', extra + '</div>'));
      expect(code).toContain('() => item');
    }
    for (const local of ['String', 'document']) {
      expect(
        compile(direct.replace('const rows', 'const ' + local + '=custom; const rows')),
      ).toContain('() => item');
    }
  });

  it('uses the direct record in local selection predicates and generated key reads', () => {
    const input = direct
      .replace('{ each }', '{ each, state }')
      .replace('export const view', 'const selected = state(0); export const view')
      .replace(
        'item => html',
        'item => { const active = () => selected() === item().id; return html',
      )
      .replace('height:32px">', 'height:32px" class=${() => active() ? "on" : ""}>')
      .replace('() => item().id', '() => String(item().id)')
      .replace('`, x =>', '` }, x =>');
    for (const keyedSelection of [true, false]) {
      const code = compile(input, { windowedEach: true, keyedSelection });
      expect(code).toContain('__purity_slide__,1)');
      expect(code).not.toContain('item()');
      expect(code.includes('__purity_select__(selected,')).toBe(keyedSelection);
    }
  });

  it.each([
    'item',
    'publish(item)',
    '() => ({ item })',
    '() => (item = other)',
    '() => item(other)',
    '() => item?.()',
    '() => (item)()',
    '() => delete item().id',
    '() => item.call(null)',
    '() => (item as any)()',
    '() => item<Row>()',
    '() => values.map(item => item())',
    '() => { const item = other; return item(); }',
    '() => html`<span>${item().id}</span>`',
    'publish(it\\u0065m)',
  ])('preserves all row accessor reads when another slot uses %s', (use) => {
    const input = direct.replace('</div>', '${' + use + '}</div>');
    const code = compile(input);
    expect(code).toContain('__purity_slide__)');
    expect(code).toContain('item().id');
  });

  it('requires a pure row factory even for one-time setup without a watch', () => {
    for (const input of [
      direct.replace('${() => item().id}', '${setup(item().id)}'),
      direct.replace('</div>', '<!--${setup()}--></div>'),
      direct.replace('</div>', '<custom-view></custom-view></div>'),
      direct.replace('</div>', '<span is="custom-view"></span></div>'),
      direct.replace('height:32px">', 'height:32px" @click=${handler}>'),
      'document.createElement = wrap;' + direct,
      'Document.prototype.createTextNode = wrap;' + direct,
      'Element.prototype.setAttribute = wrap;' + direct,
      'const __purity_custom = 1;' + direct,
    ]) {
      expect(compile(input), input).toMatch(/_slide__,1\)/);
    }
  });

  it('shares one helper per row representation even with a locally shadowed Map', () => {
    const other = direct
      .slice(direct.indexOf('export const view'))
      .replace('view', 'other')
      .replace('</div>', '${publish(item)}</div>');
    const dynamic = other.replace('other', 'dynamic').replace('publish(item)', 'read()');
    const repeat = direct.slice(direct.indexOf('export const view')).replace('view', 'repeat');
    const code = compile('const Map = null;' + direct + other + dynamic + repeat);
    expect(code.match(/__purity_elements__\)/g)).toHaveLength(2);
    expect(code.match(/function __purity_elements__/g)).toHaveLength(1);
    expect(code.match(/function __purity_slide__/g)).toHaveLength(1);
    expect(code).toContain('new globalThis.Map');
    expect(code).toContain('__purity_slide__,1)');
    expect(code).toContain('__purity_slide__)');
    expect(code.match(/item\(\)\.id/g)).toHaveLength(1);
    expect(code).toContain('publish(item)');
  });

  it('preserves the accessor outside strict inferred client rows', () => {
    for (const code of [
      compile(
        direct.replace('data-purity-window', 'data-purity-window data-purity-row-height="32"'),
      ),
      compile(direct.replace('i + 1', 'i % 2')),
      compile(direct, { windowedEach: false }),
      compile(direct, { windowedEach: true, strictAot: false }),
      compile(direct, { windowedEach: true, hydratable: true }),
      compile(direct, { windowedEach: true }, true),
      compile(direct, { windowedEach: true, execution: 'js' }),
      compile(direct, { windowedEach: true, execution: 'wasm' }),
    ]) {
      expect(code).not.toContain('__purity_slide__,');
      expect(code).not.toContain('__purity_elements__');
      expect(code).toContain('item().id');
    }
  });

  it.each([
    ['height:320px;overflow:auto', 10],
    [' overflow-y: scroll; HEIGHT: 321px; ', 11],
  ])('precomputes visible rows for %s', (style, count) => {
    const code = compile(
      fixed.replace('data-purity-window', `data-purity-window style="${style}"`),
    );
    expect(code).toContain(`__purity_fixed__(32,void 0,${count})`);
    expect(code).not.toContain('getComputedStyle');
  });

  it.each([
    'height:320px',
    'height:320px;overflow:hidden',
    'height:50vh;overflow:auto',
    'height:320px;overflow:auto;padding:4px',
    'height:320px;overflow:auto;height:64px',
    'height:320px;overflow:auto" style="height:64px;overflow:auto',
  ])('leaves ambiguous style %s to the measured correction', (style) => {
    const code = compile(
      fixed.replace('data-purity-window', `data-purity-window style="${style}"`),
    );
    expect(code).toContain('__purity_fixed__(32)');
  });

  it('inserts an imported list once without a child watcher or a shadowed-call shortcut', () => {
    const input = fixed.replace('${item}', 'plain');
    const code = compile(input);
    expect(code).not.toContain('__purity_watch__');
    expect(code).not.toContain('__purity_sw__');
    expect(code).toContain('_e.appendChild(_v[0])');
    const nested = compile(
      input.replace('<div data-', '<main><div data-').replace('</div>`;', '</div></main>`;'),
    );
    expect(nested).toContain('.replaceWith(_v[0])');
    expect(nested).not.toContain('__purity_sw__');
    const alias = input
      .replace('{ each }', '{ each as render }')
      .replace('each(rows', 'render(rows');
    expect(compile(alias)).toContain('_e.appendChild(_v[0])');
    expect(compile(input, { hydratable: true })).not.toContain('_e.appendChild(_v[0])');
    expect(compile(input, { strictAot: false })).not.toContain('_e.appendChild(_v[0])');
    const shadowed = compile(input.replace('export const view = ', 'export const view = each => '));
    expect(shadowed).toContain('__purity_watch__');
    expect(shadowed).toContain('__purity_sw__');
    expect(shadowed).not.toContain('__purity_fixed__');
  });

  it('only emits a CSS read for a static property name in a strict fixed window', () => {
    const hint = 'data-purity-window-height="--available"';
    const input = fixed.replace('data-purity-window ', 'data-purity-window ' + hint + ' ');
    expect(compile(input)).toContain('getPropertyValue("--available")');
    for (const code of [
      compile(input.replace('--available', 'var(--available)')),
      compile(input.replace(hint, hint + ' ' + hint)),
      compile(input.replace(hint, 'data-purity-window-height=${name}')),
      compile(input.replace('data-purity-row-height="32"', '')),
      compile(input.replace('export const view = ', 'export const view = globalThis => ')),
      compile(input, { windowedEach: true, hydratable: true }),
      compile(input, { windowedEach: true, strictAot: false }),
      compile(input, { windowedEach: true }, true),
      compile(input, {}),
    ])
      expect(code).not.toContain('getComputedStyle');
  });

  it('ignores dynamic style and a table body that cannot own the scrollport', () => {
    expect(
      compile(fixed.replace('data-purity-window ', 'data-purity-window style=${style} ')),
    ).toContain('__purity_fixed__(32)');
    const table = fixed
      .replace(
        '<div data-purity-window',
        '<table><tbody style="height:320px;overflow:auto" data-purity-window',
      )
      .replace('<div>${item}</div>', '<tr><td>${item}</td></tr>')
      .replace('</div>`;', '</tbody></table>`;');
    expect(compile(table)).toContain('__purity_fixed__(32,"tbody")');
  });

  it('keeps a local selection predicate independent of the window and indexing options', () => {
    const input = fixed
      .replace('{ each }', '{ each, state }')
      .replace('export const', 'const chosen = state(0); export const')
      .replace(
        'item => html`<div>',
        'item => { const active = () => chosen() === item().id; return html`<div class=${() => active() ? "yes" : "no"}>',
      )
      .replace('`, x =>', '` }, x =>');
    for (const windowedEach of [false, true]) {
      for (const keyedSelection of [false, true]) {
        const code = compile(input, { windowedEach, keyedSelection });
        expect(code.includes('__purity_fixed__(32)(rows')).toBe(windowedEach);
        expect(code.includes('__purity_select__(chosen,')).toBe(keyedSelection);
      }
    }
    for (const code of [
      compile(input, { windowedEach: true }, true),
      compile(input, { windowedEach: true, hydratable: true }),
      compile(input.replace('const active = () =>', 'const active = setup(), other = () =>')),
      compile(input.replace('const active = () =>', 'const active =')),
      compile(input.replace('chosen()', 'unknown()')),
      compile(input.replace('item().id', 'item().other')),
      compile(input.replace('data-purity-window', '')),
    ])
      expect(code).not.toContain('/virtual');
  });

  it('links only fixed windowing for a static stride, preserving type arguments', () => {
    const code = compile(fixed.replace('each(rows', 'each<Row>(rows'));
    expect(code).toContain(
      "import { fixedEach as __purity_fixed__ } from '@purityjs/core/virtual'",
    );
    expect(code).toContain('__purity_fixed__(32)<Row>(rows');
    expect(code).not.toContain('virtualEach');
    expect(compile(fixed.replace('data-purity-window ', ''))).not.toContain('/virtual');
  });

  it('shares one import for measured and fixed calls and preserves each stride', () => {
    const code = compile(
      fixed +
        '\n' +
        view +
        ';\n' +
        view.replace('window>', 'window data-purity-row-height="17">') +
        ';',
    );
    expect(code.match(/@purityjs\/core\/virtual/g)).toHaveLength(1);
    expect(code).toContain('__purity_fixed__(32)(rows');
    expect(code).toContain('__purity_fixed__(17)(rows');
    expect(code).toContain('__purity_window__(rows');
  });

  it.each([
    '0',
    '-1',
    '0.5',
    '01',
    '2e2',
    '32px',
    ' 32',
    '100000',
    '${height}',
    '32" data-purity-row-height="32',
  ])('keeps the measured window when the row height is ambiguous (%s)', (height) => {
    const code = compile(fixed.replace('="32"', `="${height}"`));
    expect(code).toContain('__purity_window__(rows');
    expect(code).not.toContain('fixedEach');
  });

  it.each([
    ['div', 'div', 'x.id'],
    ['ul', 'li', 'x'],
    ['tbody', 'tr', 'x.id'],
  ])('matches an indented %s with a single %s row without state imports', (host, row, key) => {
    const rows = call.replaceAll('div', row).replace('x.id', key);
    const code = compile(`${imports} html\`<${host} data-purity-window="">
      \${${rows}}
    </${host}>\`;`);
    expect(code).toContain(
      "import { virtualEach as __purity_window__ } from '@purityjs/core/virtual'",
    );
    expect(code).toContain('__purity_window__(rows, item =>');
    expect(code).toContain(`x => ${key})`);
    expect(code).not.toContain('__purity_select__');
  });

  it('preserves type arguments and uses a fresh name for an aliased import', () => {
    const code = compile(
      source.replace('{ each }', '{ each as render }').replace('each(rows', 'render<Row>(rows') +
        'const __purity_window__ = 0;',
    );
    expect(code).toContain('virtualEach as __purity0_window__');
    expect(code).toContain('__purity0_window__<Row>(rows');
    expect(code).toContain('const __purity_window__ = 0;');
  });

  it('shares one import across nested templates and leaves the unmarked sibling eager', () => {
    const code = compile(
      `${imports} html\`<section>\${${view}}\${${view}}\${${call}}</section>\`;`,
    );
    expect(code.match(/virtualEach as /g)).toHaveLength(1);
    expect(code.match(/__purity_window__\(rows/g)).toHaveLength(2);
    expect(code.match(/\beach\(rows/g)).toHaveLength(1);
  });

  it('preserves unmarked output and source mappings across plugin settings', () => {
    const input = source.replace(' data-purity-window', '');
    function output(windowedEach: boolean) {
      const { code, map } = purity({ windowedEach }).transform(input, 'app.ts')!;
      // The compiler numbers binding temporaries across successive transforms.
      return { code: code.replace(/\b(_xv|_tn|_f)\d+\b/g, '$1'), map };
    }
    expect(output(true)).toEqual(output(false));
  });

  it('keeps an explicit virtualEach import even when aliased to each', () => {
    const code = compile(
      source.replace(
        "{ each } from '@purityjs/core'",
        "{ virtualEach as each } from '@purityjs/core/virtual'",
      ),
    );
    expect(code).toContain('each(rows');
    expect(code).not.toContain('__purity_window__');
  });

  it.each([true, false])('preserves keyedSelection=%s independently', (keyedSelection) => {
    const input = source
      .replace('{ each }', '{ each, state }')
      .replace('export const', 'const selected = state(0); export const')
      .replace('<div>', '<div class=${() => selected() === item().id ? "on" : ""}>');
    const code = compile(input, { windowedEach: true, keyedSelection });
    expect(code).toContain('__purity_window__(rows');
    expect(code.includes('__purity_select__(selected,')).toBe(keyedSelection);
  });

  it.each([
    ['default options', {}, false],
    ['explicit opt-out', { windowedEach: false }, false],
    ['SSR', { windowedEach: true }, true],
    ['adoption', { windowedEach: true, hydratable: true }, false],
    ['runtime fallback', { windowedEach: true, strictAot: false }, false],
  ] as const)('keeps the marked list eager for %s', (_, options, ssr) => {
    for (const input of [source, fixed]) {
      const code = compile(input, options, ssr);
      expect(code).toContain('each(rows');
      expect(code).not.toContain('@purityjs/core/virtual');
    }
  });

  it.each([
    ['missing marker', source.replace(' data-purity-window', '')],
    ['nonempty marker', source.replace('window>', 'window="false">')],
    ['dynamic marker', source.replace('window>', 'window=${enabled}>')],
    ['conflicting markers', source.replace('window>', 'window="false" data-purity-window>')],
    ['second dynamic marker', source.replace('window>', 'window data-purity-window=${enabled}>')],
    ['customized host', source.replace('window>', 'window is="custom-view">')],
    ['customized row', source.replace('<div>', '<div is="custom-row">')],
    [
      'setup before return',
      source.replace(
        'item => html`<div>${item}</div>`',
        'item => { setup(); return html`<div>${item}</div>` }',
      ),
    ],
    ['sibling element', source.replace('window>', 'window><span></span>')],
    ['second slot', source.replace('window>', 'window>${prefix}')],
    ['literal space', source.replace('window>', 'window> ')],
    ['indirect child', source.replace('each(rows', 'ready && each(rows')],
    ['mismatched row', source.replace('<div>${item}</div>', '<li>${item}</li>')],
    ['multiple roots', source.replace('${item}', '</div><div>')],
    ['missing key', source.replace(', x => x.id', '')],
    ['indirect key', source.replace('x => x.id', 'keyOf')],
    ['computed key', source.replace('x.id', 'x.id + 1')],
    ['optional call', source.replace('each(rows', 'each?.(rows')],
    ['spread argument', source.replace('each(rows', 'each(...rows')],
    ['foreign import', source.replace('@purityjs/core', 'other')],
    ['shadowed helper', `${imports} function render({each}) { return ${view}; }`],
    ['shadowed tag', `${imports} function render(html) { return ${view}; }`],
  ])('does not import a window helper for %s', (_, input) => {
    const code = compile(input);
    expect(code).not.toContain('@purityjs/core/virtual');
    expect(code).not.toContain('__purity_window__');
  });
});
