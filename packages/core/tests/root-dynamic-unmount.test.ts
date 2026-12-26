// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';
import { state, watch } from '@purityjs/signals';
import { mount } from '../src/component.ts';
import { each, list, match } from '../src/control.ts';
import { html } from '../src/compiler/compile.ts';
import { component } from '../src/elements.ts';

const tick = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe('dynamic root ownership', () => {
  for (const kind of ['each', 'list'] as const) {
    it(`leaves retired ${kind} roots alone after clear, refill and unmount`, async () => {
      const rows = state(Array.from({ length: 40 }, (_, i) => i));
      const host = document.createElement('main');
      const other = document.createElement('aside');
      const app = mount(
        () =>
          kind === 'each'
            ? each(rows, () => document.createElement('span'))
            : list('span', rows, String),
        host,
      );
      const original = host.firstChild!;
      rows([]);
      await tick();
      expect(original.parentNode).toBeNull();
      other.append(original);
      rows([101, 102]);
      await tick();
      expect(host.children.length).toBe(2);
      app.unmount();
      expect(host.childNodes.length).toBe(0);
      expect(other.firstChild).toBe(original);
    });
  }

  it('retains root ownership when a watcher stops after reordering its list', async () => {
    const host = document.createElement('main');
    const rows = state([1, 2]);
    let stop!: () => void;
    const app = mount(() => {
      let result!: DocumentFragment;
      stop = watch(() => {
        result = each(rows, (item) => String(item()));
      });
      return result;
    }, host);
    rows([2, 1]);
    await tick();
    stop();
    expect(host.textContent).toBe('21');
    app.unmount();
    expect(host.childNodes).toHaveLength(0);
  });

  it('uses one bulk removal on unmount after a large refill', async () => {
    const rows = state<number[]>([]);
    const host = document.createElement('main');
    const app = mount(() => each(rows, () => document.createElement('span')), host);
    rows(Array.from({ length: 40 }, (_, i) => i));
    await tick();
    expect(host.children).toHaveLength(40);
    const replace = vi.spyOn(host, 'replaceChildren');
    app.unmount();
    expect(replace).toHaveBeenCalledExactlyOnceWith();
    expect(host.childNodes).toHaveLength(0);
  });

  it('keeps static roots when snapshots contain empty and multi-root rows', async () => {
    const host = document.createElement('main');
    const sibling = document.createElement('button');
    const other = document.createElement('aside');
    const rows = state([0, 1, 2]);
    const app = mount(() => {
      const output = each(rows, (item) => {
        const pair = document.createDocumentFragment();
        if (item()) pair.append(document.createElement('i'), document.createElement('b'));
        return pair;
      });
      output.insertBefore(sibling, output.childNodes[2]);
      return output;
    }, host);
    const retired = [...host.querySelectorAll('i,b')];
    rows([]);
    await tick();
    expect([...host.children]).toEqual([sibling]);
    other.append(...retired);
    app.unmount();
    expect([...other.children]).toEqual(retired);
    expect(host.childNodes).toHaveLength(0);
  });

  it('reorders NaN and signed-zero keys without replacing their rows', async () => {
    const values = state([Number.NaN, -0]);
    const host = document.createElement('div');
    const mounted = mount(
      () =>
        each(values, (item) => {
          const node = document.createElement('span');
          node.textContent = Number.isNaN(item()) ? 'nan' : 'zero';
          return node;
        }) as DocumentFragment,
      host,
    );
    const [nan, zero] = host.querySelectorAll('span');
    values([0, Number.NaN]);
    await tick();
    expect([...host.querySelectorAll('span')]).toEqual([zero, nan]);
    mounted.unmount();
    expect(host.childNodes).toHaveLength(0);
  });

  for (const kind of ['each', 'list', 'match'] as const) {
    it(`unmounts current ${kind} nodes after a root update`, async () => {
      const value = state('a');
      const host = document.createElement('div');
      const render = () => {
        if (kind === 'list')
          return list(
            'span',
            () => [value()],
            (item) => item,
          );
        if (kind === 'each')
          return each(
            () => [value()],
            (item) => {
              const node = document.createElement('span');
              node.textContent = item();
              return node;
            },
          );
        return match(value, {
          a: () => document.createTextNode('a'),
          b: () => document.createTextNode('b'),
        });
      };
      const mounted = mount(render as () => DocumentFragment, host);
      value('b');
      await tick();
      expect(host.textContent).toBe('b');
      const sibling = document.createElement('aside');
      host.appendChild(sibling);
      mounted.unmount();
      expect(host.childNodes.length).toBe(1);
      expect(host.firstChild).toBe(sibling);
    });
  }

  it('removes updated nested list nodes when their matching branch changes', async () => {
    const visible = state(true);
    const value = state('a');
    const host = document.createElement('div');
    const mounted = mount(
      () =>
        match(visible, {
          true: () =>
            each(
              () => [value()],
              (item) => {
                const node = document.createElement('span');
                node.textContent = item();
                return node;
              },
            ),
          false: () => document.createTextNode('done'),
        }) as DocumentFragment,
      host,
    );
    value('b');
    await tick();
    expect(host.textContent).toBe('b');
    visible(false);
    await tick();
    expect(host.textContent).toBe('done');
    mounted.unmount();
    expect(host.childNodes).toHaveLength(0);
  });

  it('unmounts nodes inserted by a root template slot after an update', async () => {
    const showNode = state(false);
    const host = document.createElement('div');
    const node = document.createElement('span');
    node.textContent = 'node';
    const mounted = mount(() => html`${() => (showNode() ? node : 'text')}`, host);
    showNode(true);
    await tick();
    expect(host.textContent).toBe('node');
    const unrelated = document.createElement('aside');
    host.appendChild(unrelated);
    mounted.unmount();
    expect(host.childNodes.length).toBe(1);
    expect(host.firstChild).toBe(unrelated);
  });

  it('unmounts updated root slots returned by a child component factory', async () => {
    const showNode = state(false);
    const node = document.createElement('span');
    node.textContent = 'node';
    const Child = component(
      'p-dynamic-root-slot',
      () => html`${() => (showNode() ? node : 'text')}`,
    );
    const host = document.createElement('div');
    const mounted = mount(() => Child({}), host);
    showNode(true);
    await tick();
    expect(host.textContent).toBe('node');
    mounted.unmount();
    expect(host.childNodes).toHaveLength(0);
  });

  it('removes updated template slot nodes when their matching branch changes', async () => {
    const visible = state(true);
    const showNode = state(false);
    const node = document.createElement('span');
    node.textContent = 'node';
    const host = document.createElement('div');
    const mounted = mount(
      () =>
        match(visible, {
          true: () => html`${() => (showNode() ? node : 'text')}`,
          false: () => document.createTextNode('done'),
        }) as DocumentFragment,
      host,
    );
    showNode(true);
    await tick();
    visible(false);
    await tick();
    expect(host.textContent).toBe('done');
    mounted.unmount();
    expect(host.childNodes).toHaveLength(0);
  });

  it('keeps nested match ownership correct across slot and branch changes', async () => {
    const outer = state(true);
    const inner = state(true);
    const showNode = state(false);
    const node = document.createElement('span');
    node.textContent = 'node';
    const host = document.createElement('div');
    const mounted = mount(
      () =>
        match(outer, {
          true: () =>
            match(inner, {
              true: () => html`${() => (showNode() ? node : 'text')}`,
              false: () => document.createTextNode('inner'),
            }),
          false: () => document.createTextNode('outer'),
        }) as DocumentFragment,
      host,
    );
    showNode(true);
    await tick();
    expect(host.textContent).toBe('node');
    inner(false);
    await tick();
    expect(host.textContent).toBe('inner');
    outer(false);
    await tick();
    expect(host.textContent).toBe('outer');
    mounted.unmount();
    expect(host.childNodes).toHaveLength(0);
  });

  it('reorders list rows whose root template slots have replaced their nodes', async () => {
    const values = state(['a', 'b']);
    const showNode = state(false);
    const host = document.createElement('div');
    const created = new Map<string, HTMLElement>();
    const mounted = mount(
      () =>
        each(values, (item) => {
          const node = document.createElement('span');
          node.textContent = item();
          created.set(item(), node);
          return html`${() => (showNode() ? node : item())}`;
        }) as DocumentFragment,
      host,
    );
    showNode(true);
    await tick();
    expect(host.textContent).toBe('ab');
    values(['b', 'a']);
    await tick();
    expect(host.textContent).toBe('ba');
    expect([...host.querySelectorAll('span')]).toEqual([created.get('b'), created.get('a')]);
    mounted.unmount();
    expect(host.childNodes).toHaveLength(0);
  });

  it('reorders outer rows after nested root lists change their nodes', async () => {
    const outer = state(['a', 'b']);
    const suffixes = state(['1']);
    const host = document.createElement('div');
    const mounted = mount(
      () =>
        each(
          outer,
          (item) =>
            each(
              () => suffixes(),
              (suffix) => `${item()}${suffix()}`,
            ) as DocumentFragment,
        ) as DocumentFragment,
      host,
    );
    suffixes(['1', '2']);
    await tick();
    expect(host.textContent).toBe('a1a2b1b2');
    outer(['b', 'a']);
    await tick();
    expect(host.textContent).toBe('b1b2a1a2');
    mounted.unmount();
    expect(host.childNodes).toHaveLength(0);
  });

  it('tracks nested root lists that start empty', async () => {
    const outer = state(['a', 'b']);
    const suffixes = state<string[]>([]);
    const host = document.createElement('div');
    const mounted = mount(
      () =>
        each(
          outer,
          (item) => each(suffixes, (suffix) => `${item()}${suffix()}`) as DocumentFragment,
        ) as DocumentFragment,
      host,
    );
    suffixes(['1', '2']);
    await tick();
    outer(['b', 'a']);
    await tick();
    expect(host.textContent).toBe('b1b2a1a2');
    mounted.unmount();
    expect(host.childNodes).toHaveLength(0);
  });
});
