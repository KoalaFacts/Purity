import { describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { state, watch } from '@purityjs/signals';
import { mount, onDispose } from '../src/component.ts';
import { elementWindow, windowSlide } from '@purity-test/vite-plugin/window-slide';
import type { EachState, KeyedEntry, RowOps } from '../src/control.ts';
import { type elementEach, fixedEach, stableEach, virtualEach } from '../src/virtual.ts';

const tick = () => new Promise<void>((resolve) => queueMicrotask(resolve));

interface Row {
  id: number;
  label: string;
}

// SV2-008 slice 2: virtualEach() hands its row renderer the same current-position
// accessor as each(): the row's index in the full source list (not its index in
// the rendered window), updated on every reconcile without re-rendering the row.
function renderRows(rows: ReturnType<typeof state<Row[]>>, log?: string[]) {
  const host = document.createElement('ul');
  host.style.cssText = 'height:960px;overflow-y:auto';
  Object.defineProperty(host, 'clientHeight', { configurable: true, value: 960 });
  document.body.appendChild(host);
  let renders = 0;
  const { unmount } = mount(
    () =>
      virtualEach(
        rows,
        (row, _index, position) => {
          renders++;
          const li = document.createElement('li');
          const input = document.createElement('input');
          const span = document.createElement('span');
          li.append(span, input);
          watch(() => {
            span.textContent = `${position() + 1}. ${row().label}`;
          });
          onDispose(() => log?.push(`dispose ${row().id}`));
          (li as HTMLLIElement & { at?: () => number }).at = position;
          return li;
        },
        (row) => row.id,
      ) as DocumentFragment,
    host,
  );
  return {
    host,
    unmount: () => {
      unmount();
      host.remove();
    },
    renders: () => renders,
  };
}

const texts = (host: Element) => [...host.querySelectorAll('span')].map((s) => s.textContent);
const rowsOf = (n: number, from = 0): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: from + i, label: `r${from + i}` }));

