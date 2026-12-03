import { describe, expect, it, vi } from 'vite-plus/test';
import { compute, watch } from '@purityjs/signals';
import { html } from '../src/compiler/compile.ts';
import { mount } from '../src/component.ts';
import { each } from '../src/control.ts';
import { reconcile, store } from '../src/store.ts';
import { tick } from './_helpers.ts';

describe('reconcile()', () => {
  it('adopts keyed items by id, preserves proxy identity, and notifies only changed leaf fields', async () => {
    const [s, update] = store({
      title: 'Board',
      rows: [
        { id: 1, name: 'Ada', score: 10 },
        { id: 2, name: 'Grace', score: 20 },
      ],
    });
    const adaProxy = s.rows[0];
    const graceProxy = s.rows[1];

    const titleRuns = vi.fn(() => s.title);
    const adaNameRuns = vi.fn(() => adaProxy.name);
    const adaScoreRuns = vi.fn(() => adaProxy.score);
    const graceScoreRuns = vi.fn(() => graceProxy.score);

    const title = compute(titleRuns);
    const adaName = compute(adaNameRuns);
    const adaScore = compute(adaScoreRuns);
    const graceScore = compute(graceScoreRuns);
    expect([title(), adaName(), adaScore(), graceScore()]).toEqual(['Board', 'Ada', 10, 20]);

    const seen: string[] = [];
    const stop = watch(() => {
      seen.push(`${adaProxy.score}:${graceProxy.score}:${s.rows.map((r) => r.id).join(',')}`);
    });
    await tick();

    update((d) => {
      reconcile(d, {
        title: 'Board',
        rows: [
          { id: 2, name: 'Grace', score: 25 },
          { id: 3, name: 'Linus', score: 30 },
          { id: 1, name: 'Ada', score: 10 },
        ],
      });
    });
    await tick();

    expect(s.rows[0]).toBe(graceProxy);
    expect(s.rows[2]).toBe(adaProxy);
    expect(s.rows.map((r) => r.id)).toEqual([2, 3, 1]);
    expect([title(), adaName(), adaScore(), graceScore()]).toEqual(['Board', 'Ada', 10, 25]);
    expect(titleRuns).toHaveBeenCalledTimes(1);
    expect(adaNameRuns).toHaveBeenCalledTimes(1);
    expect(adaScoreRuns).toHaveBeenCalledTimes(1);
    expect(graceScoreRuns).toHaveBeenCalledTimes(2);
    expect(seen).toEqual(['10:20:1,2', '10:25:2,3,1']);

    // Partial update: removing a row notifies length/keys only for the array, not kept siblings.
    update((d) => {
      reconcile(d.rows, [
        { id: 2, name: 'Grace', score: 25 },
        { id: 1, name: 'Ada', score: 11 },
      ]);
    });
    expect(s.rows.map((r) => r.id)).toEqual([2, 1]);
    expect(adaScore()).toBe(11);
    expect(graceScoreRuns).toHaveBeenCalledTimes(2);
    stop();
  });

  it('DOM each() preserves row nodes and edited input state across keyed server snapshots', async () => {
    const [s, update] = store({
      rows: [
        { id: 'a', label: 'Alpha', note: '' },
        { id: 'b', label: 'Beta', note: '' },
        { id: 'c', label: 'Gamma', note: '' },
      ],
    });
    const host = document.createElement('div');
    const handle = mount(
      () =>
        html`<ul>${each(
          () => s.rows,
          (row) =>
            html`<li><span>${() => row().label}</span><input :value=${() => row().note} /></li>`,
          (row) => row.id,
        )}</ul>`,
      host,
    );

    const lisBefore = [...host.querySelectorAll('li')];
    const inputsBefore = [...host.querySelectorAll('input')];
    inputsBefore[0]!.value = 'edited-a';

    update((d) => {
      reconcile(d.rows, [
        { id: 'c', label: 'Gamma!', note: '' },
        { id: 'a', label: 'Alpha', note: '' },
      ]);
    });
    await tick();

    const lisAfter = [...host.querySelectorAll('li')];
    expect(lisAfter).toEqual([lisBefore[2], lisBefore[0]]);
    expect(lisAfter[0]!.querySelector('span')!.textContent).toBe('Gamma!');
    expect(lisAfter[1]!.querySelector('input')!.value).toBe('edited-a');
    handle.unmount();
  });

  it('supports custom string, symbol, function, falsy-valid (0, ""), and null positional keys', () => {
    const sym = Symbol('pk');
    const [s1, u1] = store({
      byUuid: [{ uuid: 'u1', v: 1 }],
      bySym: [{ [sym]: 'k1', v: 1 }],
      byFn: [{ code: 'c1', v: 1 }],
      byZero: [
        { id: 0, v: 1 },
        { id: '', v: 2 },
      ],
      positional: [
        { id: 1, v: 'first' },
        { id: 2, v: 'second' },
      ],
    });

    const pUuid = s1.byUuid[0];
    const pSym = s1.bySym[0];
    const pFn = s1.byFn[0];
    const pZero = s1.byZero[0];
    const pEmpty = s1.byZero[1];
    const pPos0 = s1.positional[0];

    u1((d) => {
      reconcile(
        d.byUuid,
        [
          { uuid: 'u2', v: 2 },
          { uuid: 'u1', v: 10 },
        ],
        { key: 'uuid' },
      );
      reconcile(d.bySym, [{ [sym]: 'k1', v: 9 }], { key: sym });
      reconcile(d.byFn, [{ code: 'c1', v: 7 }], { key: (r) => (r as { code: string }).code });
      reconcile(d.byZero, [
        { id: '', v: 20 },
        { id: 0, v: 10 },
      ]);
      reconcile(
        d.positional,
        [
          { id: 99, v: 'updated-slot-0' },
          { id: 2, v: 'second' },
        ],
        { key: null },
      );
    });

    expect(s1.byUuid[1]).toBe(pUuid);
    expect(s1.byUuid[1]!.v).toBe(10);
    expect(s1.bySym[0]).toBe(pSym);
    expect(s1.bySym[0]!.v).toBe(9);
    expect(s1.byFn[0]).toBe(pFn);
    expect(s1.byFn[0]!.v).toBe(7);
    expect(s1.byZero[0]).toBe(pEmpty);
    expect(s1.byZero[1]).toBe(pZero);
    expect(s1.byZero[0]!.v).toBe(20);
    expect(s1.byZero[1]!.v).toBe(10);
    // Positional mode updates index 0 in place regardless of differing `id`.
    expect(s1.positional[0]).toBe(pPos0);
    expect(s1.positional[0]!.id).toBe(99);
    expect(s1.positional[0]!.v).toBe('updated-slot-0');
  });

  it('reconciles keyed entity object properties in place when id matches, and replaces when id differs', () => {
    const [s, update] = store({
      selected: { id: 1, name: 'Ada', role: 'eng' },
    });
    const firstSelected = s.selected;
    const roleRuns = vi.fn(() => s.selected.role);
    const nameRuns = vi.fn(() => s.selected.name);
    const role = compute(roleRuns);
    const name = compute(nameRuns);
    expect([role(), name()]).toEqual(['eng', 'Ada']);

    update((d) => {
      reconcile(d, { selected: { id: 1, name: 'Ada Lovelace', role: 'eng' } });
    });
    expect(s.selected).toBe(firstSelected);
    expect(name()).toBe('Ada Lovelace');
    expect(roleRuns).toHaveBeenCalledTimes(1);

    update((d) => {
      reconcile(d, { selected: { id: 2, name: 'Grace', role: 'admiral' } });
    });
    expect(s.selected).not.toBe(firstSelected);
    expect(firstSelected.id).toBe(1);
    expect(firstSelected.name).toBe('Ada Lovelace');
    expect([s.selected.id, name(), role()]).toEqual([2, 'Grace', 'admiral']);
  });

  it('respects merge: false (default) vs merge: true on absent keys', () => {
    const [s, update] = store<Record<string, unknown>>({ a: 1, b: 2, nested: { x: 1, y: 2 } });
    const keys = compute(() => Object.keys(s).join(','));
    const hasB = compute(() => 'b' in s);
    expect([keys(), hasB()]).toEqual(['a,b,nested', true]);

    update((d) => {
      reconcile(d, { a: 10, nested: { x: 1 } }, { merge: true });
    });
    expect([s.a, s.b, (s.nested as Record<string, number>).y]).toEqual([10, 2, 2]);
    expect([keys(), hasB()]).toEqual(['a,b,nested', true]);

    update((d) => {
      reconcile(d, { a: 10, nested: { x: 1 } });
    });
    expect(s.b).toBeUndefined();
    expect((s.nested as Record<string, number>).y).toBeUndefined();
    expect([keys(), hasB()]).toEqual(['a,nested', false]);
  });

  it('runs untracked even if invoked inside compute() and batches all writes', async () => {
    const [s, update] = store({ a: 1, b: 2 });
    const [trigger, setTrigger] = store({ count: 0 });
    const outerRuns = vi.fn(() => {
      const c = trigger.count;
      update((d) => {
        reconcile(d, { a: 10 + c, b: 20 + c });
      });
      return c;
    });
    const outer = compute(outerRuns);
    expect(outer()).toBe(0);

    const seen: number[] = [];
    const stop = watch(() => {
      seen.push(s.a + s.b);
    });
    await tick();

    update((d) => reconcile(d, { a: 100, b: 200 }));
    await tick();
    expect(outer()).toBe(0);
    expect(outerRuns).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([30, 300]);

    setTrigger((d) => {
      d.count = 1;
    });
    expect(outer()).toBe(1);
    expect([s.a, s.b]).toEqual([11, 21]);
    stop();
  });

  it('handles edge cases: equal snapshots, duplicate keys, cycles, frozen/non-writable, __proto__, and guards', () => {
    const [s, update] = store<{
      rows: { id: number; n: number }[];
      frozen: Readonly<{ v: number }>;
      cyclic?: unknown;
    }>({
      rows: [
        { id: 1, n: 10 },
        { id: 2, n: 20 },
      ],
      frozen: Object.freeze({ v: 1 }),
    });
    const r0Runs = vi.fn(() => s.rows[0]!.n);
    const r0 = compute(r0Runs);
    expect(r0()).toBe(10);

    // Identical snapshot notifies nobody.
    update((d) => {
      reconcile(d, {
        rows: [
          { id: 1, n: 10 },
          { id: 2, n: 20 },
        ],
        frozen: Object.freeze({ v: 1 }),
      });
    });
    expect(r0()).toBe(10);
    expect(r0Runs).toHaveBeenCalledTimes(1);

    // Duplicate keys in next adopt each old object at most once (no aliasing).
    const firstProxy = s.rows[0];
    update((d) => {
      reconcile(d.rows, [
        { id: 1, n: 11 },
        { id: 1, n: 22 },
      ]);
    });
    expect(s.rows[0]).toBe(firstProxy);
    expect(s.rows[1]).not.toBe(firstProxy);
    expect(s.rows.map((r) => r.n)).toEqual([11, 22]);

    // Frozen nested object is replaced instead of mutated in place.
    update((d) => {
      reconcile(d, {
        rows: s.rows.map((r) => ({ id: r.id, n: r.n })),
        frozen: Object.freeze({ v: 2 }),
      });
    });
    expect(s.frozen.v).toBe(2);

    // Cyclic next snapshot terminates without stack overflow.
    const cyclic: Record<string, unknown> = { label: 'node' };
    cyclic.self = cyclic;
    update((d) => {
      reconcile(d, {
        rows: [],
        frozen: Object.freeze({ v: 2 }),
        cyclic,
      });
    });
    expect((s.cyclic as { label: string }).label).toBe('node');
    expect((s.cyclic as { self: unknown }).self).toBe(s.cyclic);

    // Non-writable, non-configurable target property is skipped cleanly.
    const locked: { a: number; fixed?: { v: number } } = { a: 1 };
    Object.defineProperty(locked, 'fixed', {
      value: { v: 1 },
      writable: false,
      configurable: false,
    });
    reconcile(locked as Record<string, unknown>, { a: 2, fixed: { v: 9 } });
    expect(locked.a).toBe(2);
    expect(locked.fixed!.v).toBe(1);

    // Rejects read-only view even when snapshot is identical.
    expect(() =>
      reconcile(s as unknown as { rows: typeof s.rows; frozen: typeof s.frozen }, s),
    ).toThrow(/read-only/);

    // Rejects __proto__ key in untrusted parsed JSON without polluting Object.prototype.
    const evil = JSON.parse('{"rows":[],"frozen":{"v":2},"__proto__":{"polluted":1}}') as {
      rows: { id: number; n: number }[];
      frozen: Readonly<{ v: number }>;
    };
    expect(() => update((d) => reconcile(d, evil))).toThrow(/__proto__/);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

    // Rejects non-wrappable inputs and array/object shape mismatches.
    expect(() => reconcile(1 as unknown as object, {})).toThrow(TypeError);
    expect(() => reconcile([], {} as unknown as [])).toThrow(TypeError);

    // JSON serialization of a store view works naturally.
    expect(JSON.parse(JSON.stringify({ rows: s.rows, frozen: s.frozen }))).toEqual({
      rows: [],
      frozen: { v: 2 },
    });
  });

  it('dropped array items do not receive updates from subsequent reconciles', () => {
    const [s, update] = store({
      rows: [
        { id: 1, n: 1 },
        { id: 2, n: 2 },
      ],
    });
    const removed = s.rows[1]!;
    const removedRuns = vi.fn(() => removed.n);
    const removedScore = compute(removedRuns);
    expect(removedScore()).toBe(2);

    update((d) => {
      reconcile(d.rows, [{ id: 1, n: 1 }]);
    });
    expect(s.rows.length).toBe(1);

    update((d) => {
      reconcile(d.rows, [
        { id: 1, n: 1 },
        { id: 2, n: 99 },
      ]);
    });
    expect(s.rows[1]).not.toBe(removed);
    expect(s.rows[1]!.n).toBe(99);
    expect(removedScore()).toBe(2);
    expect(removedRuns).toHaveBeenCalledTimes(1);
  });

  it('handles aliased existing rows, overlapping view swaps, and cyclic locked properties (PR #447 review)', () => {
    // 1. Existing array with the same object reference twice does not alias across duplicate incoming keys.
    const shared = { id: 1, v: 0 };
    const [aliased, updateAliased] = store({ rows: [shared, shared] });
    updateAliased((d) =>
      reconcile(d.rows, [
        { id: 1, v: 1 },
        { id: 1, v: 2 },
      ]),
    );
    expect(aliased.rows.map((r) => r.v)).toEqual([1, 2]);
    expect(aliased.rows[0]).not.toBe(aliased.rows[1]);

    // 2. Overlapping views in `next` swap cleanly without clobbering source objects mid-reconcile.
    const [pair, updatePair] = store({ a: { v: 1 }, b: { v: 2 } });
    const aProxy = pair.a;
    const bProxy = pair.b;
    updatePair((d) => reconcile(d, { a: pair.b, b: pair.a }));
    expect([pair.a.v, pair.b.v]).toEqual([2, 1]);
    expect(pair.a).toBe(aProxy);
    expect(pair.b).toBe(bProxy);

    // 3. Cyclic snapshot referencing a non-writable, non-configurable target property skips it without throwing.
    const lockedTarget: { a: number; fixed?: { v: number } } = { a: 1 };
    Object.defineProperty(lockedTarget, 'fixed', {
      value: { v: 1 },
      writable: false,
      configurable: false,
    });
    const cyclicSnap: { a: number; fixed?: unknown } = { a: 2 };
    cyclicSnap.fixed = cyclicSnap;
    reconcile(lockedTarget as Record<string, unknown>, cyclicSnap);
    expect(lockedTarget.a).toBe(2);
    expect(lockedTarget.fixed!.v).toBe(1);
  });
});
