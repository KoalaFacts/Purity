import { mkdtempSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSync } from 'oxc-parser';
import { describe, expect, it, onTestFinished } from 'vite-plus/test';
import { purity, type PurityPluginOptions } from '../src/index.ts';

const source = `import './rows.css';
  import { each } from '@purityjs/core';
  import { html } from '@purityjs/core/jit';
  export const view = html\`<div class="rows" data-purity-window data-purity-row-height="32">\${each(rows, item => html\`<div>\${item}</div>\`, x => x.id)}</div>\`;`;
const fixed = '.rows { height: 320px; overflow: auto }';
const measured = '__purity_fixed__(32)';

function fixture(css = fixed, options: PurityPluginOptions = { windowedEach: true }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'purity-window-')));
  const entry = join(root, 'entry.ts');
  const sheet = join(root, 'rows.css');
  onTestFinished(() => {
    rmSync(entry, { force: true });
    rmSync(sheet, { force: true });
    rmdirSync(root);
  });
  writeFileSync(sheet, css);
  const plugin = purity(options);
  plugin.configResolved({ root, command: 'build' });
  const watched: string[] = [];
  function compile(input = source, ssr = false) {
    writeFileSync(entry, input);
    const ctx = { addWatchFile: (file: string) => watched.push(realpathSync(file)) };
    const result = plugin.transform.call(ctx, input, entry, { ssr });
    if (!result) throw new Error('Expected compiled output');
    expect(parseSync(entry, result.code).errors).toEqual([]);
    return result.code;
  }
  return { compile, plugin, watched, sheet, root };
}

