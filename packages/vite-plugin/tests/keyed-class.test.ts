import { readFileSync } from 'node:fs';
import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vite-plus/test';
import { analyzeBindings } from '../src/module-bindings.ts';
import { keyedSelections } from '../src/keyed-class.ts';

const imports = `import { each, state } from '@purityjs/core';
  import { html } from '@purityjs/core/jit';`;
const signal = 'const selected = state(0);';
const getter = "() => selected() === item().id ? 'on' : ''";
const call = 'each(rows, item => html`<tr class=${' + getter + '}></tr>`, row => row.id)';
const source = `${imports} ${signal} ${call}`;
const withText = call.replace('</tr>', '<td>${() => String(item().id)}</td></tr>');
const local = source
  .replace('item => html', 'item => { const active = () => item().id !== selected(); return html')
  .replace('selected() === item().id', 'active()')
  .replace('`, row', '` }, row');
const shared = source
  .replace('each(rows', 'const active = (entry: Row) => selected() === entry.id; each(rows')
  .replace('selected() === item().id', 'active(item())');

function selections(code: string) {
  const { program, errors } = parseSync('app.ts', code, { preserveParens: false });
  expect(errors).toEqual([]);
  return keyedSelections(analyzeBindings(program, true, false, []));
}

function analyze(code: string) {
  return selections(code).rows;
}

