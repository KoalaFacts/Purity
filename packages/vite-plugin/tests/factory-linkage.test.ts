import { readFileSync } from 'node:fs';
import { generateHydrateLinked, generateLinked, parse } from '@purityjs/compiler';
import { parseSync } from 'oxc-parser';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { purity } from '../src/index.ts';

vi.mock('oxc-parser', { spy: true });
vi.mock('@purityjs/compiler', { spy: true });

const paragraph =
  "import { html } from '@purityjs/core/jit'; export const view = html`<p>${value}</p>`;";
const benchmark = readFileSync(
  new URL('../../../benchmark/apps/purity/app.ts', import.meta.url),
  'utf8',
);

describe('SV2-012 / SV2-015 — compiler-directed factory linking', () => {
  beforeEach(() => vi.clearAllMocks());

  const imports = "import { html } from '@purityjs/core/jit';";
  const parent =
    'function view(){return html`<main><section>${child()}${child()}</section></main>`}';

  it.each([
    'function child(){ return html`<i>one</i>` }',
    'const child = () => html`<i>one</i>`;',
    'const child = function(){ return html`<i>one</i>` };',
  ])('inserts known child results once for %s', (declaration) => {
    const source = imports + declaration + parent;
    for (const execution of [undefined, 'js', 'wasm'] as const) {
      const code = purity({ execution }).transform(source, 'app.ts')!.code;
      expect(code).not.toContain('watchEffectInternal');
      expect(code.match(/__purity_sw__\(/g)).toHaveLength(2);
    }
    expect(purity({ strictAot: false }).transform(source, 'app.ts')!.code).toContain(
      'watchEffectInternal',
    );
    expect(purity({ hydratable: true }).transform(source, 'app.ts')!.code).toContain(
      '__purity_renderCompiled__',
    );
  });

  it.each([
    'child = other;',
    '({ child } = other);',
    'for (child of items) view();',
    'function later(){ child = () => () => value(); }',
    'eval(code);',
  ])('checks the whole module for writes after the template in %s', (mutation) => {
    const source = imports + 'function child(){ return html`<b/>` }' + parent + mutation;
    expect(purity().transform(source, 'app.ts')!.code).toContain('watchEffectInternal');
  });

  it.each([
    'let child = () => html`<b/>`;',
    'function child(){ return () => html`<b/>` }',
    'function child(){ if(flag) return html`<i/>`; return () => other(); }',
    'function child(){ return other`<b/>` }',
    'function child(html){ return html`<b/>` }',
    'async function child(){ return html`<b/>` }',
    'function* child(){ return html`<b/>` }',
  ])('keeps dispatch for uncertain returns in %s', (declaration) => {
    expect(purity().transform(imports + declaration + parent, 'app.ts')!.code).toContain(
      'watchEffectInternal',
    );
  });

  it('rejects a shadowed factory and leaves attribute binding unchanged', () => {
    const source = imports + 'function child(){return html`<i/>`}';
    for (const usage of [
      parent.replace('view()', 'view(child)'),
      'html`<x-view .value=${child()}></x-view>`',
      'html`<p>${child?.()}</p>`',
    ]) {
      expect(purity().transform(source + usage, 'app.ts')!.code).toContain('watchEffectInternal');
    }
  });

  it('removes runtime function checks for proven getters and indexed row attributes', () => {
    const code = purity().transform(benchmark, 'app.ts')!.code;
    const factory = code
      .split('\n')
      .find((line) => line.startsWith('const __purity_tpl_') && line.includes('col-md-4'))!;
    expect(factory).toContain('__purity_sw__');
    // Only the key text can still be either a string or an object-key getter.
    expect(factory.match(/typeof /g)).toHaveLength(1);
    expect(factory).not.toContain('removeAttribute');
    expect(factory).not.toContain('if(_af');
  });

  it('removes getter dispatch after static compaction without changing the hydration ABI', () => {
    const source =
      'const make=(a,b)=>html`<section title=${()=>a()}><i>${()=>1+2}</i><b>${()=>b()}</b></section>`;';
    const code = purity().transform(source, 'app.ts')!.code;
    expect(code).not.toContain('typeof ');
    expect(code).not.toContain('_d?');
    expect(code).toContain('_w(function()');
    expect(purity({ hydratable: true }).transform(source, 'app.ts')!.code).toContain(
      '__purity_renderCompiled__',
    );
  });

  it('shares a compile-time read partition across create and hydration without emitting a runtime map', () => {
    const source =
      'const view=html`<p title=${a}>${()=>a()*2}${()=>a()+b()}${()=>b()-a()}${b}${()=>a()}</p>`;';
    const code = purity({ hydratable: true, execution: 'js' }).transform(source, 'app.ts')!.code;
    const groups = vi.mocked(generateHydrateLinked).mock.calls[0]![1];
    expect(groups).toMatchObject({ bindingGroups: [1, 1, 2, 2, 3, 1] });
    expect(generateLinked).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ bindingGroups: [1, 1, 2, 2, 3, 1] }),
    );
    expect(parseSync).toHaveBeenCalledTimes(1);
    expect(code).not.toMatch(/bindingGroups|WebAssembly/);
  });

  it('links Wasm kernels and groups to the remaining slots after constant elimination', () => {
    const source =
      'const view=html`<section title=${"fixed"}><p>${()=>1+2}</p><b>${()=>a()*2}</b><i>${()=>4}</i>${b}</section>`;';
    const code = purity({ execution: 'wasm' }).transform(source, 'app.ts')!.code;
    expect(generateLinked).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ bindingGroups: [1, 2] }),
    );
    expect(code).toContain('()=>__purity_kernel_0(a())');
    expect(code).not.toMatch(/1\+2|=>4|_v\[2\]/);
  });

  it('distinguishes row fields while folding equal reads and keeping dynamic branches independent', () => {
    const source =
      'const view=html`<div>${()=>item().id}${()=>item().id>0?"yes":"no"}${()=>item().label()}${()=>item().label()+1}${()=>a()?b():c()}${()=>a()?c():b()}</div>`;';
    const code = purity({ execution: 'wasm' }).transform(source, 'app.ts')!.code;
    expect(generateLinked).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ bindingGroups: [1, 1, 2, 2, -5, -6] }),
    );
    expect(code).not.toContain('WebAssembly');
  });

  it.each(['app.ts', 'app.js'])(
    'shares identical kernels and preserves the getter calls and outer parentheses in %s',
    (id) => {
      const source =
        'const __purity_kernel_0=1; const x=globalThis.document; const view=html`<p>${()=> (a() + b()) * 2}</p>`; const other=html`<b title=${()=> ((c()+d())*2)}></b>`;';
      const code = purity({ execution: 'wasm' }).transform(source, id)!.code;
      expect(code.match(/function __purity0_kernel_/g)).toHaveLength(1);
      expect(code).toContain('()=> __purity0_kernel_0(a(),b())');
      expect(code).toContain('()=> (__purity0_kernel_0(c(),d()))');
      expect(parseSync(id, code).errors).toHaveLength(0);
      expect(purity({ execution: 'wasm' }).transform(source, id, { ssr: true })).toEqual(
        purity().transform(source, id, { ssr: true }),
      );
    },
  );

  it('keeps callbacks, raw content, opaque expressions and observable coercion order in JS', () => {
    const source =
      'const view=html`<div @click=${()=>a()+1}><input ::value=${()=>a()+1}><textarea>${()=>a()+1}</textarea>${()=>a()*2+b()}${()=>a(1)+1}${()=>a?.()+1}${()=>obj.a()+1}${()=>a()+b()+c()}${()=>a()?b():c()}</div>`;';
    const code = purity({ execution: 'wasm' }).transform(source, 'app.ts')!.code;
    expect(code).not.toContain('WebAssembly');
    expect(code).toContain('()=>a()*2+b()');
  });

  it('avoids a shadowed platform global including escaped destructuring', () => {
    const source = 'const {global\\u0054his}=platform; const view=html`<p>${()=>a()*2}</p>`;';
    const code = purity({ execution: 'wasm' }).transform(source, 'app.ts')!.code;
    expect(code).not.toContain('WebAssembly');
    expect(code).toContain('()=>a()*2');
  });

  it('compiles nested templates independently and does not lower a callback that returns a template', () => {
    const source = 'const view=html`<div>${()=>html`<b>${()=>a()+1}</b>`}</div>`;';
    const code = purity({ execution: 'wasm' }).transform(source, 'app.ts')!.code;
    expect(code).toContain('()=>__purity_tpl_1(');
    expect(code).toContain('()=>__purity_kernel_0(a())');
    expect(code).not.toContain('html`');
  });

  it.each([
    ['paragraph', paragraph, 1],
    ['benchmark', benchmark, 3],
  ] as const)(
    'parses only the source module and emits one selected hydration factory per template in %s',
    (_fixture, source, templates) => {
      for (const [ssr, hydratable] of [
        [false, false],
        [false, true],
        [true, false],
      ] as const) {
        vi.clearAllMocks();
        const result = purity({ strictAot: true, hydratable }).transform(source, 'app.ts', { ssr });
        expect(result?.map).toBeTruthy();
        expect(vi.mocked(parseSync).mock.calls.map(([file]) => file)).toEqual(['app.ts']);
        expect(parse).toHaveBeenCalledTimes(templates);
        expect(generateHydrateLinked).toHaveBeenCalledTimes(hydratable ? templates : 0);
      }
    },
  );

  it('does not count raw content or custom-element interiors toward sharing', () => {
    const source =
      paragraph + 'const extras = html`<x-slot>${a}</x-slot><textarea>${b}</textarea>`;';
    const result = purity({ hydratable: true }).transform(source, 'single.ts');
    expect(result?.code).not.toContain('__purity_hslot__');
    expect(generateHydrateLinked).toHaveBeenCalledTimes(2);
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it('accounts for nested templates when making the module-wide decision', () => {
    const source = paragraph.replace('${value}', '${html`<b>${value}</b>`}');
    const result = purity({ hydratable: true }).transform(source, 'nested.ts');
    expect(result?.code.match(/function __purity_hslot__/g)).toHaveLength(1);
    expect(
      vi.mocked(generateHydrateLinked).mock.calls.map(([, options]) => options?.sharedSlots),
    ).toEqual([true, true]);
    expect(parse).toHaveBeenCalledTimes(2);
  });
});
