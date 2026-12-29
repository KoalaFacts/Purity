import { readFileSync } from 'node:fs';
import { compute, state } from '@purityjs/signals';
import { describe, expect, it } from 'vite-plus/test';
import { purity, type PurityPluginOptions } from '../src/index.ts';

const source = `import { compute as memo } from '@purityjs/signals';
function view(data, search, service) {
  const rows = Object.freeze(Array.from(data, (item, id) =>
    Object.freeze({ text: item.text, group: item.group, id, item })));
  const matches = memo(() => {
    const q = search();
    const tier = service();
    return q || tier ? rows.filter(r => (!tier || r.group === tier) && r.text.includes(q)) : rows;
  });
  return { rows, matches };
}`;
const predicate = '(!tier || r.group === tier) && r.text.includes(q)';
const generated = source.replace(
  /Array\.from\(data,[^;]+\)\)/,
  `Array.from({length: 10000}, (_, id) => {
    const item = data[id];
    return Object.freeze({ text: \`\${item.text}\`, group: item.group, id, item });
  }))`,
);
type Input = { text: unknown; group: string };
type Row = Input & { id: number; item: Input };
const data = Array.from({ length: 10000 }, (_, id) => ({
  text: 'delivery ' + id + (id % 3 ? '' : ' 🚲\0配送'),
  group: ['express', 'normal', 'constructor', '__proto__'][id % 4],
}));

function compile(code = source, options?: PurityPluginOptions, ssr = false) {
  return purity(options).transform(code, 'app.ts', { ssr })?.code ?? code;
}

function run<Result = Row[]>(
  code = source,
  inputs: Input[] = data,
  enabled: PurityPluginOptions['incrementalFilter'] = true,
  visit?: () => void,
  group?: () => void,
) {
  const js = compile(code, { incrementalFilter: enabled });
  expect(js.includes('_refine__')).toBe(!!enabled);
  if (enabled === 'indexed') expect(js).toContain('_collect__');
  // Count predicate evaluations after compilation, without changing the source
  // shape seen by the optimizer or instrumenting unrelated arrays.
  let body = visit ? js.replace(predicate, `(visit(), ${predicate})`) : js;
  if (group) body = body.replace('key(row)', '(groupVisit(),key(row))');
  const allocations: number[] = [];
  const view = new Function(
    'memo',
    'visit',
    'groupVisit',
    'globalThis',
    body.replace(/^import .+$/m, '') + '\nreturn view;',
  )(compute, visit, group, {
    Array,
    Math,
    Uint32Array: class extends Uint32Array {
      constructor(length: number) {
        super(length);
        allocations.push(this.byteLength);
      }
    },
  });
  const query = state(''),
    tier = state('');
  const { rows, matches }: { rows: Row[]; matches: () => Result } = view(inputs, query, tier);
  return { rows, matches, query, tier, allocations };
}

const local = `import { compute as memo } from '@purityjs/signals';
function view(data, search, service) {
  const records = Array.from(data, item => ({
    item, text: \`\${item.text}\`.trim().toLowerCase(), group: item.group
  }));
  const matches = memo(() => {
    const q = search();
    const tier = service();
    return records.filter(r => ${predicate}).map(r => r.item);
  });
  return { matches };
}`;

const indexed = { incrementalFilter: 'indexed' } as const;
const adaptive = { incrementalFilter: 'adaptive' } as const;