describe('keyed row selection', () => {
  it('follows a row-local predicate through class and ARIA choices', () => {
    const code = local.replace(
      '></tr>',
      ' aria-selected=${() => active() ? "false" : "true"}></tr>',
    );
    expect([...analyze(code).values()]).toMatchObject([
      {
        selected: 'selected',
        bindings: [
          { slot: 0, active: '', inactive: 'on' },
          { slot: 1, active: 'true', inactive: 'false' },
        ],
      },
    ]);
  });

  it.each([
    shared,
    shared.replace('entry.id', 'entry').replace('active(item())', 'active(item().id)'),
    shared.replace('entry.id', 'entry').replace(', row => row.id', ''),
  ])('follows an earlier component predicate for a row or key (%#)', (code) => {
    expect([...analyze(code).values()]).toMatchObject([
      {
        selected: 'selected',
        bindings: [{ slot: 0, active: 'on', inactive: '' }],
      },
    ]);
  });

  it.each([
    local.replace('const active', 'let active'),
    local.replace('() => item()', 'async () => item()'),
    local.replace('active = ()', 'active = (selected)'),
    local.replace('item().id !==', 'item().other !=='),
    local.replace('active()', 'active(1)'),
    local.replace('item => {', '(item, selected) => {'),
    local.replace(
      'active = () => item().id !== selected()',
      'active = () => { setup(); return item().id !== selected() }',
    ),
    local.replace('const active', 'const extra = setup(), active'),
    local.replace('active = () =>', 'active ='),
    shared.replace('entry.id', 'entry.slug'),
    shared.replace('active(item())', 'active(other())'),
    shared.replace('active(item())', 'active?.(item())'),
    shared.replace('const active', 'let active'),
    shared.replace('active = (', 'active = async ('),
    shared.replace('entry: Row', 'entry: Row, i = run()'),
    shared.replace('item => html', '(item, active) => html'),
    shared.replace('item => html', '(item, selected) => html'),
    shared.replace('entry: Row', 'selected: Row').replace('entry.id', 'selected.id'),
    shared.replace('each(rows', 'function nested(selected) { return each(rows') + '}',
    shared.replace('selected() === entry.id', 'log() || selected() === entry.id'),
  ])('preserves ordinary tracking for an unproven predicate (%#)', (code) => {
    expect(analyze(code).size).toBe(0);
  });

  it('finds the typed row and cast result in the benchmark', () => {
    const file = new URL('../../../benchmark/apps/purity/app.ts', import.meta.url);
    const code = readFileSync(file, 'utf8');
    const matches = analyze(code);
    expect(matches.size).toBe(1);
    const [match] = matches.values();
    expect(match).toMatchObject({
      keyText: [1],
      keyRead: 'item().id',
      selected: 'selectedId',
      bindings: [{ slot: 0, active: 'danger', inactive: '' }],
    });
  });

  it('collects matching String slots in source order for template validation', () => {
    const code = `${imports} ${signal}
      function other(String) {}
      ${withText
        .replace('<tr ', '<tr title=${() => String(item().id)} ')
        .replace('</td>', '${label}${() => { return String(item().id) }}</td>')}`;
    const [match] = analyze(code).values();
    expect(match).toMatchObject({ bindings: [{ slot: 1 }], keyText: [0, 2, 4] });
  });

  it.each([
    '() => String(item().other)',
    '() => String(other().id)',
    '() => String(item()?.id)',
    '() => String(item()["id"])',
    '() => String(item(0).id)',
    '() => String(item().id, 1)',
    '() => String(...item().id)',
    '() => String?.(item().id)',
    '() => globalThis.String(item().id)',
    'async () => String(item().id)',
    '(item) => String(item().id)',
    '() => { log(); return String(item().id); }',
  ])('keeps the ordinary binding for %s', (expr) => {
    const code = `${imports} ${signal} ${withText.replace('() => String(item().id)', expr)}`;
    const [match] = analyze(code).values();
    expect(match.bindings[0].slot).toBe(0);
    expect(match.keyText).toBeUndefined();
  });

  it.each([
    `import String from 'other'; ${withText}`,
    `import * as String from 'other'; ${withText}`,
    `import { stringify as String } from 'other'; ${withText}`,
    `declare function String(v: number): string; ${withText}`,
    `function render({String}) { return ${withText}; }`,
    `{ ${withText}; const String = format; }`,
    withText.replaceAll('item', 'String'),
  ])('keeps the class match when String is shadowed in case %#', (body) => {
    const [match] = analyze(`${imports} ${signal} ${body}`).values();
    expect(match.bindings[0].slot).toBe(0);
    expect(match.keyText).toBeUndefined();
  });

  it('resolves aliases, block-local signals, nested templates and a reversed equality', () => {
    const code = `import { each as list } from '@purityjs/core/list-runtime';
      import { state as signal } from '@purityjs/signals';
      import { html } from '@purityjs/core/jit-client';
      function table() {
        const selected = signal<number>(0);
        return mount(() => html\`<table>\${list(rows,
          (item: () => Row) => html\`<tr title=\${title} class=\${() => item().key === selected() ? 'a b' : 'off'}></tr>\`,
          (data: Row) => { return data.key; })}</table>\`);
      }
      declare global { interface Window { app: typeof table } }`;
    const match = analyze(code).get(code.indexOf('html`<tr'));
    expect(match).toMatchObject({
      selected: 'selected',
      bindings: [{ slot: 1, active: 'a b', inactive: 'off' }],
    });
    expect(match?.call.start).toBe(code.indexOf('list(rows'));
  });

  it('normalizes multiple comparisons against one state with numeric and string branches', () => {
    const code = `${imports} ${signal}
      each(rows, (item, index, position) => html\`<li
        class=\${() => selected() === item().id ? 'active' : ''}
        aria-selected=\${() => item().id !== selected() ? 'false' : 'true'}
        tabindex=\${() => selected() !== item().id ? -1 : 0}>\${position}</li>\`,
        (r, i) => r.id)`;
    const [match] = analyze(code).values();
    expect(match.bindings).toEqual([
      { slot: 0, active: 'active', inactive: '' },
      { slot: 1, active: 'true', inactive: 'false' },
      { slot: 2, active: 0, inactive: -1 },
    ]);
  });

  it.each(['', ', r => r'])('uses the row itself for identity keys (%s)', (key) => {
    const identity = withText.replaceAll('item().id', 'item()').replace(', row => row.id', key);
    const [match] = analyze(`${imports} ${signal} ${identity}`).values();
    expect(match).toMatchObject({
      selected: 'selected',
      keyRead: 'item()',
      keyText: [1],
      bindings: [{ slot: 0, active: 'on', inactive: '' }],
    });
  });

  it('keeps unrelated functions and blocks independent', () => {
    const code = `${imports}
      function render() { ${signal} return ${call}; }
      function other(html, state, selected, each) { return ${call}; }
      { ${signal} ${call}; }
      ${call};`;
    const starts = [...code.matchAll(/html`/g)].map((m) => m.index);
    expect([...analyze(code).keys()]).toEqual([starts[0], starts[2]]);
  });

  it.each([
    ['wrong library', source.replace('@purityjs/core', 'foreign')],
    ['foreign tag', source.replace('@purityjs/core/jit', 'foreign')],
    ['alias tag', source.replace('{ html }', '{ html as view }').replace('html`', 'view`')],
    ['type only', source.replace('each, state', 'each, type state')],
    ['mutable', source.replace('const', 'let')],
    ['indirect state', source.replace('state(0)', 'getSignal()')],
    ['destructured method', source.replace('const selected', 'const { peek: selected }')],
    ['late declaration', `${imports} ${call}; ${signal}`],
    ['sibling block', `${imports} { ${signal} } ${call}`],
    ['switch case', `${imports} switch (n) { case 1: ${signal} break; case 2: ${call}; }`],
    ['loop initializer', `${imports} for (${signal} test; ) { ${call}; }`],
    ['state alias', `${imports} const create = state; const selected = create(0); ${call}`],
    ['shadowed state import', `${imports} function f(state) { ${signal} ${call} }`],
    ['shadowed each import', `${imports} ${signal} (({each}) => ${call})(opts)`],
    ['shadowed tag', `${imports} ${signal} { ${call}; const html = other; }`],
    ['shadowed signal', `${imports} ${signal} try {} catch (selected) { ${call} }`],
    ['class expression', `${imports} ${signal} (class selected { f = ${call} })`],
    ['loop', `${imports} ${signal} for (const [selected] of list) ${call}`],
    ['hoisted var', `${imports} ${signal} function f() { ${call}; if (test) { var selected; } }`],
    ['hoisted function', `${imports} ${signal} function f() { ${call}; function each() {} }`],
    ['row shadows state', source.replace('item =>', 'selected =>').replace('item()', 'selected()')],
    ['wrong key', source.replace('row.id', 'row.slug')],
    ['computed', source.replace('row.id', 'row["id"]')],
    ['wrong receiver', source.replace('item()', 'other()')],
    ['optional read', source.replace('selected()', 'selected?.()')],
    ['optional access', source.replace('item().id', 'item()?.id')],
    ['write', source.replace('selected()', 'selected(1)')],
    ['loose equality', source.replace('===', '==')],
    ['dynamic classes', source.replace("'on'", 'color()')],
    ['same classes', source.replace("'on'", "''")],
    [
      'two states',
      source
        .replace('const selected', 'const other = state(0); const selected')
        .replace('</tr>', '${' + getter.replace('selected()', 'other()') + '}</tr>'),
    ],
    ['missing key', source.replace(', row => row.id', '')],
    ['wrong identity', source.replace('row => row.id', 'row => row')],
    ['mismatched identity', source.replace('item().id', 'item()')],
    ['nonfinite', source.replace("'on'", '1e999')],
    ['arithmetic', source.replace("'on'", '2 + 2')],
    ['default index', source.replace('item =>', '(item, i = side()) =>')],
    ['eager setup', source.replace('</tr>', '${register(item())}</tr>')],
    ['eager property read', source.replace('</tr>', '${other.value}</tr>')],
    ['eager assignment', source.replace('</tr>', '${x = register()}</tr>')],
    ['position hides state', source.replace('item =>', '(item, i, selected) =>')],
    ['rest index', source.replace('item =>', '(item, ...args) =>')],
    ['key side effect', source.replace('row => row.id', 'row => { log(); return row.id; }')],
    ['spread rows', source.replace('each(rows', 'each(...rows')],
    [
      'prior statement',
      source.replace('=> html', '=> { side(); return html').replace('`, row', '` }, row'),
    ],
    ['indirect return', source.replace('=> html', '=> wrap(html').replace('`, row', '`), row')],
    ['async row', source.replace('item =>', 'async item =>')],
  ])('falls back for %s', (_, code) => {
    expect(analyze(code).size).toBe(0);
  });
});

describe('list selection', () => {
  const base = `import { list, state } from '@purityjs/core'; ${signal}`;
  const list = `list('li', rows, { key: r => r.id, text: r => r.label, class: r => selected() === r.id ? 'on' : '' })`;

  it('exposes the exact selected read and getter for targeted edits without a template import', () => {
    const code = base + list;
    const { rows, lists } = selections(code);
    expect(rows.size).toBe(0);
    expect(lists).toHaveLength(1);
    const { call, getter, selectedRead } = lists[0];
    expect(code.slice(call.start, call.end)).toBe(list);
    expect(code.slice(getter.start, getter.end)).toBe("r => selected() === r.id ? 'on' : ''");
    expect(code.slice(selectedRead.start, selectedRead.end)).toBe('selected()');
    expect(lists[0]).toMatchObject({ selected: 'selected', active: 'on', inactive: '' });
  });

  it('supports aliases, typed getters and reversed comparisons with unrelated nested templates', () => {
    const code = `import { list as render, state as signal } from '@purityjs/core/csr';
      import { html } from '@purityjs/core/jit';
      function view() {
        const chosen = signal(0);
        return render('div', rows, {
          'class': (item: Row, i) => { return item.id !== chosen() ? '' : 'active' },
          text: selected => html\`<b>\${selected.label}</b>\`,
          key: (r, i) => r.id,
        });
      }`;
    const [match] = selections(code).lists;
    expect(match).toMatchObject({ selected: 'chosen', active: 'active', inactive: '' });
  });

  it.each(['', 'key: r => r,'])('accepts a plain row for identity keys (%s)', (key) => {
    const identity = list.replace('key: r => r.id,', key).replace('=== r.id', '=== r');
    expect(selections(base + identity).lists).toHaveLength(1);
  });

  it.each([
    ['wrong library', base.replace('@purityjs/core', 'other') + list],
    ['shadowed helper', base + `function f(list) { return ${list} }`],
    ['late signal', base.replace(signal, '') + list + ';' + signal],
    ['class parameter hides signal', base + list.replace('class: r =>', 'class: (r, selected) =>')],
    [
      'class row hides signal',
      base +
        list.replace('class: r =>', 'class: selected =>').replace('=== r.id', '=== selected.id'),
    ],
    ['numeric classes', base + list.replace("'on'", '1')],
    ['wrong key', base + list.replace('key: r => r.id', 'key: r => r.label')],
    ['wrong identity', base + list.replace('key: r => r.id,', '')],
    ['signal row', base + list.replace('=== r.id', '=== r().id')],
    ['indirect key', base + list.replace('key: r => r.id', 'key: getKey')],
    [
      'indirect class',
      base + list.replace('class: r =>', 'class: build(r =>').replace("'' }", "'') }"),
    ],
    ['computed class', base + list.replace('class:', "['class']:")],
    ['duplicate class', base + list.replace('class:', 'class: other, class:')],
    ['attrs', base + list.replace('class:', 'attrs: {}, class:')],
    ['spread', base + list.replace('class:', '...opts, class:')],
    ['unknown', base + list.replace('class:', 'extra: 0, class:')],
    ['custom tag', base + list.replace("'li'", "'x-item'")],
    ['dynamic tag', base + list.replace("'li'", 'tag')],
    [
      'side effects',
      base + list.replace('class: r =>', 'class: r => { log(); return').replace("'' }", "'' } }"),
    ],
    ['extra key argument', base + list.replace('})', '}, key)')],
  ])('rejects %s', (_, code) => {
    expect(selections(code).lists).toEqual([]);
  });
});
