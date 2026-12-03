// @vitest-environment jsdom
// ADR 0059 slice 3 — transaction() integration with store() drafts and controlled two-field journey.

import { disposeScope, popContext, pushContext, type Scope, watch } from '@purityjs/signals';
import { describe, expect, it } from 'vitest';
import { html } from '../src/compiler/compile.ts';
import { mount } from '../src/component.ts';
import { reconcile, store } from '../src/store.ts';
import { pendingTransactions, transaction } from '../src/transaction.ts';

const tick = (): Promise<void> => new Promise<void>((r) => queueMicrotask(r));

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('transaction() + store() draft overlays (SV2-007 slice 3)', () => {
  it('stages tx.update() writes across await and commits them in one batch with pendingTransactions()', async () => {
    const [doc, updateDoc] = store({ title: 'Draft 0', updatedAt: 't0', nested: { tags: ['a'] } });
    const seen: string[] = [];
    const stop = watch(() => {
      seen.push(`${doc.title}:${doc.updatedAt}:${pendingTransactions()}`);
    });
    const gate = deferred<{ title: string; updatedAt: string }>();

    const done = transaction(async (tx) => {
      const saved = await gate.promise;
      tx.update(updateDoc, (d) => {
        d.title = saved.title;
      });
      await tick();
      tx.update(updateDoc, (d) => {
        d.updatedAt = saved.updatedAt;
      });
      return saved;
    });

    await tick();
    expect(doc.title).toBe('Draft 0');
    expect(doc.updatedAt).toBe('t0');
    expect(pendingTransactions()).toBe(1);

    gate.resolve({ title: 'Saved', updatedAt: 't1' });
    await done;
    await tick();

    expect(doc.title).toBe('Saved');
    expect(doc.updatedAt).toBe('t1');
    expect(seen).toEqual(['Draft 0:t0:0', 'Draft 0:t0:1', 'Saved:t1:0']);
    stop();
  });

  it('discards staged tx.update() mutations on async rejection and synchronous throw', async () => {
    const [doc, updateDoc] = store({ title: 'Base', count: 1 });
    await expect(
      transaction(async (tx) => {
        tx.update(updateDoc, (d) => {
          d.title = 'Staged';
        });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(doc.title).toBe('Base');

    await expect(
      transaction((tx) => {
        tx.optimisticUpdate(updateDoc, (d) => {
          d.count = 99;
        });
        tx.update(updateDoc, (d) => {
          d.title = 'Never';
        });
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
    expect(doc.title).toBe('Base');
    expect(doc.count).toBe(1);
  });

  it('shows tx.optimisticUpdate() immediately, replaces with commit, and rolls back once on reject', async () => {
    const [doc, updateDoc] = store({ title: 'old', updatedAt: 't0' });
    const seen: string[] = [];
    const stop = watch(() => {
      seen.push(`${doc.title}:${doc.updatedAt}`);
    });

    const g1 = deferred<void>();
    const p1 = transaction(async (tx) => {
      tx.optimisticUpdate(updateDoc, (d) => {
        d.title = 'draft';
      });
      await g1.promise;
      tx.update(updateDoc, (d) => {
        d.title = 'saved';
        d.updatedAt = 't1';
      });
    });
    expect(doc.title).toBe('draft');
    expect(doc.updatedAt).toBe('t0');
    g1.resolve();
    await p1;
    await tick();
    expect(seen).toEqual(['old:t0', 'draft:t0', 'saved:t1']);

    const seenRollback: string[] = [];
    const stop2 = watch(() => {
      seenRollback.push(doc.title);
    });
    const g2 = deferred<void>();
    const p2 = transaction(async (tx) => {
      tx.optimisticUpdate(updateDoc, (d) => {
        d.title = 'bad-draft';
      });
      await g2.promise;
    });
    expect(doc.title).toBe('bad-draft');
    g2.reject(new Error('fail'));
    await expect(p2).rejects.toThrow('fail');
    await tick();
    expect(doc.title).toBe('saved');
    expect(seenRollback).toEqual(['saved', 'bad-draft', 'saved']);
    stop();
    stop2();
  });

  it('handles nested objects, added/deleted keys, array mutations, and reconcile()', async () => {
    const [doc, updateDoc] = store<{
      meta: { note?: string; count: number };
      items: Array<{ id: number; label: string }>;
    }>({
      meta: { count: 1 },
      items: [{ id: 1, label: 'one' }],
    });

    const g1 = deferred<void>();
    const p1 = transaction(async (tx) => {
      tx.optimisticUpdate(updateDoc, (d) => {
        d.meta.note = 'temp-note';
        d.meta.count = 5;
        d.items.push({ id: 2, label: 'two' });
      });
      await g1.promise;
    });
    expect(doc.meta.note).toBe('temp-note');
    expect('note' in doc.meta).toBe(true);
    expect(doc.meta.count).toBe(5);
    expect(doc.items.length).toBe(2);
    g1.reject(new Error('revert'));
    await expect(p1).rejects.toThrow('revert');
    expect(doc.meta.note).toBeUndefined();
    expect('note' in doc.meta).toBe(false);
    expect(doc.meta.count).toBe(1);
    expect(doc.items).toEqual([{ id: 1, label: 'one' }]);

    const firstRow = doc.items[0];
    const g2 = deferred<void>();
    const p2 = transaction(async (tx) => {
      tx.optimisticUpdate(updateDoc, (d) => {
        d.items.pop();
      });
      await g2.promise;
      tx.update(updateDoc, (d) => {
        reconcile(d.items, [
          { id: 1, label: 'ONE' },
          { id: 2, label: 'TWO' },
        ]);
      });
    });
    expect(doc.items.length).toBe(0);
    g2.resolve();
    await p2;
    expect(doc.items).toEqual([
      { id: 1, label: 'ONE' },
      { id: 2, label: 'TWO' },
    ]);
    expect(doc.items[0]).toBe(firstRow);
  });

  it('layers overlapping optimisticUpdate(), commits under live overlay, and preserves external writes', async () => {
    const [doc, updateDoc] = store({ count: 0, title: 'init', other: 'a' });
    const g1 = deferred<void>();
    const g2 = deferred<void>();

    const t1 = transaction(async (tx) => {
      tx.optimisticUpdate(updateDoc, (d) => {
        d.count += 1;
        d.title = 'from-t1';
      });
      await g1.promise;
    });
    const t2 = transaction(async (tx) => {
      tx.optimisticUpdate(updateDoc, (d) => {
        d.count += 10;
      });
      await g2.promise;
      tx.update(updateDoc, (d) => {
        d.count += 100;
      });
    });
    expect(doc.count).toBe(11);
    expect(doc.title).toBe('from-t1');

    // External direct write on untouched field & overlaid field.
    updateDoc((d) => {
      d.other = 'b';
    });
    expect(doc.other).toBe('b');

    g1.resolve();
    await t1;
    // t2 still open: t1 layer removed, t2 layer (+10) remains over base 0.
    expect(doc.count).toBe(10);
    expect(doc.title).toBe('init');
    expect(doc.other).toBe('b');

    g2.resolve();
    await t2;
    expect(doc.count).toBe(110 - 10); // committed +100 on base 0
    expect(doc.count).toBe(100);
    expect(doc.other).toBe('b');

    // External write adopting an actively overlaid field + commit under live overlay.
    const g3 = deferred<void>();
    const g4 = deferred<void>();
    const t3 = transaction(async (tx) => {
      tx.optimisticUpdate(updateDoc, (d) => {
        d.title = 'tentative-t3';
      });
      await g3.promise;
    });
    updateDoc((d) => {
      d.title = 'adopted-external';
    });
    expect(doc.title).toBe('adopted-external');
    const t4 = transaction(async (tx) => {
      await g4.promise;
      tx.update(updateDoc, (d) => {
        d.title = 'committed-under-t3';
      });
    });
    g4.resolve();
    await t4;
    // t3 is still open so its tentative layer remains shown over the newly committed base.
    expect(doc.title).toBe('tentative-t3');
    g3.reject(new Error('rollback t3'));
    await expect(t3).rejects.toThrow('rollback t3');
    expect(doc.title).toBe('committed-under-t3');
  });

  it('recovers atomically when a callback inside tx.optimisticUpdate() throws', async () => {
    const [doc, updateDoc] = store({ a: 1, b: 2 });
    const g1 = deferred<void>();
    const t1 = transaction(async (tx) => {
      tx.optimisticUpdate(updateDoc, (d) => {
        d.a = 10;
      });
      await g1.promise;
    });

    await expect(
      transaction(async (tx) => {
        try {
          tx.optimisticUpdate(updateDoc, (d) => {
            d.a = 999;
            d.b = 888;
            throw new Error('partial failure');
          });
        } catch {
          // Recovered inside transaction without leaving partial writes or broken layer.
        }
        expect(doc.a).toBe(10);
        expect(doc.b).toBe(2);
      }),
    ).resolves.toBeUndefined();

    g1.reject(new Error('done'));
    await expect(t1).rejects.toThrow('done');
    expect(doc.a).toBe(1);
    expect(doc.b).toBe(2);
  });

  it('aborts on owner disposal: rolls back optimisticUpdate, discards update, ignores late settle', async () => {
    const [doc, updateDoc] = store({ title: 'base', updatedAt: 't0' });
    const gate = deferred<void>();
    const scope: Scope = { disposers: null } as Scope;
    let signal!: AbortSignal;
    pushContext(scope);
    const done = transaction(async (tx) => {
      signal = tx.signal;
      tx.optimisticUpdate(updateDoc, (d) => {
        d.title = 'tentative';
      });
      tx.update(updateDoc, (d) => {
        d.title = 'staged';
      });
      await gate.promise;
      tx.update(updateDoc, (d) => {
        d.updatedAt = 'late';
      });
    });
    popContext();

    expect(doc.title).toBe('tentative');
    disposeScope(scope);
    expect(signal.aborted).toBe(true);
    expect(doc.title).toBe('base');
    expect(doc.updatedAt).toBe('t0');
    await expect(done).rejects.toMatchObject({ name: 'AbortError' });

    gate.resolve();
    await tick();
    await tick();
    expect(doc.title).toBe('base');
    expect(doc.updatedAt).toBe('t0');
  });

  it('throws when update or optimisticUpdate is called after settlement', async () => {
    const [doc, updateDoc] = store({ v: 0 });
    let saved!: Parameters<Parameters<typeof transaction>[0]>[0];
    await transaction((tx) => {
      saved = tx;
    });
    expect(() =>
      saved.update(updateDoc, (d) => {
        d.v = 1;
      }),
    ).toThrow('already settled');
    expect(() =>
      saved.optimisticUpdate(updateDoc, (d) => {
        d.v = 1;
      }),
    ).toThrow('already settled');
    expect(doc.v).toBe(0);
  });

  it('controlled two-field mutation journey: DOM view updates coherently and disables button while pending', async () => {
    const [doc, updateDoc] = store({ title: 'Initial Title', updatedAt: '10:00' });
    const seenDom: string[] = [];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const mounted = mount(
      () => html`
        <div>
          <span data-testid="summary">${() => `${doc.title} (${doc.updatedAt})`}</span>
          <button ?disabled=${() => pendingTransactions() > 0}>Save</button>
        </div>
      `,
      container,
    );
    const summary = container.querySelector('[data-testid="summary"]')!;
    const button = container.querySelector('button')!;

    const stop = watch(() => {
      seenDom.push(`${doc.title}|${doc.updatedAt}|${pendingTransactions()}`);
    });
    expect(summary.textContent).toBe('Initial Title (10:00)');
    expect(button.disabled).toBe(false);

    const saveGate = deferred<{ title: string; updatedAt: string }>();
    const saving = transaction(async (tx) => {
      tx.optimisticUpdate(updateDoc, (d) => {
        d.title = 'Saving…';
      });
      const res = await saveGate.promise;
      tx.update(updateDoc, (d) => {
        d.title = res.title;
        d.updatedAt = res.updatedAt;
      });
    });

    await tick();
    expect(summary.textContent).toBe('Saving… (10:00)');
    expect(button.disabled).toBe(true);

    saveGate.resolve({ title: 'Published Title', updatedAt: '10:05' });
    await saving;
    await tick();

    expect(summary.textContent).toBe('Published Title (10:05)');
    expect(button.disabled).toBe(false);
    // No torn intermediate frame where title updated without updatedAt or pendingTransactions fell early.
    expect(seenDom).toEqual([
      'Initial Title|10:00|0',
      'Saving…|10:00|1',
      'Published Title|10:05|0',
    ]);

    stop();
    mounted.unmount();
    container.remove();
  });

  it('rejects transaction(), drops pendingTransactions, cleans owner, and replays remaining overlays when staged tx.update() throws during commit', async () => {
    const [a, updateA] = store({ count: 0 });
    const [b, updateB] = store({ count: 0 });
    const gate = deferred<void>();
    const other = transaction(async (tx) => {
      tx.optimisticUpdate(updateB, (d) => {
        d.count += 10;
      });
      await gate.promise;
    });

    const disposers: Array<() => void> = [];
    const ownerScope = { id: 1, disposers } as unknown as Scope;
    pushContext(ownerScope);
    const failing = transaction(async (tx) => {
      tx.optimisticUpdate(updateB, (d) => {
        d.count += 5;
      });
      tx.update(updateA, () => {
        throw new Error('commit-stage-boom');
      });
    });
    popContext();

    expect(disposers).toHaveLength(1);
    await expect(failing).rejects.toThrow('commit-stage-boom');
    expect(a.count).toBe(0);
    expect(b.count).toBe(10);
    expect(pendingTransactions()).toBe(1);
    expect(disposers).toHaveLength(0);

    gate.resolve();
    await other;
    expect(b.count).toBe(0);
    expect(pendingTransactions()).toBe(0);
  });

  it('records reconcile(d, snapshot) writes inside tx.optimisticUpdate() for rollback, disposal, and overlapping replay', async () => {
    const [state, updateState] = store({
      x: 0,
      extra: 'keep',
      items: [
        { id: 1, label: 'one' },
        { id: 2, label: 'two' },
      ],
    });

    await expect(
      transaction(async (tx) => {
        tx.optimisticUpdate(updateState, (d) => {
          reconcile(d, {
            x: 1,
            items: [
              { id: 2, label: 'TWO' },
              { id: 3, label: 'three' },
            ],
          } as typeof d);
        });
        expect(state.x).toBe(1);
        expect((state as { extra?: string }).extra).toBeUndefined();
        expect(state.items.map((i) => `${i.id}:${i.label}`)).toEqual(['2:TWO', '3:three']);
        await tick();
        throw new Error('rollback-reconcile');
      }),
    ).rejects.toThrow('rollback-reconcile');

    expect(state.x).toBe(0);
    expect(state.extra).toBe('keep');
    expect(state.items.map((i) => `${i.id}:${i.label}`)).toEqual(['1:one', '2:two']);
  });

  it('records elements truncated via Object.defineProperty(d.items, "length", ...), unwraps spread drafts, and supports indexOf', async () => {
    const [list, updateList] = store({
      items: ['a', 'b', 'c'],
      objs: [{ id: 1 }, { id: 2 }],
    });

    await expect(
      transaction(async (tx) => {
        tx.optimisticUpdate(updateList, (d) => {
          expect(d.objs.indexOf(d.objs[0]!)).toBe(0);
          Object.defineProperty(d.items, 'length', { value: 1 });
        });
        expect(list.items).toEqual(['a']);
        await tick();
        throw new Error('restore-define-length');
      }),
    ).rejects.toThrow('restore-define-length');

    expect(list.items).toEqual(['a', 'b', 'c']);
    expect(0 in list.items && 1 in list.items && 2 in list.items).toBe(true);

    await expect(
      transaction(async (tx) => {
        tx.optimisticUpdate(updateList, (d) => {
          d.objs = [...d.objs, { id: 3 }];
        });
        expect(list.objs.map((o) => o.id)).toEqual([1, 2, 3]);
        await tick();
        throw new Error('restore-spread');
      }),
    ).rejects.toThrow('restore-spread');

    expect(list.objs.map((o) => o.id)).toEqual([1, 2]);
  });
});
