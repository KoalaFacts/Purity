import { describe, expect, it } from 'vite-plus/test';
import { purity } from '../src/index.ts';

const generated = 'Object.freeze(Array.from({length: 512}, (_,i) => Object.freeze({id: 1000-i})))';
const filtered = 'Object.freeze(rows.filter(r => r.id === id))';
const app = `import {each} from '@purityjs/core';
import {compute as memo} from '@purityjs/signals';
import {html} from '@purityjs/core/jit';
const rows = ${generated};
const matches = memo(() => {
  const id = selected();
  return id ? ${filtered} : rows;
});
export const view = html\`<div data-purity-window style="height:320px;overflow:auto">\${each(matches,
  item => html\`<div style="height:32px">\${item}</div>\`, x => x.id)}</div>\`;`;

function compile(input: string, incrementalFilter = false) {
  return purity({ windowedEach: true, keyedSelection: false, incrementalFilter }).transform(
    input,
    'app.ts',
  )!.code;
}

describe('stable window sources', () => {
  it('retains a frozen filter with or without the filter transform', () => {
    for (const input of [app, app.replace(`id ? ${filtered} : rows`, filtered)]) {
      expect(compile(input)).toContain('__purity_stable__(32,void 0,10,__purity_slide__)(matches');
      const refined = compile(input, true);
      expect(refined).toContain('__purity_refine__');
      expect(refined).toContain('Object.freeze((__purity_filter__');
      expect(refined).toContain('__purity_stable__(32,void 0,10,__purity_slide__)(matches');
    }
  });

  it.each([
    app.replace(filtered, 'rows.filter(r => r.id === id)'),
    app.replace(': rows;', ': other;'),
    app.replace('rows.filter', 'other.filter'),
    app.replace('rows.filter', 'rows.map'),
    app.replace('rows.filter', 'rows?.filter'),
    app.replace('rows.filter', '...rows.filter'),
    app.replace('memo(()', 'memo(async ()'),
    app.replace('@purityjs/signals', 'not-purity'),
    app.replace('const id', 'const rows = other;const id'),
    app.replace('(_,i)', '(_,i,j = (i=0))'),
    app.replace('id: 1000-i', 'x: (i=0), id:i'),
    app.replace('const rows', 'const alias = Array; alias.from = unknown;const rows'),
    app.replace('const rows', 'Object.freeze = unknown; const rows'),
    app.replace('const rows', 'globalThis["Array"].from = unknown; const rows'),
    app.replace(generated, 'Object.freeze(...arrays)'),
    app.replace('(_,i) =>', 'async (_,i) =>'),
    app.replace('length: 512', 'length: 2.5'),
  ])('keeps the measured path for uncertain sources %#', (input) => {
    expect(compile(input)).toContain('__purity_window__(matches');
  });
});
