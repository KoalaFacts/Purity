import { compute, state } from '@purityjs/signals';
import { describe, expect, it } from 'vite-plus/test';
import { purity, type PurityPluginOptions } from '../src/index.ts';

const source = `import {compute} from '@purityjs/signals';
function view(data, search) {
  const rows = Object.freeze(Array.from(data, (id, i) => Object.freeze({id, i})));
  const matches = compute(() => {
    const value = search();
    return rows.filter(r => r.id === value);
  });
  return {rows, matches};
}`;
const adaptive = { incrementalFilter: 'adaptive' } as const;
function compile(code = source, options: PurityPluginOptions = adaptive, ssr = false) {
  return purity(options).transform(code, 'keys.ts', { ssr })?.code ?? code;
}

type Row = { id: unknown; i: number };
function lookup(keys: unknown[]) {
  const js = compile();
  expect(js).toContain('__purity_equal__');
  // Count reads on both the optimized and native paths after the transform.
  const body = js.replace(/^import .+$/m, '').replaceAll('r.id', '(visit(),r.id)');
  let reads = 0;
  const query = state<{ value: unknown }>({ value: null });
  const { rows, matches }: { rows: Row[]; matches: () => Row[] } = new Function(
    'compute',
    'visit',
    body + '\nreturn view;',
  )(compute, () => reads++)(keys, () => query().value);
  return (value: unknown) => {
    reads = 0;
    query({ value });
    const result = matches();
    const expected = rows.filter((row) => row.id === value);
    expect(result.length).toBe(expected.length);
    expect(result.every((row, i) => row === expected[i])).toBe(true);
    result.reverse().splice(0, 2);
    return reads;
  };
}

