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
type Input = { text: unknown; group: string };
type Row = Input & { id: number; item: Input };
const data = Array.from({ length: 10000 }, (_, id) => ({
  text: 'delivery ' + id + (id % 3 ? '' : ' 🚲\0配送'),
  group: ['express', 'normal', 'constructor', '__proto__'][id % 4],
}));

function compile(code = source, options?: PurityPluginOptions, ssr = false) {
  return purity(options).transform(code, 'app.ts', { ssr })?.code ?? code;
}

function run(code = source, inputs: Input[] = data, enabled = true, visit?: () => void) {
  const js = compile(code, { incrementalFilter: enabled });
  expect(js.includes('_refine__')).toBe(enabled);
  // Count predicate evaluations after compilation, without changing the source
  // shape seen by the optimizer or instrumenting unrelated arrays.
  const body = visit ? js.replace(predicate, `(visit(), ${predicate})`) : js;
  const view = new Function('memo', 'visit', body.replace(/^import .+$/m, '') + '\nreturn view;')(
    compute,
    visit,
  );
  const query = state(''),
    tier = state('');
  const { rows, matches }: { rows: Row[]; matches: () => Row[] } = view(inputs, query, tier);
  return { rows, matches, query, tier };
}

describe('incremental filters over frozen snapshots', () => {
  it('recognizes the actual desk, keeps default-off windowing independent and skips server builds', () => {
    const desk = readFileSync(
      new URL('../../../examples/dashboard/src/orders/desk.ts', import.meta.url),
      'utf8',
    );
    expect(compile(desk)).toContain('__purity_refine__');
    expect(compile(desk)).not.toContain('__purity_fixed__');
    expect(compile(desk, { windowedEach: true, execution: 'wasm' })).toContain('__purity_refine__');
    for (const option of [{ incrementalFilter: false }, { hydratable: true }, { strictAot: false }])
      expect(compile(desk, option)).not.toContain('_refine__');
    expect(compile(desk, {}, true)).not.toContain('_refine__');
    expect(compile(source + '\n// \\u{110000} __purity_filter__')).toContain('__purity0_refine__');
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