describe('virtualEach() current position (SV2-008 slice 2)', () => {
  it('keeps observed roots current on replacement and clear while the viewport is hidden', async () => {
    const observed = new Set<Element>();
    const view = document.defaultView!;
    const previous = Object.getOwnPropertyDescriptor(view, 'ResizeObserver');
    Object.defineProperty(view, 'ResizeObserver', {
      configurable: true,
      value: class {
        observe(node: Element) {
          observed.add(node);
        }
        unobserve(node: Element) {
          observed.delete(node);
        }
        disconnect() {
          observed.clear();
        }
      },
    });
    onTestFinished(() => {
      if (previous) Object.defineProperty(view, 'ResizeObserver', previous);
      else Reflect.deleteProperty(view, 'ResizeObserver');
    });
    const rows = state(rowsOf(3));
    const { host, unmount } = renderRows(rows);
    try {
      await tick();
      expect(observed.size).toBe(4);
      Object.defineProperty(host, 'clientHeight', { value: 0 });
      const first = host.querySelector('span')!.parentElement!;
      rows(rowsOf(3, 1));
      await vi.waitFor(() => {
        expect(observed.has(first)).toBe(false);
        expect(observed).toEqual(
          new Set([
            host,
            ...Array.from(host.querySelectorAll('span'), (span) => span.parentElement),
          ]),
        );
      });
      rows([]);
      await vi.waitFor(() => expect([...observed]).toEqual([host]));
    } finally {
      unmount();
    }
    expect(observed.size).toBe(0);
  });

  it('shows the first window in the data flush after the empty viewport was measured', async () => {
    const rows = state<Row[]>([]);
    const { host, unmount } = renderRows(rows);
    try {
      await tick();
      expect(texts(host)).toEqual([]);
      for (const first of [1, 101]) {
        rows(rowsOf(1000, first));
        await tick();
        expect(texts(host)[0]).toBe(`1. r${first}`);
        expect(texts(host).length).toBeLessThan(100);
        rows([]);
        await tick();
        expect(texts(host)).toEqual([]);
      }
    } finally {
      unmount();
    }
  });

  it('passes a position accessor that follows keyed prepend and reverse', async () => {
    const rows = state<Row[]>(rowsOf(3, 1));
    const { host, renders, unmount } = renderRows(rows);
    await tick();
    expect(texts(host)).toEqual(['1. r1', '2. r2', '3. r3']);
    const [li1, li2, li3] = [...host.querySelectorAll('li:not([data-purity-window-spacer])')];
    host.querySelectorAll('input')[1].value = 'typed';
    expect(renders()).toBe(3);

    // Same length: the window covers every row, so only positions change.
    rows([{ id: 0, label: 'r0' }, rows()[0], rows()[1]]);
    await tick();
    expect(texts(host)).toEqual(['1. r0', '2. r1', '3. r2']);
    const after = [...host.querySelectorAll('li:not([data-purity-window-spacer])')];
    expect(after.slice(1)).toEqual([li1, li2]);
    expect(li3.isConnected).toBe(false);

    rows([...rows()].reverse());
    await tick();
    expect(texts(host)).toEqual(['1. r2', '2. r1', '3. r0']);
    expect(host.querySelectorAll('input')[0].value).toBe('typed');
    expect(renders()).toBe(4);
    unmount();
  });

  it('updates retained rows to their new source index after rows before them are removed', async () => {
    const rows = state<Row[]>(rowsOf(100));
    const { host, unmount } = renderRows(rows);
    await tick();
    const first = host.querySelector('li:not([data-purity-window-spacer])') as HTMLLIElement & {
      at: () => number;
    };
    expect(first.at()).toBe(0);
    // Drop the first 70 rows: the retained rows keep their nodes and their
    // positions shift to their new source indices.
    const retained = [...host.querySelectorAll('li:not([data-purity-window-spacer])')].slice(
      30,
    ) as (HTMLLIElement & { at: () => number })[];
    const before = retained.map((li) => li.at());
    rows(rows().slice(10));
    await tick();
    expect(retained.map((li) => li.at())).toEqual(before.map((p) => p - 10));
    expect(texts(host)[0]).toBe('1. r10');
    unmount();
  });

  it('reports the source-list index, not the window index, after scrolling', async () => {
    // jsdom has no layout: stub the viewport, row and spacer boxes (24px rows).
    const settle = async () => {
      await new Promise<void>((r) => setTimeout(r, 80));
      await tick();
      await tick();
    };
    const items = state(Array.from({ length: 100 }, (_, i) => i));
    const host = document.createElement('ul');
    host.style.cssText = 'height:96px;overflow-y:auto';
    Object.defineProperty(host, 'clientHeight', { configurable: true, value: 96 });
    host.getBoundingClientRect = () => new DOMRect(0, 0, 200, 96);
    document.body.appendChild(host);
    const { unmount } = mount(
      () =>
        virtualEach(
          items,
          (item, _index, position) => {
            const li = document.createElement('li') as HTMLLIElement & { at?: () => number };
            li.textContent = String(item());
            li.at = position;
            li.getBoundingClientRect = () =>
              new DOMRect(0, position() * 24 - host.scrollTop, 200, 24);
            return li;
          },
          (item) => item,
        ) as DocumentFragment,
      host,
    );
    await tick();
    await tick();
    const top = host.querySelector<HTMLElement>('[data-purity-window-spacer]')!;
    top.getBoundingClientRect = () => new DOMRect(0, -host.scrollTop, 200, 0);
    host.scrollTop = 1200;
    host.dispatchEvent(new Event('scroll'));
    await settle();

    const rowsNow = () =>
      [...host.querySelectorAll('li:not([data-purity-window-spacer])')] as (HTMLLIElement & {
        at: () => number;
      })[];
    const first = rowsNow()[0];
    const value = Number(first.textContent);
    expect(value).toBeGreaterThan(30);
    expect(first.at()).toBe(value);

    // Prepend before the window: the visible row keeps its node and shifts by one.
    items([-1, ...items()]);
    await settle();
    expect(first.isConnected).toBe(true);
    expect(first.at()).toBe(value + 1);
    unmount();
    host.remove();
  });

  it('keeps the position lazy and stops updating removed rows', async () => {
    const log: string[] = [];
    const rows = state<Row[]>(rowsOf(3, 1));
    const { host, unmount } = renderRows(rows, log);
    await tick();
    const second = host.querySelectorAll(
      'li:not([data-purity-window-spacer])',
    )[1] as HTMLLIElement & {
      at: () => number;
    };
    rows([rows()[0], rows()[2]]);
    await tick();
    expect(log).toEqual(['dispose 2']);
    expect(texts(host)).toEqual(['1. r1', '2. r3']);
    rows([{ id: 9, label: 'r9' }, ...rows()]);
    await tick();
    expect(second.at()).toBe(1);
    unmount();
    expect(log.sort()).toEqual(['dispose 1', 'dispose 2', 'dispose 3', 'dispose 9']);
  });
});