describe('stylesheet window sizing', () => {
  it('requires an unambiguous row rule as well as a known scrollport', () => {
    const list = source
      .replace(
        'export const view',
        'const rows = Object.freeze(Array.from({length:1000},(_,id)=>Object.freeze({id}))); export const view',
      )
      .replace(' data-purity-row-height="32"', '')
      .replace('<div>${item}', '<div class="item">${item}');
    const css = fixed + '.item {height:32px}';
    const { compile, sheet } = fixture(css);
    expect(compile(list)).toContain('__purity_stable__(32,void 0,10,__purity_slide__)');
    writeFileSync(sheet, css.replace('32px', '40px'));
    expect(compile(list)).toContain('__purity_stable__(40,void 0,8,__purity_slide__)');
    for (const rule of [
      '.item {height:2rem}',
      '.item {height:32px !important}',
      '.item {height:32px;margin:2px}',
      '.item {height:32px} .item:hover {height:50px}',
      '.item {height:32px} .rows {row-gap:8px}',
      '@media (max-width:600px) {.item {height:32px}}',
    ]) {
      writeFileSync(sheet, fixed + rule);
      expect(compile(list), rule).toContain('__purity_window__(rows');
    }
    writeFileSync(sheet, fixed + '.item { margin:4px }');
    expect(compile(list.replace('class="item"', 'class="item" style="height:32px"'))).toContain(
      '__purity_window__(rows',
    );
  });

  it('folds a fixed scrollport to a literal and tracks stylesheet edits', () => {
    const { compile, sheet, watched } = fixture();
    const code = compile();
    expect(code).toContain('__purity_fixed__(32,void 0,10)');
    expect(code).not.toMatch(/getComputedStyle|globalThis\.inner/);
    expect(watched).toContain(sheet);
    writeFileSync(sheet, fixed.replace('320px', '321px'));
    expect(compile()).toContain('__purity_fixed__(32,void 0,11)');
  });

  it('uses viewport dimensions only when the generated reference is safe', () => {
    const { compile } = fixture(`${fixed} @media (max-width: 600px) { .rows { height: 160px } }`);
    const code = compile();
    expect(code).toContain('globalThis.innerWidth');
    expect(code).not.toContain('getComputedStyle');
    expect(compile(source.replace('view = ', 'view = globalThis => '))).toContain(measured);
  });

  it.each([
    '.rows { height: 320px }',
    '.rows { height: var(--size); overflow: auto }',
    '.rows { height: 320px; overflow: hidden }',
    '.rows { height: 320px; overflow: auto; height: 640px }',
    '.rows { height: 320px; overflow: auto',
    `${fixed} .rows.active { height: 100px }`,
    `${fixed} main > div { block-size: 12rem }`,
    `${fixed} [data-purity-row-height = "32"] { height: 64px }`,
    `${fixed} :is([data-purity-window], .alt) { height: 64px }`,
    `${fixed} div:not(.foo, .bar) { height: 64px }`,
    `${fixed} .rows { padding-block: 16px }`,
    `${fixed} @media (max-width: 600px) { .rows { max-height: 100px } }`,
    `${fixed} @media (max-width: 600px) { .rows { height: 100px; min-height: 200px } }`,
    `${fixed} @supports (height: 1dvh) { .rows { height: 100px } }`,
    `${fixed} @media (orientation: portrait) { .rows { height: 100px } }`,
    `@import './another.css'; ${fixed}`,
  ])('leaves uncertain geometry to measurement for %s', (css) => {
    expect(fixture(css).compile()).toContain(measured);
  });

  it('subtracts one static header only for a direct, zero-spacing table', () => {
    const css = fixed + ' table {border-spacing:0} th {height: 32px}';
    const { compile } = fixture(css);
    const table = source
      .replace(
        'data-purity-window',
        '><table><thead><tr><th>ID</th></tr></thead><tbody data-purity-window',
      )
      .replace('<div>${item}</div>', '<tr><td>${item}</td></tr>')
      .replace('}</div>', '}</tbody></table></div>');
    expect(compile(table)).toContain('__purity_fixed__(32,"tbody",9)');
    const inferred = fixture(css + ' tbody td {height:32px}').compile(
      table
        .replace(' data-purity-row-height="32"', '')
        .replace(
          'export const view',
          'const rows = Object.freeze(Array.from({length: 100}, (_,id) => Object.freeze({id}))); export const view',
        )
        .replace('${item}', '${() => item().id}'),
    );
    expect(inferred).toContain('__purity_element__(32,"tbody",9,__purity_elements__)');
    expect(inferred).not.toContain('__purity_watch__');
    const fallback = '__purity_fixed__(32,"tbody")';
    for (const changed of [
      table.replace('<table>', '<span>title</span><table>'),
      table.replace('<thead>', '<caption>items</caption><thead>'),
      table.replace('ID', '${label}'),
      table.replace('<th>', '<th style="height:64px">'),
      table.replace('class="rows"', 'class="rows" style="max-height:100px"'),
    ])
      expect(compile(changed)).toContain(fallback);
    expect(fixture(css.replace('spacing:0', 'spacing:1px')).compile(table)).toContain(fallback);
    expect(fixture(css + 'th:first-child {height:64px}').compile(table)).toContain(fallback);
    expect(fixture(css + 'th:not(.foo, .bar) {height:64px}').compile(table)).toContain(fallback);
  });

  it('never copies unknown CSS terms or conditions into emitted JavaScript', () => {
    for (const css of [
      '.rows { overflow:auto; height:calc(100vh - var(--untrusted)) }',
      `${fixed} @media (max-width: 600px) and (untrusted) {.rows {height: 1px}}`,
    ]) {
      const code = fixture(css).compile();
      expect(code).toContain(measured);
      expect(code).not.toContain('untrusted');
    }
  });

  it('respects explicit hints, inline styles and dynamic attributes', () => {
    const { compile } = fixture();
    const withAttrs = (attrs: string) => compile(source.replace('class="rows"', attrs));
    expect(withAttrs('class="rows" data-purity-window-height="--body"')).toContain(
      'getPropertyValue("--body")',
    );
    expect(withAttrs('class="rows" style="height:64px;overflow:auto"')).toContain(
      '__purity_fixed__(32,void 0,2)',
    );
    expect(withAttrs('class="rows" style=${style}')).toContain(measured);
    expect(withAttrs('class=${name}')).toContain(measured);
  });

  it('accepts only local side-effect imports within the build root', () => {
    const { compile, plugin, watched } = fixture();
    for (const input of [
      source.replace('./rows.css', './rows.css?inline'),
      source.replace("import './rows.css'", "import css from './rows.css'"),
      `import './another.css'; ${source}`,
    ])
      expect(compile(input)).toContain(measured);
    plugin.configResolved({ root: fixture().root, command: 'build' });
    expect(compile()).toContain(measured);
    expect(watched).toEqual([]);
  });

  it('restricts stylesheet analysis to marked strict client builds', () => {
    const { compile, plugin, root, watched } = fixture();
    expect(compile(source.replace('data-purity-window', ''))).not.toContain('__purity_fixed__');
    expect(compile(source, true)).not.toContain('__purity_fixed__');
    plugin.configResolved({ root, command: 'serve' });
    expect(compile()).toContain(measured);
    expect(watched).toEqual([]);
    for (const options of [{ windowedEach: false }, { hydratable: true }, { strictAot: false }]) {
      const app = fixture(fixed, { windowedEach: true, ...options });
      expect(app.compile()).not.toContain('__purity_fixed__');
      expect(app.watched).toEqual([]);
    }
  });
});