describe('adaptive strict field equality', () => {
  it('emits parsed names for escaped and parenthesized key lookups', () => {
    for (const field of ['id', 'id:1000-i']) {
      const input = source
        .replace('{id, i}', '{' + field + ', i}')
        .replace(
          'rows.filter(r => r.id === value)',
          '(r\\u006fws).filter(r => r.id === v\\u0061lue)',
        );
      const js = compile(input);
      expect(js).not.toContain('r\\u006fws');
      const view = new Function('compute', js.replace(/^import .+$/m, '') + '\nreturn view;')(
        compute,
      );
      const keys = Array.from({ length: 100 }, (_, i) => 1000 - i);
      const { matches, rows } = view(keys, () => 997);
      expect(matches()).toEqual([rows[3]]);
    }
  });

  it('uses at most one row on the first lookup of a proven numeric position', () => {
    for (const expression of ['i', 'i+500', '10+i', '50000-i', 'i-1000']) {
      for (const mapper of [
        `(_,i)=>Object.freeze({id:${expression},i})`,
        `(_,i)=>{const id=${expression};return Object.freeze({id,i})}`,
      ]) {
        const input = source.replace('(id, i) => Object.freeze({id, i})', mapper);
        const js = compile(input);
        expect(js).not.toContain('_equal__');
        expect(js).not.toContain('filter(');
        expect(compile(input, {})).toContain('_refine__');
        let reads = 0;
        const body = js.replace(/^import .+$/m, '').replaceAll('r.id', '(visit(),r.id)');
        const query = state<{ value: unknown }>({ value: null });
        const { rows, matches }: { rows: Row[]; matches: () => Row[] } = new Function(
          'compute',
          'visit',
          body + '\nreturn view;',
        )(compute, () => reads++)({ length: 10000 }, () => query().value);
        const dangerous = {
          valueOf() {
            throw Error('unexpected conversion');
          },
        };
        for (const value of [
          rows[7890].id,
          rows[0].id,
          rows.at(-1)!.id,
          0,
          -0,
          1.5,
          Number.MIN_VALUE,
          Number.MAX_SAFE_INTEGER,
          '5',
          NaN,
          Infinity,
          null,
          undefined,
          1n,
          Symbol(),
          dangerous,
        ]) {
          reads = 0;
          query({ value });
          const result = matches();
          expect(result).toEqual(rows.filter((row) => row.id === value));
          expect(reads).toBeLessThanOrEqual(1);
          if (result.length) expect(result[0]).toBe(rows[result[0].i]);
          result.splice(0);
        }
      }
    }
  });

  it('requires a proven index before user code can change it', () => {
    for (const mapper of [
      '(_,i)=>Object.freeze({x: (i=0),id:i})',
      '(_,i)=>{const x=i++;return Object.freeze({id:i})}',
      '(_,i)=>Object.freeze({id:i,id:42})',
      '(_,i)=>Object.freeze({id:9007199254740991+i})',
      '(_,i)=>Object.freeze({id:i+i})',
      '({x},i)=>Object.freeze({id:i})',
    ])
      expect(compile(source.replace('(id, i) => Object.freeze({id, i})', mapper))).toContain(
        '_equal__',
      );
  });

  it('emits only the equality helper for eligible client filters', () => {
    const js = compile();
    expect(js).not.toContain('_refine__');
    expect(js).not.toContain('Uint32Array');
    expect(compile(source, { ...adaptive, execution: 'wasm' })).toContain('_equal__');
    expect(compile(source, adaptive, true)).not.toContain('_equal__');
    for (const options of [
      {},
      { ...adaptive, strictAot: false },
      { ...adaptive, hydratable: true },
      { incrementalFilter: 'indexed' } as const,
    ])
      expect(compile(source, options)).not.toContain('_equal__');
    for (const expr of [
      'r.id == value',
      '!value || r.id === value',
      'r.id === search()',
      'r.id === value && r.id.includes(value)',
    ])
      expect(compile(source.replace('r.id === value', expr))).not.toContain('_equal__');
    expect(compile(source.replace('Object.freeze({id, i})', '({id, i})'))).not.toContain(
      '_equal__',
    );
  });

  it('discovers ascending, descending and constant keys in one scan, then bounds both ends of a run', () => {
    const numbers = Array.from({ length: 10000 }, (_, i) => Math.floor(i / 25) - 200);
    numbers[0] = -Infinity;
    numbers[5000] = -0;
    numbers[9999] = Infinity;
    const words = numbers.map((_, i) => ['', '__proto__', 'a', 'a\0', '京', '🌙'][i % 6]).sort();
    for (const keys of [
      numbers,
      [...numbers].reverse(),
      words,
      [...words].reverse(),
      Array(10000).fill(3),
    ]) {
      const check = lookup(keys);
      expect(check(keys[0])).toBe(10000);
      for (const q of [keys[9999], keys[5001], keys[0], '3', 0, -1.5, NaN, undefined, Symbol()]) {
        expect(check(q)).toBeLessThanOrEqual(28);
      }
    }
  });

  it('groups only unordered string keys with at most eight values and never returns the stored buckets', () => {
    const groups = ['constructor', '__proto__', '', 'a', 'b', 'c', 'd', 'e', 'f'];
    for (const count of [8, 9]) {
      const check = lookup(Array.from({ length: 4096 }, (_, i) => groups[i % count]));
      expect(check('e')).toBe(4096);
      expect(check('')).toBe(4096);
      for (const q of ['constructor', '__proto__', 'missing', '', 'e'])
        expect(check(q)).toBe(count === 8 ? 0 : 4096);
    }
  });

  it('preserves strict equality on small, unsorted, mixed and non-orderable inputs without coercion', () => {
    const object = {
      [Symbol.toPrimitive]() {
        throw Error('unexpected coercion');
      },
    };
    const symbol = Symbol();
    for (const keys of [
      [1, 2, 3],
      Array.from({ length: 100 }, (_, i) => i % 10),
      [...Array(90).fill(1), NaN],
      [...Array(90).fill(''), 1, object, symbol, undefined, null, 1n],
      [...Array(90).fill(object), symbol],
    ]) {
      const check = lookup(keys);
      for (const q of [1, '1', '', object, symbol, undefined, null, NaN, 1n])
        expect(check(q)).toBe(keys.length);
    }
  });
});
