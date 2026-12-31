import { parse, type ElementNode } from '@purityjs/compiler';
import { parse as stylesheet } from 'postcss';
import { describe, expect, it } from 'vite-plus/test';
import { windowCapacity, type WindowStyles } from '../src/window-styles.ts';

function formula(css: string, stride: number, header = 0) {
  const table = '<table><thead><tr><th>ID</th></tr></thead><tbody></tbody></table>';
  const port = parse([`<div class="rows">${header ? table : ''}</div>`]).children[0] as ElementNode;
  const parent = port.children[0] as ElementNode | undefined;
  const body = parent?.children[1] as ElementNode | undefined;
  const styles: WindowStyles = [];
  stylesheet(
    `.rows {overflow:auto} table {border-spacing:0} th {height:${header}px} ${css}`,
  ).walkRules((rule) => {
    styles.push(rule);
  });
  const result = windowCapacity(styles, body ?? port, parent, port, stride, true);
  if (typeof result !== 'object') throw Error('Expected a viewport formula');
  const run = new Function('globalThis', `return ${result.expression}`);
  return {
    code: result.expression,
    rows: (innerWidth: number, innerHeight: number) => run({ innerWidth, innerHeight, Math }),
  };
}

describe('responsive window arithmetic', () => {
  it('folds complementary bounds while preserving the CSS pixel rounding boundary', () => {
    const { code, rows } = formula(
      `
      .rows {max-height:clamp(400px, calc(100dvh - 345px), 850px)}
      @media (max-width:840px) {.rows {max-height:clamp(220px, 52dvh, 480px)}}
      @media (max-height:770px) and (min-width:841px) {.rows {max-height:max(312px, calc(100dvh - 300px))}}
    `,
      60,
      41,
    );
    expect(code.length).toBeLessThan(195);
    expect(code).not.toMatch(/841|400|round/);
    for (const w of [390, 840, 841, 1280]) {
      for (const h of [0, 399, 612, 656, 657, 720, 770, 771, 800, 1195, 2000]) {
        const height =
          w <= 840
            ? Math.max(220, Math.min(480, (h * 52) / 100))
            : h <= 770
              ? Math.max(312, h - 300)
              : Math.max(400, Math.min(850, h - 345));
        expect(rows(w, h)).toBe(Math.ceil((Math.round(height) - 41) / 60));
      }
    }
  });

  it('keeps pixel ties, negative bias and a zero floor on very short viewports', () => {
    const { code, rows } = formula('.rows {height:calc(25vh - 27px)}', 7, 41);
    expect(code).not.toContain('innerWidth');
    for (let h = 0; h < 600; h++) {
      expect(rows(0, h)).toBe(Math.max(0, Math.ceil((Math.round(h / 4 - 27) - 41) / 7)));
    }
  });

  it('folds pixel-only branches and reads only the tested dimension', () => {
    const { code, rows } = formula(
      `.rows {height:201px}
      @media (min-width:300px) {.rows {height:100px}}`,
      20,
    );
    expect(code).not.toMatch(/innerHeight|Math/);
    expect([rows(299, 0), rows(300, 0)]).toEqual([11, 5]);
  });

  it('retains a reachable floor after a compound media query', () => {
    const { rows } = formula(
      `.rows {height:clamp(201px, 50vh, 400px)}
      @media (max-height:450px) and (max-width:800px) {.rows {height:100px}}`,
      20,
    );
    expect(rows(801, 320)).toBe(11);
    expect(rows(800, 320)).toBe(5);
  });

  it.each([599, 600, 601, 602])('preserves overlap and gaps at min-width %i', (start) => {
    const { rows } = formula(
      `.rows {height: 300px}
      @media (max-width:600px) {.rows {height:100px}}
      @media (min-width:${start}px) and (max-height:400px) {.rows {height:200px}}`,
      20,
    );
    for (const w of [599, 600, 601, 602])
      for (const h of [400, 401]) {
        expect(rows(w, h)).toBe(w >= start && h <= 400 ? 10 : w <= 600 ? 5 : 15);
      }
  });
});