describe('incremental filters over stable snapshots', () => {
  it('recognizes the actual desk, keeps default-off windowing independent and skips server builds', () => {
    const desk = readFileSync(
      new URL('../../../examples/dashboard/src/orders/desk.ts', import.meta.url),
      'utf8',
    );
    expect(compile(desk)).toContain('__purity_refine__');
    expect(compile(desk)).not.toContain('__purity_collect__');
    expect(compile(desk, { incrementalFilter: true })).not.toContain('__purity_collect__');
    expect(compile(generated, { incrementalFilter: true })).toBe(compile(generated));
    expect(compile(desk, indexed)).toContain('__purity_collect__');
    expect(compile(desk, { ...indexed, execution: 'wasm' })).toContain('__purity_collect__');
    expect(compile(desk, { ...indexed, hydratable: true })).not.toContain('_collect__');
    expect(compile(desk, { ...indexed, strictAot: false })).not.toContain('_collect__');
    expect(compile(desk, indexed, true)).not.toContain('_collect__');
    expect(compile(desk, adaptive)).toContain('Uint32Array');
    expect(compile(desk, adaptive)).not.toContain('_collect__');
    expect(compile(desk, { ...adaptive, execution: 'wasm' })).toContain('Uint32Array');
    expect(compile(desk, { ...adaptive, hydratable: true })).not.toContain('_refine__');
    expect(compile(desk, { ...adaptive, strictAot: false })).not.toContain('_refine__');
    expect(compile(desk, adaptive, true)).not.toContain('_refine__');
    expect(compile(desk)).not.toContain('rows.every(check)');
    expect(compile(desk)).not.toContain('__purity_fixed__');
    expect(compile(desk, { windowedEach: true, execution: 'wasm' })).toContain('__purity_refine__');
    for (const option of [{ incrementalFilter: false }, { hydratable: true }, { strictAot: false }])
      expect(compile(desk, option)).not.toContain('_refine__');
    expect(compile(desk, {}, true)).not.toContain('_refine__');
    expect(compile(source + '\n// \\u{110000} __purity_filter__')).toContain('__purity0_refine__');
  });

  it('compiles field access, size and optional category selection into an adaptive plan', () => {
    const js = compile(generated, adaptive);
    for (const branch of [
      'rows.length<64',
      'rows.length>=4096',
      'rows.length<=32768',
      'key(row)',
      'read(row)',
      'rows.every',
      '!tier ||',
    ])
      expect(js).not.toContain(branch);
    expect(js).toContain('Uint32Array(313*width)');
    expect(js).toContain('row.text.includes(q)');
    const { rows, matches, query, tier, allocations } = run(generated, data, 'adaptive');
    const terms = Array.from({ length: 28 }, (_, i) => String(8321 + i));
    for (const [q, t] of [
      ...terms.map((q) => [q, '']),
      ['9', 'normal'],
      ['98', 'normal'],
      ['9', ''],
      ['zz', '__proto__'],
      ['', 'constructor'],
      ['配送', 'express'],
      ['a'.repeat(257), ''],
      ['🚲', ''],
      ['9999', '__proto__'],
      ['99', 'normal'],
    ]) {
      query(q);
      tier(t);
      const actual = matches();
      expect(actual.map((r) => r.id)).toEqual(
        rows.filter((r) => (!t || r.group === t) && String(r.text).includes(q)).map((r) => r.id),
      );
      actual.reverse().splice(0, 3);
    }
    expect(allocations).toHaveLength(1);
    query(123 as unknown as string);
    tier('');
    expect(matches()).toEqual(rows.filter((r) => String(r.text).includes('123')));
    query('123');
    tier({} as unknown as string);
    expect(matches()).toHaveLength(0);
    query(Symbol() as unknown as string);
    tier('');
    expect(() => matches()).toThrow(TypeError);
  });

  it('keeps projected items and counts correct through refinement, collisions and tier changes', () => {
    const inputs = data.slice(0, 4129);
    for (const count of [true, false]) {
      const code = count ? local.replace('.map(r => r.item)', '.length') : local;
      const js = compile(code, adaptive);
      expect(js).not.toContain('test(row)');
      expect(js).not.toContain('const test=');
      const { matches, query, tier, allocations } = run<number | Input[]>(code, inputs, 'adaptive');
      function check(q: string, t = '') {
        query(q);
        tier(t);
        const expected = inputs.filter((r) => (!t || r.group === t) && r.text.includes(q));
        const actual = matches();
        expect(typeof actual === 'number').toBe(count);
        if (typeof actual === 'number') expect(actual).toBe(expected.length);
        else {
          expect(actual).toHaveLength(expected.length);
          expect(actual.every((item, i) => item === expected[i])).toBe(true);
          actual.reverse().splice(0, 3);
        }
      }
      check('');
      check('9');
      check('98', 'normal');
      check('9');
      check('', '__proto__');
      check('', 'constructor');
      for (const term of ['111', '222', '333', '444', '555']) check(term);
      expect(allocations).toHaveLength(1);
      // Non-digits collide in the numeric bitmap. Check both the indexed prefix and tail.
      check('z');
      check('配送', 'express');
      check('12', 'normal');
      check('12');
      check('12', 'normal');
      check('');
      let conversions = 0;
      query({
        toString() {
          conversions++;
          return '123';
        },
      } as unknown as string);
      tier('normal');
      matches();
      expect(conversions).toBe(inputs.filter((r) => r.group === 'normal').length);
    }
  });

  it('reuses all-match rows privately and copies just the prefix before the first miss', () => {
    const inputs = data.slice(0, 128).map((r, i) => ({ ...r, text: i === 67 ? 'no' : 'note' }));
    const js = compile(local, adaptive);
    const copies: number[] = [];
    const view = new Function(
      'memo',
      'record',
      js
        .replace(/^import .+$/m, '')
        .replace('base.slice(0,start++)', 'base.slice(0,record(start++))') + '\nreturn view;',
    )(compute, (length: number) => {
      copies.push(length);
      return length;
    });
    const query = state('');
    const { matches } = view(inputs, query, () => '');
    for (const q of ['', 'n', 'no', 'not', 'note', 'n', '']) {
      query(q);
      const result = matches();
      expect(result).toEqual(inputs.filter((row) => row.text.includes(q)));
      result.length = 0;
    }
    expect(copies).toEqual([67]);
  });

  it('keeps a shared adaptive loop isolated across exposed and counted results', () => {
    const code =
      generated +
      local
        .slice(local.indexOf('\n'))
        .replace('function view(', 'function count(')
        .replace('.map(r => r.item)', '.length');
    const js = compile(code, adaptive);
    expect(js.match(/function __purity_refine__/g)).toHaveLength(1);
    const [view, count] = new Function(
      'memo',
      js.replace(/^import .+$/m, '') + '\nreturn [view, count];',
    )(compute);
    const query = state('987');
    const rows = view(data, query, () => '').matches;
    const total = count(data, query, () => '').matches;
    for (const q of ['987', '9876', '987']) {
      query(q);
      const expected = data.filter((r) => r.text.includes(q)).length;
      const result = rows();
      expect(result).toHaveLength(expected);
      result.splice(0);
      expect(total()).toBe(expected);
    }
  });

  it('keeps text-only history compact and dynamic sizes guarded across shared callers', () => {
    const words = `import {compute as memo} from '@purityjs/signals';
      function view(data,search){
        const rows=Object.freeze(Array.from(data, item=>\`\${item.text}\`));
        const matches=memo(()=>{const q=search();return rows.filter(x=>x.includes(q));});
        return {rows,matches};
      }`;
    const js = compile(words, adaptive);
    expect(js).not.toContain('tier');
    expect(js).not.toContain('groups');
    expect(js).toContain('rows.length>=4096');
    for (const size of [33, 4097]) {
      const { matches, query, allocations } = run<string[]>(words, data.slice(0, size), 'adaptive');
      for (const term of [
        ...Array.from({ length: 16 }, (_, i) => String(1110 + i)),
        '9',
        '98',
        '987',
        '98',
        '配送',
        '🚲',
        '4096',
      ]) {
        query(term);
        expect(matches()).toEqual(
          data
            .slice(0, size)
            .filter((r) => r.text.includes(term))
            .map((r) => r.text),
        );
      }
      expect(allocations).toHaveLength(size === 33 ? 0 : 1);
    }
    const another = generated
      .slice(generated.indexOf('\n'))
      .replace('function view(', 'function other(');
    const mixed = compile(words + another, adaptive);
    expect(mixed.match(/function __purity_refine__/g)).toHaveLength(1);
    expect(mixed).toContain('read(row)');
    const together = compile(generated + another.replace('10000', '4100'), adaptive);
    expect(together.match(/function __purity_refine__/g)).toHaveLength(1);
    expect(together).toContain('rows.length>=4096');
    expect(together).not.toContain('read(row)');
  });

  it('does not index idle, typing, broad, grouped or infrequent searches', () => {
    const { rows, matches, query, tier, allocations } = run(generated, data, 'adaptive');
    expect(matches()).toBe(rows);
    for (const t of ['express', 'normal', 'constructor', '__proto__', '']) {
      tier(t);
      for (const q of [
        'd',
        'de',
        'del',
        'deli',
        'deliv',
        'delivery',
        'delivery 9',
        'delivery 98',
        'delivery 987',
        'delivery 98',
        'delivery 9',
        'delivery',
        'del',
        'd',
        '',
      ]) {
        query(q);
        expect(matches()).toHaveLength(
          data.filter((r) => (!t || r.group === t) && r.text.includes(q)).length,
        );
      }
    }
    for (let i = 0; i < 6; i++) {
      for (const q of ['rare' + i, 'del', 'eli', 'liv', 'ive', 'ver', 'ery', 'ry ', 'y 0']) {
        query(q);
        matches();
      }
    }
    expect(allocations).toEqual([]);
  });

  it('learns from recent selective searches and grows only on independent full scans', () => {
    let visits = 0;
    const { rows, matches, query, tier, allocations } = run(
      source,
      data,
      'adaptive',
      () => visits++,
    );
    function search(q: string, t = '') {
      visits = 0;
      query(q);
      tier(t);
      const results = matches();
      const expected = rows.filter((r) => (!t || r.group === t) && String(r.text).includes(q));
      expect(results.length).toBe(expected.length);
      expect(results.every((r, i) => r === expected[i])).toBe(true);
      results.reverse().splice(0, 3);
      return visits;
    }
    for (const q of ['998', '123', '987', '9876', '987']) search(q);
    expect(allocations).toEqual([]);
    expect(search('zzz')).toBe(10000);
    expect(allocations).toEqual([40064]);
    expect(search('zzz1')).toBe(0);
    expect(search('987')).toBe(0);
    expect(search('kkk', 'normal')).toBe(9488);
    expect(search('xxx')).toBe(9488);
    expect(search('fff')).toBe(8976);
    for (let i = 0; i < 25; i++) search(String(4560 + i));
    expect(search('987')).toBe(204);
    // Hashed masks can collide even when the term has a single code unit.
    expect(search('v')).toBe(10000);
    for (const q of ['🚲', '配送', '\0', '\ud83d', '\udeb2', '31', '9999', '9'.repeat(257)]) {
      search(q);
      search(q, 'constructor');
    }
    expect(allocations).toEqual([40064]);
  });

  it('ignores the initial empty term on ungrouped private strings and isolates readers', () => {
    const code = `import {compute as memo} from '@purityjs/signals';
      function view(data, search) {
        const words = Array.from(data, item => item.text);
        const matches = memo(() => {
          const q = search();
          return words.filter(word => word.includes(q)).length;
        });
        return { matches };
      }`;
    const first = run<number>(code, data, 'adaptive');
    const second = run<number>(code, data, 'adaptive');
    expect(first.matches()).toBe(10000);
    for (const q of ['111', '222', '333', '444', 'zzz', 'v']) {
      first.query(q);
      expect(first.matches()).toBe(data.filter((row) => row.text.includes(q)).length);
    }
    second.query('987');
    expect(second.matches()).toBe(20);
    expect(first.allocations).toEqual([13772]);
    expect(second.allocations).toEqual([]);
  });

  it('selects a layout by sampled collisions, including no bitmap for saturated data', () => {
    // The final unsampled row must survive collisions and block padding.
    const inputs = data.slice(0, 4129).map((row, i) => ({
      ...row,
      text: i === 4128 ? '>|]999 配送' : row.text,
    }));
    for (const [terms, words] of [
      [['111', '222', '333', '444'], 11],
      [['aaa', 'bbb', 'ccc', 'ddd'], 27],
      [['xxx', 'kkk', 'fff', 'mmm'], 32],
    ] as const) {
      const { rows, matches, query, allocations } = run(source, inputs, 'adaptive');
      for (const term of [
        ...terms,
        ...Array.from({ length: 12 }, (_, i) => String(8765 + i)),
        '>|]',
        '|',
        ']',
        '配送',
        '🚲',
        '999',
        '\ud83d',
      ]) {
        query(term);
        const actual = matches();
        const expected = rows.filter((r) => String(r.text).includes(term));
        expect(actual.map((r) => r.id)).toEqual(expected.map((r) => r.id));
      }
      expect(allocations).toEqual([130 * 4 * words]);
    }
    for (const text of ['abcd1234', 'x'.repeat(129)]) {
      const app = run(source, Array<Input>(4129).fill({ text, group: 'a' }), 'adaptive');
      for (const term of ['111', '222', '333', '444', '1111', 'abc']) {
        app.query(term);
        expect(app.matches()).toHaveLength(text.includes(term) ? 4129 : 0);
      }
      expect(app.allocations).toEqual([]);
    }
  });

  it('checks unknown text during the first search and never skips a custom receiver', () => {
    const order: string[] = [];
    const inputs: Input[] = data.slice(0, 4096);
    for (const id of [64, 4095]) {
      inputs[id] = {
        ...inputs[id],
        text: {
          includes(q: string) {
            order.push(q + id);
            return true;
          },
        },
      };
    }
    const js = compile(source, adaptive)
      .replace(/^import .+$/m, '')
      .replace('rows.every(check)', 'unexpected()');
    const query = state('abc');
    const view = new Function('memo', 'unexpected', js + '\nreturn view;')(compute, () => {
      throw Error('separate validation pass');
    });
    const { matches } = view(inputs, query, () => '');
    for (const q of ['abc', 'def', 'abc']) {
      query(q);
      expect(matches().map((r: Row) => r.id)).toEqual([64, 4095]);
    }
    expect(order).toEqual(['abc64', 'abc4095', 'def64', 'def4095', 'abc64', 'abc4095']);
    const grouped = run(source, inputs, 'adaptive');
    grouped.tier('normal');
    grouped.query('abc');
    expect(grouped.matches()).toHaveLength(0);
    grouped.tier('express');
    expect(grouped.matches().map((r) => r.id)).toEqual([64]);
    expect(order.slice(6)).toEqual(['abc64']);
  });

  it('retires unselective masks and resumes at the first overlong row without losing matches', () => {
    for (const long of [true, false]) {
      const inputs = data.slice(0, 4129).map((item, i) => ({
        ...item,
        text: long && i === 1023 ? 'h'.repeat(129) : 'abcde',
      }));
      let visits = 0;
      const { matches, query, allocations } = run(source, inputs, 'adaptive', () => visits++);
      for (const q of ['111', '222', '333', '444', ...(long ? ['hhh'] : ['cea', 'bad', 'dad'])]) {
        query(q);
        expect(matches().map((r) => r.id)).toEqual(q === 'hhh' ? [1023] : []);
      }
      expect(allocations).toHaveLength(1);
      for (const q of ['666', '777', '888', '999']) {
        visits = 0;
        query(q);
        expect(matches()).toEqual([]);
        expect(visits).toBe(4129);
      }
      expect(allocations).toHaveLength(1);
    }
  });

  it('bounds dynamic snapshots and leaves unproven receivers on the native path', () => {
    for (const size of [4095, 4096, 32768, 32769]) {
      const { query, matches, allocations } = run(
        source,
        Array<Input>(size).fill(data[0]),
        'adaptive',
      );
      for (const q of ['123', '456', '789', 'abc']) {
        query(q);
        matches();
      }
      expect(allocations).toHaveLength(size === 4096 || size === 32768 ? 1 : 0);
    }
    let calls = 0;
    const special = {
      text: {
        includes() {
          calls++;
          return true;
        },
      },
      group: 'normal',
    };
    const { query, matches, allocations } = run(source, [...data, special], 'adaptive');
    for (const q of ['abc', 'xyz', 'uvw', 'zzz', 'xyz']) {
      query(q);
      expect(matches().at(-1)?.item).toBe(special);
    }
    expect(calls).toBe(5);
    expect(allocations).toEqual([]);
    for (const code of [
      generated.replace(predicate, 'r.group === tier && r.text.includes(q)'),
      generated.replace('10000', '4095'),
      generated.replace('10000', '32769'),
      generated.replace('service) {', 'service, globalThis) {'),
      generated.replace('const matches', 'eval("1"); const matches'),
    ])
      expect(compile(code, adaptive)).toBe(compile(code));
  });

  it('fuses generation with a bounded character index and verifies only candidates', () => {
    const js = compile(generated, indexed);
    expect(js).toContain('Uint32Array(11581)');
    expect(js).not.toContain('Array.from(');
    let visits = 0,
      groups = 0;
    const { rows, matches, query, tier } = run(
      generated,
      data,
      'indexed',
      () => visits++,
      () => groups++,
    );
    expect(Object.isFrozen(rows)).toBe(true);
    expect(Object.isFrozen(rows[0])).toBe(true);
    expect(Reflect.ownKeys(rows)).toHaveLength(10001);
    expect(Reflect.ownKeys(rows[0])).toEqual(['text', 'group', 'id', 'item']);
    expect(matches()).toBe(rows);
    function search(q: string, t = '') {
      visits = 0;
      query(q);
      tier(t);
      const result = matches();
      const expected = rows.filter((r) => (!t || r.group === t) && String(r.text).includes(q));
      expect(result.length).toBe(expected.length);
      expect(result.every((r, i) => r === expected[i])).toBe(true);
      return visits;
    }
    expect(search('987')).toBe(204);
    expect(search('9876')).toBe(20);
    expect(search('987')).toBe(0);
    expect(search('v')).toBe(0);
    expect(search('z')).toBe(0);
    expect(search('6')).toBe(0);
    expect(search('245', 'express')).toBe(204);
    expect(groups).toBe(0);
    expect(search('', 'express')).toBe(0);
    expect(groups).toBe(10000);
    expect(search('v', 'express')).toBe(2500);
    expect(search('v'.repeat(257))).toBe(10000);
  });

  it('retains exact substring order, duplicates, Unicode, tails and bit 31', () => {
    const values = [
      'xy',
      'yx',
      'x',
      'y',
      '\0',
      'a\0b',
      '🌙',
      '\ud83c',
      '\udf19',
      '東京',
      '東京駅',
      'X',
      'ää',
      '',
    ];
    const inputs = data.slice(0, 4129).map((item, i) => ({
      ...item,
      text: i % 32 === 31 || i === 4128 ? 'end' : values[i % values.length],
    }));
    const { rows, matches, query, tier } = run(
      generated.replace('10000', '4129'),
      inputs,
      'indexed',
    );
    for (const q of [
      'e',
      'end',
      'x',
      'xy',
      'yx',
      'xx',
      'xxy',
      'X',
      '\0',
      'a\0',
      '🌙',
      '\ud83c',
      '\udf19',
      '駅',
      '京東',
      'ää',
      '東京',
      '東京駅',
      'x',
      'end',
    ]) {
      for (const t of ['', 'constructor', '__proto__', 'express']) {
        query(q);
        tier(t);
        const result = matches();
        const expected = rows.filter((r) => (!t || r.group === t) && String(r.text).includes(q));
        expect(result.length).toBe(expected.length);
        expect(result.every((r, i) => r === expected[i])).toBe(true);
        result.reverse().splice(0, 5);
      }
    }
  });

  it('drops a partial index for long text and still maps once in order', () => {
    const input = data
      .slice(0, 4096)
      .map((item, i) => ({ ...item, text: i === 2048 ? 'h'.repeat(129) : i === 4095 ? 'h' : 'a' }));
    let visits = 0,
      reads = 0;
    const { query, matches } = run(
      generated.replace('10000', '4096'),
      input.map((item, i) => ({
        group: item.group,
        get text() {
          if (reads++ !== i) throw Error('out of order');
          return item.text;
        },
      })),
      'indexed',
      () => visits++,
    );
    expect(reads).toBe(4096);
    query('h');
    expect(matches().map((r) => r.id)).toEqual([2048, 4095]);
    expect(visits).toBe(4096);
    expect(reads).toBe(4096);
  });

  it('shares an index only for the same field and isolates component instances', () => {
    const code = generated.replace('id, item }', 'id, item, extra: `x${id}` }').replace(
      'return { rows, matches };',
      `
        const same=memo(()=>{const q=search();return rows.filter(r=>r.text.includes(q));});
        const other=memo(()=>{const q=search();return rows.filter(r=>r.extra.includes(q));});
        return { rows, matches:()=>[matches(),same(),other()] };`,
    );
    expect(compile(code, indexed).match(/new globalThis.Uint32Array/g)).toHaveLength(1);
    const a = run<Row[][]>(code, data, 'indexed');
    const b = run<Row[][]>(
      code,
      data.map((r) => ({ ...r, text: 'x' })),
      'indexed',
    );
    a.query('x');
    b.query('x');
    expect(a.matches().map((r) => r.length)).toEqual([0, 0, 10000]);
    expect(b.matches().map((r) => r.length)).toEqual([10000, 10000, 10000]);
  });

  it('stops at the same throwing mapper and preserves lexical arguments and callback arity', () => {
    const code = generated.replace(
      'const item = data[id];',
      `
      const item = arguments[0][id];
      const report = data.observe(_,id);
    `,
    );
    const observed: number[] = [];
    const input = Object.assign(data.slice(), {
      observe(value: unknown, id: number) {
        if (value !== undefined) throw Error('argument changed');
        if (id === 3) throw Error('mapper stopped');
        observed.push(id);
      },
    });
    expect(() => run(code, input, 'indexed')).toThrow('mapper stopped');
    expect(observed).toEqual([0, 1, 2]);
  });

  it('only changes eligible declarations, including nested template edits and local name collisions', () => {
    const mixed = generated.replace(
      'const item = data[id];',
      'const item = data[id]; const node = html`<i>ok</i>`;',
    );
    const code = "import {html} from '@purityjs/core/jit';\n" + mixed;
    expect(compile(code, indexed)).not.toContain('_collect__');
    expect(compile(code, indexed)).toContain('__purity_refine__');
    const shadow = generated.replace('const rows', 'const __purity_bits_0 = 42; const rows');
    expect(compile(shadow, indexed)).toContain('__purity0_collect__');
    expect(compile(generated.replace('10000', '32768'), indexed)).toContain('Uint32Array(37888)');
    expect(compile(generated.replace(predicate, 'r.group === tier'), indexed)).not.toContain(
      '_collect__',
    );
  });

  it('supports private strings without exposing the index or evaluating input earlier', () => {
    const code = `import {compute as memo} from '@purityjs/signals';
      function view(data, search){
        const matches = make();
        const words = Array.from({length:4097}, (_,id) => \`row\${id}\`);
        function make(){return memo(()=>{const q=search();return q ? words.filter(w=>w.includes(q)) : []})}
        return {matches};
      }`;
    const { query, matches } = run<string[]>(code, data, 'indexed');
    query('row4096');
    expect(matches()).toEqual(['row4096']);
    query('z');
    expect(matches()).toEqual([]);
  });

  it.each([
    generated.replace('10000', '4095'),
    generated.replace('10000', '32769'),
    generated.replace('10000', '4096.5'),
    generated.replace('10000', 'data.length'),
    generated.replace('10000', '10000, 0: 3'),
    generated.replace('length: 10000', 'get length(){return 10000}'),
    generated.replace('length: 10000', 'length: 10000, [Symbol.iterator]:custom'),
    generated.replace('text: `${item.text}`', 'text:item.text'),
    generated.replace('service) {', 'service, globalThis) {'),
    generated.replace('const matches', 'eval("1"); const matches'),
    generated
      .replace('function view(data, search, service) {', 'export ')
      .replace('return { rows, matches };\n}', ''),
  ])('retains ordinary generation for unproven or unbounded case %#', (code) => {
    expect(compile(code, indexed)).not.toContain('_collect__');
    expect(compile(code, indexed)).toContain('Array.from(');
  });

  it('infers stable private records without freezing or copying projected arrays twice', () => {
    const js = compile(local);
    expect(js).not.toContain('freeze');
    expect(js).not.toContain('.slice()');
    expect(js).not.toContain('rows.every(check)');
    let visits = 0,
      groups = 0;
    const { matches, query, tier } = run<Input[]>(
      local,
      data,
      true,
      () => visits++,
      () => groups++,
    );
    query('987');
    const first = matches();
    expect(first).toHaveLength(20);
    expect(first[0]).toBe(data[987]);
    expect([visits, groups]).toEqual([10000, 0]);
    first.splice(0);
    visits = 0;
    tier('normal');
    const subset = matches();
    expect(subset).toEqual(
      data.filter((r) => r.group === 'normal' && String(r.text).includes('987')),
    );
    expect([visits, groups]).toEqual([20, 0]);
    tier('');
    expect(matches()).toHaveLength(20);
    tier('express');
    query('');
    expect(matches()).toHaveLength(2500);
    expect(groups).toBe(10000);
    tier('__proto__');
    expect(matches()[0]).toBe(data[3]);
    expect(groups).toBe(10000);
  });

  it('keeps private counts reactive and emits only the required search code', () => {
    const code = local
      .replace(predicate, 'r.text.includes(q)')
      .replace('.map(r => r.item)', '.length');
    const js = compile(code);
    expect(js).not.toContain('groups');
    expect(js).not.toContain('.slice()');
    const { query, matches } = run<number>(code);
    query('987');
    expect(matches()).toBe(20);
    query('9876');
    expect(matches()).toBe(1);
    query('');
    expect(matches()).toBe(10000);
    for (const options of [
      { incrementalFilter: false },
      { hydratable: true },
      { strictAot: false },
    ])
      expect(compile(code, options)).toBe(code);
    expect(compile(code, {}, true)).toBe(code);
  });

  it('keeps a shared helper safe across private and exposed filters in one module', () => {
    const combined =
      source + local.slice(local.indexOf('\n')).replace('function view(', 'function project(');
    const js = compile(combined);
    expect(js.match(/function __purity_refine__/g)).toHaveLength(1);
    expect(js).toContain('rows.every(check)');
    const { query, matches } = run(combined);
    query('987');
    matches().length = 0;
    query('9876');
    expect(matches()).toHaveLength(1);
    query('987');
    expect(matches()).toHaveLength(20);
  });

  it('retains checks for unknown methods and the last definition of duplicate fields', () => {
    const unknown = source.replace('text: item.text', 'text: item.text.toLowerCase()');
    const duplicate = source.replace('text: item.text', 'text: "literal", text: item.text');
    for (const code of [unknown, duplicate]) expect(compile(code)).toContain('rows.every(check)');
    const broken = {
      includes: () => {
        throw new Error('observed');
      },
    };
    const { query, tier, matches } = run(
      duplicate,
      data.slice(0, 100).map((r, i) => (i ? r : { ...r, text: broken })),
    );
    tier('normal');
    query('delivery');
    expect(matches()).toHaveLength(25);
    tier('express');
    expect(() => matches()).toThrow('observed');
  });

  it('allows a private array of frozen rows, including a mutable returned array', () => {
    const code = source
      .replace('Object.freeze(Array.from', '(Array.from')
      .replace('q || tier ?', 'true ?')
      .replace(' : rows;', ' : [];')
      .replace('return { rows, matches }', 'return { matches }');
    const { query, matches } = run(code);
    query('987');
    const first = matches();
    first.length = 0;
    query('9876');
    expect(matches()[0].id).toBe(9876);
    query('987');
    expect(matches()).toHaveLength(20);
  });

  it('accepts private strings, including a count, and checks unknown values before reuse', () => {
    const words = local
      .replace(/Array\.from[^;]+;/, 'Array.from(data, item => item.text);')
      .replace(predicate, 'r.includes(q)')
      .replace('.map(r => r.item)', '');
    expect(compile(words)).toContain('rows.every(check)');
    const { query, matches } = run<string[]>(words);
    query('987');
    matches().length = 0;
    query('9876');
    expect(matches()).toEqual(['delivery 9876 🚲\0配送']);
    const count = run<number>(words.replace('r.includes(q));', 'r.includes(q)).length;'));
    count.query('987');
    expect(count.matches()).toBe(20);
    const copied = words.replace('Array.from(data, item => item.text)', 'Array.from(data)');
    expect(compile(copied)).toContain('_refine__');
    let calls = 0;
    const custom = { includes: () => ++calls % 2 === 0 };
    const mixed = run(
      words,
      data.slice(0, 100).map((item) => ({ ...item, text: custom })),
    );
    mixed.query('x');
    expect(mixed.matches()).toHaveLength(50);
    mixed.query('xy');
    expect(mixed.matches()).toHaveLength(50);
    expect(calls).toBe(200);
  });

  it.each([
    local.replace('return { matches }', 'return { matches, records }'),
    local.replace('const matches', 'const alias = records; const matches'),
    local.replace('const matches', 'const mutate = () => records.pop(); const matches'),
    local.replace(
      'const matches',
      'const mutate = () => r\\u0065cords[0].text = "changed"; const matches',
    ),
    local.replace('const matches', 'eval("records.pop()"); const matches'),
    local.replace('const records', 'let records'),
    local.replace('Array.from(data,', 'data.map('),
    local.replace('item, text:', 'item, get text() { return item.text }, extra:'),
    local.replace('.map(r => r.item)', ''),
    local.replace('.map(r => r.item)', '.map(r => r)'),
    local.replace('.map(r => r.item)', '.map(r => r.missing)'),
    local.replace('.map(r => r.item)', '.map((r, i, a) => a)'),
    local.replace('.map(r => r.item)', '.map(r => read(r))'),
    local
      .replace('function view(data, search, service) {', 'export ')
      .replace('return { matches };\n}', ''),
  ])('leaves unproven private snapshot %# alone', (code) => {
    expect(compile(code)).toBe(code);
  });

  it('keeps source order and identities through refinements, tier switches, eviction and empty results', () => {
    const { rows, matches, query, tier } = run();
    expect(matches()).toBe(rows);
    for (const [q, t] of [
      ['1', ''],
      ['12', ''],
      ['123', ''],
      ['12', ''],
      ['12', 'express'],
      ['12', 'normal'],
      ['', '__proto__'],
      ['', 'constructor'],
      ['', 'missing'],
      ['', 'express'],
      ['🚲', ''],
      ['🚲\0', ''],
      ['配送', ''],
      ['\0配送', 'normal'],
      ['', ''],
      ['999', ''],
      ['12', ''],
      ['20', 'express'],
      ['1', ''],
    ]) {
      query(q);
      tier(t);
      const result = matches();
      if (!q && !t) {
        expect(result).toBe(rows);
        continue;
      }
      const expected = rows.filter((r) => (!t || r.group === t) && (r.text as string).includes(q));
      expect(result.length).toBe(expected.length);
      expect(result.every((r, i) => r === expected[i])).toBe(true);
      result.reverse().splice(0, 10);
    }
  });

  it('does not reuse caller arrays or mix component instances', () => {
    const { query, matches } = run();
    query('41');
    const previous = matches();
    previous.length = 0;
    query('418');
    expect(matches().length).toBeGreaterThan(0);
    query('41');
    expect(matches()).not.toBe(previous);
    expect(matches().length).toBeGreaterThan(0);
    const other = run(
      source,
      data.slice(0, 100).map((r) => ({ ...r, text: 'different' })),
    );
    other.query('41');
    expect(other.matches()).toHaveLength(0);
  });

  it.each(['return(rows).filter', 'return(rows.filter)'])(
    'keeps token boundaries in %s',
    (prefix) => {
      const { query, matches } = run(
        source.replace('return q || tier ? rows.filter', prefix).replace(' : rows;', ';'),
      );
      query('987');
      expect(matches()).toHaveLength(20);
    },
  );

  it('uses native includes for non-string rows and never skips observable calls', () => {
    let reads = 0;
    const custom = {
      includes: () => {
        reads++;
        return false;
      },
    };
    const { query, matches } = run(
      source,
      data.slice(0, 100).map((row) => ({ ...row, text: custom })),
    );
    query('a');
    expect(matches()).toHaveLength(0);
    query('ab');
    expect(matches()).toHaveLength(0);
    expect(reads).toBe(200);
  });

  it('distinguishes required empty groups from optional groups and falls back on high cardinality', () => {
    const input = data.slice(0, 120).map((row, i) => ({ ...row, group: i % 2 ? '' : String(i) }));
    const { tier, matches } = run(
      source.replace('q || tier ?', 'true ?').replace(predicate, 'r.group === tier'),
      input,
    );
    expect(matches()).toHaveLength(60);
    tier('12');
    expect(matches()[0].id).toBe(12);
    tier('');
    expect(matches()).toHaveLength(60);
  });

  it('counts visited rows for narrowing, backspace, and switching categories', () => {
    function counts(enabled: boolean) {
      let visits = 0;
      const { query, tier, matches } = run(source, data, enabled, () => visits++);
      function measure(q: string, t: string) {
        query(q);
        tier(t);
        visits = 0;
        matches();
        return visits;
      }
      return [
        measure('987', ''),
        measure('9876', ''),
        measure('987', ''),
        measure('', 'normal'),
        measure('', 'express'),
        measure('23', 'express'),
      ];
    }
    expect(counts(false)).toEqual(Array(6).fill(10000));
    expect(counts(true)).toEqual([10000, 20, 0, 0, 0, 2500]);
  });

  it('tracks text-only queries, including normalized repeats and an unrelated search', () => {
    const app = run(
      source.replace(predicate, 'r.text.includes(q)').replace('search();', 'search().trim();'),
    );
    app.query('987');
    const first = app.matches();
    expect(first).toHaveLength(20);
    app.query(' 987 ');
    expect(app.matches()).not.toBe(first);
    expect(app.matches()).toHaveLength(20);
    app.query('not here');
    expect(app.matches()).toHaveLength(0);
    app.query('delivery');
    expect(app.matches()).toHaveLength(10000);
  });

  it('preserves native behavior for small snapshots and required undefined groups', () => {
    const input = data.slice(0, 10);
    const small = run(source, input);
    small.query('delivery');
    expect(small.matches()).toHaveLength(input.length);
    const required = run(
      source
        .replace('q || tier ?', 'true ?')
        .replace(predicate, 'r.group === tier')
        .replace('const tier = service();', 'const tier = service() || undefined;'),
    );
    required.tier('express');
    expect(required.matches()).toHaveLength(2500);
    required.tier('');
    expect(required.matches()).toHaveLength(0);
  });

  it.each([
    source.replace('Object.freeze(Array.from', '(Array.from'),
    source.replace('Object.freeze({ text', '({ text'),
    source.replace('text: item.text', 'get text(){return item.text}'),
    source.replace('text: item.text', '...item'),
    source.replace('text: item.text', '[field]: item.text'),
    source.replace('Array.from(data', 'Array.from(...data'),
    source.replace('Array.from(data', 'other.from(data'),
    source.replace('const rows', 'let rows'),
    source.replace('service) {', 'service, Object) {'),
    source.replace('return { rows', 'const Array = fake; return { rows'),
    "import Object from 'other';" + source,
    source.replace('const rows', 'Object.freeze = passthrough; const rows'),
    source + 'Array.prototype.filter = other;',
    source.replace('service) {', 'service, memo) {'),
    source.replace('const q', 'let q'),
    source.replace('r => (!tier', 'async r => (!tier'),
    source.replace('r => (!tier', '(r,i) => (!tier'),
    source.replace('r => (!tier', 'r => side() && (!tier'),
    source.replace('includes(q)', 'includes(search())'),
    source.replace('includes(q)', 'includes(q,2)'),
    source.replace('includes(q)', 'includes(r)'),
    source.replace('includes(q)', 'includes?.(q)'),
    source.replace('r.group === tier', 'r.group == tier'),
    source.replace('r.group === tier', 'r.group === other'),
    source.replace('r.text.includes', 'r.other.includes'),
    source.replace('r.text.includes', 'r.item.text.includes'),
    source.replace('Object.freeze({ text', 'unknown({ text'),
  ])('leaves unproven case %# alone', (code) => {
    expect(compile(code)).toBe(code);
  });
});