describe('fixed-height windows (SV2-008, SV2-015)', () => {
  it('commits only complete element windows, including after a wrapped slide', () => {
    type Update = Parameters<typeof elementEach>[3];
    const update: Update = new Function('return ' + elementWindow('update'))();
    const live: Parameters<Update>[0] = { entries: [], keys: [], keyToEntry: new Map() };
    const host = document.createElement('div');
    const bottom = document.createElement('div');
    host.append(bottom);
    const rows = rowsOf(12);
    const observe = vi.fn();
    const release = vi.fn();
    let fail = -1;
    const commit = (items: Row[], start = 0, previous = -1, count = 3) =>
      update(
        live,
        items,
        start,
        start + count,
        previous,
        bottom,
        (row) => row.id,
        (row) => {
          if (row.id === fail) throw Error('interrupted row');
          const node = document.createElement('span');
          node.textContent = row.label;
          return node;
        },
        observe,
        release,
      );
    commit(rows);
    const [zero, one, two] = live.entries;
    commit(rows, 1, 0);
    const three = live.entries[0];
    expect(observe).toHaveBeenLastCalledWith(three);
    expect(release).toHaveBeenCalledExactlyOnceWith(zero);
    const { entries, keys, keyToEntry } = live;
    observe.mockClear();
    release.mockClear();
    for (const [start, id] of [
      [2, 4],
      [7, 8],
    ]) {
      fail = id;
      expect(() => commit(rows, start, 1)).toThrow('interrupted row');
      expect(live.entries).toBe(entries);
      expect(live.keys).toBe(keys);
      expect(live.keyToEntry).toBe(keyToEntry);
      expect(live.head).toBe(1);
      expect(keys).toEqual([3, 1, 2]);
      expect(keyToEntry.size).toBe(3);
      [one, two, three].forEach((node, i) => {
        expect(host.children[i]).toBe(node);
        expect(keyToEntry.get(i + 1)).toBe(node);
      });
      expect(observe).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    }
    commit([rows[0], rows[2], rows[3]]);
    expect(host.textContent).toBe('r0r2r3');
    expect(host.children[1]).toBe(two);
    expect(host.children[2]).toBe(three);
    expect(release).toHaveBeenCalledExactlyOnceWith(one);
    expect(observe).toHaveBeenCalledExactlyOnceWith(host.children[0]);
    commit(rows, 1, -1, 1);
    commit(rows, 0, 1, 1);
    expect(host.textContent).toBe('r0');
    expect(host.lastChild).toBe(bottom);
  });

  it('slides stable windows by one row in either direction and resumes keyed updates after filtering', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => frames.push(fn));
    let resize!: () => void;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(notify: (entries: { target: Element }[]) => void) {
          resize = () => notify([{ target: host }]);
        }
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const host = document.createElement('div');
    host.style.cssText = 'height:320px;overflow:auto';
    let height = 320;
    Object.defineProperty(host, 'clientHeight', { get: () => height });
    document.body.append(host);
    const all = rowsOf(10_001).map((item) => Object.freeze(item));
    const rows = state(Object.freeze(all.slice(0, -1)));
    const keys: number[] = [];
    const created: number[] = [];
    const disposed: number[] = [];
    const failure = new Error('failed to render an incoming row');
    type Slide = NonNullable<Parameters<typeof stableEach>[3]>;
    const compiled = new Function('return ' + windowSlide('slide'))() as Slide;
    let live!: Pick<EachState<unknown, KeyedEntry>, 'entries' | 'keys'>;
    const adapters = new Set<Pick<RowOps<unknown, KeyedEntry>, 'update'>>();
    const slide: Slide = (state, ...change) => {
      live = state;
      if (change.length) adapters.add(change[6]);
      return compiled(state, ...change);
    };
    let failOnce = true;
    const app = mount(
      () =>
        stableEach(
          32,
          undefined,
          10,
          slide,
        )(
          rows,
          (item, index, position) => {
            const { id } = item();
            created.push(id);
            onDispose(() => disposed.push(id));
            if (failOnce && id === 5018) {
              failOnce = false;
              throw failure;
            }
            const el = document.createElement('span');
            el.getBoundingClientRect = () =>
              new DOMRect(0, position() * 32 - host.scrollTop, 100, 32);
            watch(() => {
              el.textContent = `${id}:${index}:${position()}`;
            });
            return el;
          },
          ({ id }) => {
            keys.push(id);
            return id;
          },
        ),
      host,
    );
    const [top, bottom] = host.querySelectorAll<HTMLElement>('[data-purity-window-spacer]');
    top.getBoundingClientRect = () => new DOMRect(0, -host.scrollTop, 100, 0);
    bottom.getBoundingClientRect = () =>
      new DOMRect(0, 320000 - parseFloat(bottom.style.height) - host.scrollTop, 100, 0);
    const scroll = async (index: number) => {
      host.scrollTop = index * 32;
      host.dispatchEvent(new Event('scroll'));
      frames.splice(0).forEach((fn) => fn(0));
      await tick();
      return [...host.querySelectorAll('span')];
    };
    try {
      await tick();
      let before = await scroll(5000);
      expect(before).toHaveLength(26);
      const report = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const count = disposed.length;
        const unchanged = await scroll(5001);
        expect(report).toHaveBeenCalledWith(expect.any(String), failure);
        expect(disposed.slice(count)).toEqual([5018]);
        expect(unchanged).toHaveLength(before.length);
        unchanged.forEach((node, i) => expect(node).toBe(before[i]));
      } finally {
        report.mockRestore();
      }
      // Return to the last committed offset before retrying the failed step.
      await scroll(5000);
      const update = vi.spyOn([...adapters][0], 'update');
      const writes = { entries: 0, keys: 0 };
      function countWrites<T>(array: T[], name: keyof typeof writes) {
        return new Proxy(array, {
          set(target, key, value) {
            if (key !== 'length') writes[name]++;
            return Reflect.set(target, key, value);
          },
        });
      }
      live.entries = countWrites(live.entries, 'entries');
      live.keys = countWrites(live.keys, 'keys');
      const { entries, keys: ids } = live;
      const perStep = new Set<string>();
      adapters.clear();
      let index = 5000;
      // Cross each end of the backing storage before returning to the filter case.
      for (let step = 0; step < 55; step++) {
        const forward = step < 27;
        index += forward ? 1 : -1;
        const entering = forward ? index + 17 : index - 8;
        const leaving = forward ? index - 9 : index + 18;
        const count = created.length;
        const releases = disposed.length;
        keys.length = 0;
        writes.entries = writes.keys = 0;
        // Force a measurement with a wrapped head. It must read logical
        // neighbours without linearizing either backing array.
        if (step === 25) resize();
        const after = await scroll(index);
        expect(live.entries).toBe(entries);
        expect(live.keys).toBe(ids);
        perStep.add(`${writes.entries}/${writes.keys}`);
        expect(after).toHaveLength(26);
        expect(created.slice(count)).toEqual([entering]);
        expect(disposed.slice(releases)).toEqual([leaving]);
        for (let i = 0; i < 25; i++)
          expect(after[forward ? i : i + 1]).toBe(before[forward ? i + 1 : i]);
        expect(after[forward ? 25 : 0].textContent).toBe(`${entering}:${entering}:${entering}`);
        expect
          .soft({ keys, updates: update.mock.calls.length })
          .toEqual({ keys: [entering], updates: 0 });
        update.mockClear();
        before = after;
      }

      expect.soft([...perStep]).toEqual(['1/1']);
      expect.soft(adapters.size).toBe(1);

      // A new snapshot can have the same length yet shift and reorder retained keys.
      const filtered = all.slice(1);
      [filtered[4991], filtered[4992]] = [filtered[4992], filtered[4991]];
      rows(Object.freeze(filtered));
      await tick();
      const reordered = host.querySelectorAll('span');
      expect(reordered[0]).toBe(before[2]);
      expect(reordered[1]).toBe(before[1]);
      expect(texts(host).slice(0, 2)).toEqual(['4993:4993:4991', '4992:4992:4992']);
      expect((await scroll(8000))[0].textContent).toBe('7993:7992:7992');
      const rotated = await scroll(8001);
      height = 64;
      resize();
      const smaller = await scroll(8001);
      expect(smaller).toHaveLength(18);
      smaller.forEach((node, i) => expect(node).toBe(rotated[i]));
      expect(bottom.style.height).toBe(`${(10_000 - 7993 - 18) * 32}px`);
      const final = await scroll(8002);
      expect(final[0]).toBe(smaller[1]);
      expect(final.at(-1)?.textContent).toBe('8012:8011:8011');
    } finally {
      app.unmount();
      host.remove();
    }
    expect(disposed.slice(-18)).toEqual(Array.from({ length: 18 }, (_, i) => 7995 + i));
    expect(disposed.sort()).toEqual(created.sort());
  });

  it('observes only surviving inferred rows across filter commits in the same frame', async () => {
    const observe = vi.fn();
    const unobserve = vi.fn();
    const disconnect = vi.fn();
    const observer = vi.fn(
      class {
        observe = observe;
        unobserve = unobserve;
        disconnect = disconnect;
      },
    );
    vi.stubGlobal('ResizeObserver', observer);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => frames.push(fn));
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const paint = () => frames.splice(0).forEach((fn) => fn(0));
    const host = document.createElement('div');
    host.style.cssText = 'height:96px;overflow:auto';
    let height = 96;
    Object.defineProperty(host, 'clientHeight', { get: () => height });
    document.body.append(host);
    const all = rowsOf(5).map((item) => Object.freeze(item));
    const rows = state(Object.freeze(all.slice(0, 3)));
    const app = mount(
      () =>
        stableEach(32, undefined, 3)(
          rows,
          (item, _, position) => {
            const el = document.createElement('span');
            el.textContent = item().label;
            el.getBoundingClientRect = () => new DOMRect(0, position() * 32, 100, 32);
            return el;
          },
          (item) => item.id,
        ),
      host,
    );
    try {
      await tick();
      paint();
      const [first, retained, third] = host.querySelectorAll('span');
      expect(observer).toHaveBeenCalledTimes(1);
      expect(observe).toHaveBeenCalledTimes(4);
      observe.mockClear();

      // Allow both reconciliations to commit before the next frame.
      height = 0;
      rows(Object.freeze([all[1], all[3], all[4]]));
      await tick();
      expect(texts(host)).toEqual(['r1', 'r3', 'r4']);
      const survivor = host.querySelectorAll('span')[2];
      rows(Object.freeze([all[1], all[4]]));
      await tick();
      expect(texts(host)).toEqual(['r1', 'r4']);
      expect(host.querySelector('span')).toBe(retained);
      expect(host.querySelectorAll('span')[1]).toBe(survivor);
      paint();
      expect(unobserve).toHaveBeenCalledTimes(2);
      expect(unobserve).toHaveBeenCalledWith(first);
      expect(unobserve).toHaveBeenCalledWith(third);
      expect(observe).toHaveBeenCalledTimes(1);
      expect(observe).toHaveBeenCalledWith(survivor, { box: 'border-box' });

      height = 96;
      host.dispatchEvent(new Event('scroll'));
      paint();
      expect(observe).toHaveBeenCalledTimes(1);
      rows(Object.freeze([all[2], all[4]]));
      await tick();
      expect(texts(host)).toEqual(['r2', 'r4']);
    } finally {
      app.unmount();
      host.remove();
    }
    paint();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it('reads only the initial slice of a stable snapshot and follows frozen filter results', async () => {
    const all = Array.from({ length: 10_000 }, (_, i) => Object.freeze({ id: 50_000 - i }));
    Object.freeze(all);
    const rows = state(all);
    const host = document.createElement('div');
    host.style.cssText = 'height:320px;overflow:auto';
    Object.defineProperty(host, 'clientHeight', { value: 320 });
    document.body.append(host);
    const keys: number[] = [];
    const app = mount(
      () =>
        stableEach(32, undefined, 10)(
          rows,
          (item, index, position) => {
            const row = document.createElement('div');
            row.dataset.id = String(item().id);
            watch(() => {
              row.textContent = `${index}:${position()}`;
            });
            return row;
          },
          (item) => {
            keys.push(item.id);
            return item.id;
          },
        ),
      host,
    );
    const byId = (id: number) => host.querySelector(`[data-id="${id}"]`);
    try {
      await tick();
      await tick();
      expect(keys).toEqual(all.slice(0, 18).map((item) => item.id));
      const retained = byId(49_990);
      expect(retained?.textContent).toBe('10:10');
      const subset = all.filter((item) => item.id % 2 === 0);
      Object.freeze(subset);
      rows(subset);
      await tick();
      expect(byId(49_990)).toBe(retained);
      expect(retained?.textContent).toBe('10:5');
      const empty = all.filter((item) => item.id < 0);
      Object.freeze(empty);
      rows(empty);
      await tick();
      expect(host.querySelector('[data-id]')).toBeNull();
      keys.length = 0;
      rows(all);
      await tick();
      expect(keys).toEqual(all.slice(0, 18).map((item) => item.id));
      expect(byId(49_990)?.textContent).toBe('10:10');
      const top = host.querySelector<HTMLElement>('[data-purity-window-spacer]')!;
      top.getBoundingClientRect = () => new DOMRect(0, -host.scrollTop, 200, 0);
      host.scrollTop = 9990 * 32;
      host.dispatchEvent(new Event('scroll'));
      await vi.waitFor(() => expect(byId(40_001)?.textContent).toBe('9999:9999'));
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it('corrects the first uneven stride without scanning the snapshot or needing ResizeObserver', async () => {
    vi.stubGlobal('ResizeObserver', undefined);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const all = Object.freeze(Array.from({ length: 10_000 }, (_, id) => Object.freeze({ id })));
    let reads = 0;
    const input = new Proxy(all, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    const rows = state(input);
    const host = document.createElement('div');
    host.style.cssText = 'height:320px;overflow-y:auto';
    Object.defineProperty(host, 'clientHeight', { value: 320 });
    document.body.append(host);
    let extra = 0;
    const app = mount(
      () =>
        stableEach(32, undefined, 10)(
          rows,
          (item, _, position) => {
            const row = document.createElement('div');
            row.getBoundingClientRect = () => {
              const id = item().id;
              const index = position();
              const y = index * 32 + (id > 3 && index === id ? extra : 0) - host.scrollTop;
              return new DOMRect(0, y, 200, id === 3 ? 32 + extra : 32);
            };
            return row;
          },
          (item) => item.id,
        ),
      host,
    );
    try {
      await tick();
      const top = host.querySelector<HTMLElement>('[data-purity-window-spacer]')!;
      top.getBoundingClientRect = () => new DOMRect(0, -host.scrollTop, 200, 0);
      const scroll = (offset: number) => {
        host.scrollTop = offset;
        host.dispatchEvent(new Event('scroll'));
      };
      expect(host.childElementCount).toBe(18 + 2);
      reads = 0;
      extra = 48;
      scroll(0);
      await vi.waitFor(() => expect(host.childElementCount).toBe(17 + 2));
      expect(reads).toBeLessThan(100);

      // Jump past the exception. Its 48 px must survive outside the window.
      scroll(9900 * 32 + extra);
      const corrected = `${9892 * 32 + extra}px`;
      await vi.waitFor(() => expect(top.style.height).toBe(corrected));
      rows(Object.freeze(all.filter(({ id }) => id !== 3)));
      await vi.waitFor(() => expect(top.style.height).toBe(`${9893 * 32}px`));
      rows(input);
      await vi.waitFor(() => expect(top.style.height).toBe(corrected));
      extra = 0;
      scroll(0);
      await vi.waitFor(() => expect(top.style.height).toBe('0px'));
      await vi.waitFor(() => expect(host.childElementCount).toBe(18 + 2));
      scroll(9900 * 32);
      await vi.waitFor(() => expect(top.style.height).toBe(`${9892 * 32}px`));
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it('only reads computed heights on possible scrollports', async () => {
    const host = document.createElement('div');
    const parent = document.createElement('ul');
    host.append(parent);
    document.body.append(host);
    onTestFinished(() => host.remove());
    Object.defineProperty(host, 'clientHeight', { value: 192 });
    const reads: Element[] = [];
    const computed = window.getComputedStyle.bind(window);
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => {
      if (el !== parent && el !== host) return computed(el);
      return {
        overflowY: el === host ? 'auto' : 'visible',
        get height() {
          reads.push(el);
          return '192px';
        },
      } as CSSStyleDeclaration;
    });
    const app = mount(() => fixedEach(32)([1], () => document.createElement('li')), parent);
    try {
      await tick();
      expect(reads).toEqual([host]);
    } finally {
      spy.mockRestore();
      app.unmount();
    }
  });

  it('corrects a stale compiler host hint when the fragment lands in another parent', async () => {
    const host = document.createElement('ul');
    const app = mount(() => fixedEach(60, 'tbody')([1], () => document.createElement('li')), host);
    try {
      const tags = () =>
        Array.from(host.querySelectorAll('[data-purity-window-spacer]'), (el) => el.localName);
      expect(tags()).toEqual(['tr', 'tr']);
      await tick();
      expect(tags()).toEqual(['li', 'li']);
    } finally {
      app.unmount();
    }
    expect(host.childNodes).toHaveLength(0);
  });

  it.each([
    [24, 40, 16],
    [32, 40, 14],
    [60, 22, 12],
    [2000, 8, 9],
  ])(
    'bounds provisional row creation at %i px and then fills the viewport',
    async (height, initial, measured) => {
      const host = document.createElement('ul');
      host.style.cssText = 'height:192px;overflow-y:auto';
      let heightReads = 0;
      Object.defineProperty(host, 'clientHeight', {
        get() {
          heightReads++;
          return 192;
        },
      });
      document.body.append(host);
      onTestFinished(() => host.remove());
      const rows = state(Array.from({ length: 100 }, (_, i) => i));
      let created = 0;
      let disposed = 0;
      const app = mount(
        () =>
          fixedEach(height)(
            rows,
            (item) => {
              created++;
              onDispose(() => disposed++);
              const li = document.createElement('li');
              li.dataset.id = String(item());
              return li;
            },
            (id) => id,
          ),
        host,
      );
      try {
        expect(created).toBe(initial);
        expect(heightReads).toBe(0);
        const bottom = () =>
          host.querySelectorAll<HTMLElement>('[data-purity-window-spacer]')[1].style.height;
        expect(bottom()).toBe(`${(100 - initial) * height}px`);
        await tick();
        await tick();
        expect(created - disposed).toBe(measured);
        expect(heightReads).toBe(1);
        expect(host.querySelectorAll('[data-id]')).toHaveLength(measured);
        expect(bottom()).toBe(`${(100 - measured) * height}px`);
      } finally {
        app.unmount();
      }
      expect(disposed).toBe(created);
    },
  );

  it('keeps the bottom spacer when the first measurement leaves 40 rows mounted', async () => {
    const host = document.createElement('ul');
    host.style.cssText = 'height:768px;overflow-y:auto';
    Object.defineProperty(host, 'clientHeight', { value: 768 });
    const rows = state(Array.from({ length: 100 }, (_, i) => i));
    const app = mount(
      () =>
        fixedEach(24)(
          rows,
          () => document.createElement('li'),
          (id) => id,
        ),
      host,
    );
    try {
      await tick();
      const spacers = host.querySelectorAll<HTMLElement>('li[data-purity-window-spacer]');
      expect(spacers).toHaveLength(2);
      expect(spacers[1].style.height).toBe('1440px');
      rows([]);
      await tick();
      expect(spacers[1].style.height).toBe('0px');
    } finally {
      app.unmount();
    }
  });

  async function render(initial: number[]) {
    const rows = state(initial);
    const host = document.createElement('ul');
    host.style.cssText = 'height:96px;overflow-y:auto';
    Object.defineProperty(host, 'clientHeight', { value: 96 });
    document.body.append(host);
    onTestFinished(() => host.remove());
    let created = 0;
    let disposed = 0;
    const app = mount(
      () =>
        fixedEach(32)(
          rows,
          (item, index, position) => {
            created++;
            const li = document.createElement('li');
            li.dataset.id = String(item());
            watch(() => {
              li.textContent = `${index}:${position()}`;
            });
            onDispose(() => disposed++);
            return li;
          },
          (id) => id,
        ),
      host,
    );
    await tick();
    const top = host.querySelector<HTMLElement>('[data-purity-window-spacer]')!;
    top.getBoundingClientRect = () => new DOMRect(0, -host.scrollTop, 200, 0);
    const row = (id: number) => host.querySelector(`[data-id="${id}"]`);
    const scroll = (index: number) => {
      host.scrollTop = index * 32;
      host.dispatchEvent(new Event('scroll'));
    };
    return {
      host,
      rows,
      row,
      scroll,
      unmount: () => {
        app.unmount();
        expect(disposed).toBe(created);
      },
    };
  }

  it('reads only the current slice on first mount, jumps, and immediate refill', async () => {
    let reads = 0;
    const input = new Proxy(
      Array.from({ length: 10_000 }, (_, id) => id),
      {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) {
            if (+key >= 100 && +key < 9900) throw Error(`Unexpected offscreen read of row ${key}`);
            reads++;
          }
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const { host, rows, row, scroll, unmount } = await render(input);
    expect(row(0)?.textContent).toBe('0:0');
    expect(reads).toBeLessThan(200);
    for (const first of [9997, 0, 9997]) {
      reads = 0;
      scroll(first);
      await vi.waitFor(() => expect(row(first)?.textContent).toBe(`${first}:${first}`));
      expect(reads).toBeLessThan(200);
    }
    rows([]);
    await tick();
    expect(host.querySelector('[data-id]')).toBeNull();
    host.scrollTop = 0;
    reads = 0;
    rows(input);
    await tick();
    expect(row(0)?.textContent).toBe('0:0');
    expect(reads).toBeLessThan(200);
    scroll(9997);
    unmount();
    rows([]);
    rows(input);
    await tick();
    expect(host.childNodes).toHaveLength(0);
  });

  it('keeps the creation index and updates source positions across scroll, reorder and shrink', async () => {
    const { rows, row, scroll, unmount } = await render([]);
    const input = Array.from({ length: 100 }, (_, id) => id);
    rows(input);
    await tick();
    expect(row(0)?.textContent).toBe('0:0');
    scroll(50);
    await vi.waitFor(() => expect(row(50)?.textContent).toBe('50:50'));
    const retained = row(50)!;
    scroll(52);
    await vi.waitFor(() => expect(row(42)).toBeNull());
    expect(row(50)).toBe(retained);
    expect(retained.textContent).toBe('50:50');
    rows(input.toReversed());
    await tick();
    expect(row(50)).toBe(retained);
    expect(retained.textContent).toBe('50:49');
    rows([51, 50]);
    await tick();
    expect(row(50)).toBe(retained);
    expect(retained.textContent).toBe('50:1');
    unmount();
  });
});
