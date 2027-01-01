import { describe, expect, it } from 'vite-plus/test';
import { purity, type PurityPluginOptions } from '../src/index.ts';

const imports = `import { html } from '@purityjs/core/jit';
import { state, compute } from '@purityjs/core';\n`;
const view = 'html`<p>${count}</p>`';
const local = 'const count = state(0);';

function transform(body: string, options?: PurityPluginOptions, id = 'app.ts') {
  return purity(options).transform(imports + body, id)!.code;
}

function general(code: string) {
  expect(code).toContain('swapSlot as');
  expect(code).not.toContain('writeText as');
}

function scalar(code: string) {
  expect(code).toContain('writeText as');
  expect(code).not.toContain('swapSlot as');
}

describe('SV2-012 / SV2-015 scalar accessors in client text slots', () => {
  it('recognizes callable state in a cloned template without assuming a text result', () => {
    const nested = 'html`<main><span>${count}</span></main>`';
    const code = transform(local + 'publish(count);' + nested);
    general(code);
    expect(code).not.toContain('typeof _xv');
    for (const body of [
      'let count = state(0); count = 3;' + nested,
      'function render(state) {' + local + 'return ' + nested + '}',
      local + 'function render(count) {return ' + nested + '}',
      local + 'eval(code);' + nested,
    ])
      expect(transform(body)).toContain('typeof _xv');
  });

  it.each([
    'const count = () => read() + 1;',
    'const read = () => input() ? "on" : null; const alias = read; const count = alias;',
    'const read = () => input() * 2; const count = () => read();',
    'const count = compute(() => input() + 1);',
    'const count = state(false); count(true); count(x => !x);',
    'const count = state(0); count(count() + 1); count(x => x + 1);',
  ])('specializes %s', (setup) => {
    scalar(transform(setup + view, { keyedSelection: false }));
    scalar(transform(setup + view.replace('${count}', '${() => count()}')));
    general(transform(setup + view, { hydratable: true }));
    general(transform(setup + view, { strictAot: false }));
  });

  it('resolves aliases at their declaration and preserves original interpolation references', () => {
    const code = transform(
      'const read = () => source() + 1; const count = read; function f(read) { return ' +
        view +
        '; }',
    );
    scalar(code);
    expect(code).toContain('[(count)]');
  });

  it.each(['@purityjs/signals', '@purityjs/core/csr', '@purityjs/core'])(
    'accepts renamed Purity imports from %s after static compaction',
    (from) => {
      const source = `import {state as make} from '${from}';
        const count = make(0); html\`<p class=\${"label"}>\${count}</p>\``;
      for (const execution of ['js', 'wasm'] as const) {
        const code = transform(source, { execution });
        scalar(code);
        expect(code).not.toContain('_v[1]');
      }
    },
  );

  it.each([
    'count(document.createElement("b"))',
    'count(() => [1, 2])',
    'count(value => value ? 1 : other())',
    'count(async value => value + 1)',
    'count(item as number)',
    'count(...args)',
    'count?.(other)',
    'count.set(() => 1)',
    'count.call(null, item)',
    'const alias = count',
    'const obj = { count }',
    'publish(count)',
    'publish(c\\u006funt)',
    'export { count as publicCount }',
    'export default count',
    'html`<input ::value=${count}>`',
    'html`<button @click=${count}></button>`',
    'html`<x-view .data=${count}></x-view>`',
    'function other() { const count = state(1); publish(count); }',
    'eval(code)',
  ])('keeps general updates for a later use of the state in %s', (use) => {
    general(transform(local + view + ';' + use));
  });

  it.each([
    'export const count = state(0);',
    'let count = () => read() + 1;',
    'const count = state(() => 1);',
    'const count = state(value as number);',
    'const count = compute(() => source());',
    'const count = compute(async () => source() + 1);',
    'const count = () => count();',
    'const count = () => other(); const other = () => count();',
    'import {state as foreign} from "other"; const count = foreign(1);',
  ])('requires an earlier immutable declaration with a proven result for %s', (setup) => {
    general(transform(setup + view));
  });

  it.each([
    `function f(count) { return ${view} }`,
    `function f({ count }) { return ${view} }`,
    `function f() { return ${view}; var count; }`,
    `try {} catch (count) { ${view} }`,
    `for (const count of values) { ${view} }`,
    `{ ${view}; const count = other; }`,
    `function f(html) { return ${view} }`,
  ])('rejects shadowed references in %s', (body) => {
    general(transform('const count = () => value() + 1;' + body));
  });

  it('rejects a shadowed factory, a later declaration and an implicit JSX factory', () => {
    general(transform(`function f(state) { ${local} return ${view} }`));
    general(transform(`function f() { return ${view} } ${local}`));
    general(transform(`/** @jsx count */ ${local} const item = <Badge/>; ${view}`, {}, 'app.tsx'));
  });

  it('resolves repeated names independently across sibling components', () => {
    const source = Array.from(
      { length: 100 },
      (_, i) =>
        `function view${i}() { const count = ${i % 2 ? '() => node()' : '() => n() * 2'}; return ${view}; }`,
    ).join('\n');
    const code = transform(source);
    expect(code.match(/__purity_tx__\(/g)).toHaveLength(50);
    expect(code.match(/__purity_sw__\(/g)).toHaveLength(100);
  });
});
