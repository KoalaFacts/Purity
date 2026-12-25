// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';
import { generateHydrateLinked, generateLinked, parse } from '../src/index.ts';

// Exercise generated factories independently of the runtime scheduler. The
// helpers here only handle the single-root, single-text-slot fixtures below.
function mount(code: string, values: unknown[], host?: HTMLElement) {
  const effects: Array<() => void> = [];
  const watch = (effect: () => void) => {
    effects.push(effect);
    effect();
  };
  const factory = new Function(
    '__purity_sw__',
    '__purity_tmpl__',
    '__purity_hslot__',
    `return ${code}`,
  )(
    (text: Text, value: unknown) => {
      text.data = String(value);
      return text;
    },
    (html: string) => {
      const t = document.createElement('template');
      t.innerHTML = html;
      return () => t.content.firstChild!.cloneNode(true);
    },
    (open: Comment, slots: unknown[], index: number) => {
      const text = open.nextSibling!;
      return [text.nextSibling, slots[index], typeof slots[index] === 'function', text];
    },
  );
  const result = factory(values, watch, host);
  const el: HTMLElement = host ? host.firstElementChild! : result;
  return { effects, el };
}

describe('AOT binding groups', () => {
  it.each(['simple', 'complex', 'inline hydration', 'shared hydration'])(
    'partitions reads by interpolation and preserves event setup for %s',
    (mode) => {
      const nested = mode !== 'simple';
      const ast = parse([
        '<section title=',
        ' @click=',
        ' class=',
        nested ? '><b>' : '>',
        nested ? '</b></section>' : '</section>',
      ]);
      const opts = { metadata: true, bindingGroups: [7, 0, 7, 912345] } as const;
      const host = mode.endsWith('hydration') ? document.createElement('div') : undefined;
      if (host) host.innerHTML = '<section><b><!--[-->old<!--]--></b></section>';
      const initial = host?.querySelector('b')?.childNodes[1];
      const factory = host
        ? generateHydrateLinked(ast, { ...opts, sharedSlots: mode === 'shared hydration' })
        : generateLinked(ast, opts);
      expect(factory.code).not.toContain('912345');
      const title = vi.fn(() => 'title');
      const click = vi.fn();
      const style = vi.fn(() => 'style');
      let value = 'first';
      const label = vi.fn(() => value);
      const { effects, el } = mount(factory.code, [title, click, style, label], host);
      expect(effects).toHaveLength(2);
      expect([el.title, el.className, el.textContent]).toEqual(['title', 'style', 'first']);
      expect(click).not.toHaveBeenCalled();
      value = 'second';
      effects[1]();
      expect(el.textContent).toBe('second');
      if (host) expect(el.querySelector('b')!.childNodes[1]).toBe(initial);
      expect(title).toHaveBeenCalledOnce();
      expect(style).toHaveBeenCalledOnce();
      expect(label).toHaveBeenCalledTimes(2);
      effects[0]();
      expect(title).toHaveBeenCalledTimes(2);
      expect(style).toHaveBeenCalledTimes(2);
      expect(label).toHaveBeenCalledTimes(2);
      el.click();
      expect(click).toHaveBeenCalledOnce();
    },
  );

  it('keeps nonconsecutive reads ordered and folds by default', () => {
    const ast = parse(['<p title=', ' class=', ' id=', '></p>']);
    for (const bindingGroups of [undefined, [1, 2, 1]]) {
      const reads: string[] = [];
      const values = ['a', 'b', 'c'].map((s) => () => reads.push(s));
      const { code } = generateLinked(ast, { metadata: true, bindingGroups });
      const { effects } = mount(code, values);
      expect(reads).toEqual(['a', 'b', 'c']);
      expect(effects).toHaveLength(bindingGroups ? 3 : 1);
    }
  });

  it('stops earlier watches if a later group throws during setup without an owner', () => {
    const ast = parse(['<p title=', ' class=', ' lang=', ' id=', '></p>']);
    const options = { metadata: true, bindingGroups: [0, 1, 2, 3] } as const;
    for (const hydrate of [false, true]) {
      const { code } = hydrate ? generateHydrateLinked(ast, options) : generateLinked(ast, options);
      const host = document.createElement('div');
      host.innerHTML = '<p></p>';
      const active = new Set<() => void>();
      const watch = (effect: () => void) => {
        effect();
        active.add(effect);
        return () => active.delete(effect);
      };
      const fail = () => {
        throw new Error('failed read');
      };
      const factory = new Function(`return ${code}`)();
      expect(() =>
        factory([() => 'a', 'constant', () => 'en', fail], watch, hydrate ? host : undefined),
      ).toThrow('failed read');
      expect(active.size).toBe(0);
    }
  });

  it('skips constant-only groups and keeps two-way binding independent', () => {
    const ast = parse(['<input ::value=', ' title=', ' class=', '>']);
    const { code } = generateLinked(ast, { metadata: true, bindingGroups: [1, 1, 2] });
    const model = vi.fn((_value?: string) => 'initial');
    const { effects, el } = mount(code, [model, () => 'current', 'constant']);
    expect(effects).toHaveLength(2);
    expect(el.className).toBe('constant');
    effects[1]();
    expect(model).toHaveBeenCalledOnce();
    const input = el as HTMLInputElement;
    expect(input.value).toBe('initial');
    input.value = 'changed';
    input.dispatchEvent(new Event('input'));
    expect(model).toHaveBeenLastCalledWith('changed');
  });
});
