import { describe, expect, it } from 'vite-plus/test';
import * as signals from '../src/index.ts';

// This is the single-callback effect used by generated client templates.
const effect = (
  signals as unknown as {
    watchEffectInternal: (fn: () => undefined | (() => void)) => () => void;
  }
).watchEffectInternal;

describe('internal template effect', () => {
  it('shares adjacent row subscriptions across repeated reads and releases them on a branch change', async () => {
    const marker = { id: 1, name: 'one' };
    const row = signals.itemSignalInternal(marker);
    const show = signals.state(true);
    const inspector = (
      globalThis as unknown as {
        __purity_inspect__: { nodes(): Array<{ value: unknown; observers: unknown[] }> };
      }
    ).__purity_inspect__;
    const count = (value: unknown) =>
      inspector.nodes().find((n) => n.value === value)!.observers.length;
    const seen: string[] = [];
    const stop = effect(() => {
      if (show()) seen.push(row().id + row().name);
      return undefined;
    });
    const next = { id: 2, name: 'two' };
    try {
      expect(count(marker)).toBe(1);
      row(next);
      await Promise.resolve();
      expect(count(next)).toBe(1);
      show(false);
      await Promise.resolve();
      expect(count(next)).toBe(0);
      show(true);
      await Promise.resolve();
      expect(count(next)).toBe(1);
      expect(seen).toEqual(['1one', '2two', '2two']);
    } finally {
      stop();
    }
    expect(count(next)).toBe(0);
  });

  it('keeps the surviving row subscribed as other rows attach and detach', async () => {
    const shared = signals.state('a');
    const other = signals.state('x');
    const item = signals.itemSignalInternal({ label: shared });
    const seen: string[] = [];
    const bind = (name: string) =>
      effect(() => {
        seen.push(name + shared());
        return undefined;
      });
    const first = bind('first-');
    const row = effect(() => {
      seen.push('row-' + item().label());
      return undefined;
    });
    first(); // Move the remaining row from observer slot 1 to slot 0.
    shared('b');
    await Promise.resolve();
    const next = bind('next-');
    item({ label: other });
    await Promise.resolve();
    shared('c');
    await Promise.resolve();
    item({ label: shared });
    await Promise.resolve();
    next();
    shared('d');
    await Promise.resolve();
    row();
    shared('e');
    await Promise.resolve();
    expect(seen).toEqual([
      'first-a',
      'row-a',
      'row-b',
      'next-b',
      'row-x',
      'next-c',
      'row-c',
      'row-d',
    ]);
  });

  it('detaches repeated reads on a throwing mount without losing sibling bindings', async () => {
    const label = signals.state('before');
    const original = { label };
    const item = signals.itemSignalInternal(original);
    const inspector = (
      globalThis as unknown as {
        __purity_inspect__: { nodes(): Array<{ value: unknown; observers: unknown[] }> };
      }
    ).__purity_inspect__;
    const seen: string[] = [];
    let attempts = 0;
    const stop = effect(() => {
      seen.push(item().label());
      return undefined;
    });
    expect(() =>
      effect(() => {
        attempts++;
        item().label();
        item().label();
        throw new Error('binding failed');
      }),
    ).toThrow('binding failed');
    expect(inspector.nodes().find((node) => node.value === original)!.observers).toHaveLength(1);
    label('after');
    await Promise.resolve();
    const replacement = { label: signals.state('replacement') };
    item(replacement);
    await Promise.resolve();
    stop();
    expect(inspector.nodes().find((node) => node.value === replacement)!.observers).toHaveLength(0);
    expect(attempts).toBe(1);
    expect(seen).toEqual(['before', 'after', 'replacement']);
  });

  it('retains observer links as a row grows past two reads, shrinks and changes labels', async () => {
    const first = signals.state('a');
    const second = signals.state('b');
    const suffix = signals.state('!');
    const item = signals.itemSignalInternal({ label: first, extra: false });
    const scope: signals.Scope = {};
    const seen: string[] = [];
    const cleanup: string[] = [];
    signals.pushContext(scope);
    try {
      effect(() => {
        const row = item();
        seen.push(row.label() + (row.extra ? suffix() : ''));
        return () => cleanup.push('row');
      });
      signals.addDisposer(() => cleanup.push('owner'));
    } finally {
      signals.popContext();
    }
    item({ label: first, extra: true });
    await Promise.resolve();
    suffix('?');
    await Promise.resolve();
    item({ label: second, extra: false });
    await Promise.resolve();
    first('old');
    suffix('unused');
    await Promise.resolve();
    second('new');
    await Promise.resolve();
    signals.disposeScope(scope);
    item({ label: first, extra: true });
    second('disposed');
    await Promise.resolve();
    expect(seen).toEqual(['a', 'a!', 'a?', 'b', 'new']);
    expect(cleanup).toEqual(['row', 'row', 'row', 'row', 'row', 'owner']);
  });

  it('supports computed values created after an effect has already run', async () => {
    const count = signals.state(1);
    const select = signals.state(false);
    let derived: (() => number) | undefined;
    const seen: number[] = [];
    const stop = effect(() => {
      seen.push(select() ? derived!() : count());
      return undefined;
    });
    const { compute } = await import('../src/index.ts');
    derived = compute(() => count() * 2);
    select(true);
    await Promise.resolve();
    count(3);
    await Promise.resolve();
    expect(seen).toEqual([1, 2, 6]);
    stop();
  });

  it('shares state, cleanup, and scope disposal with public watch', async () => {
    expect(typeof effect).toBe('function');
    const count = signals.state(0);
    const calls: string[] = [];
    const scope: signals.Scope = {};
    signals.pushContext(scope);
    try {
      effect(() => {
        const value = count();
        calls.push(`effect:${value}`);
        return () => calls.push(`cleanup:${value}`);
      });
    } finally {
      signals.popContext();
    }
    const stop = signals.watch(count, (value, previous) => {
      calls.push(`watch:${previous}->${value}`);
      return undefined;
    });
    expect(calls).toEqual(['effect:0']);
    count(1);
    await Promise.resolve();
    expect(calls).toEqual(['effect:0', 'cleanup:0', 'effect:1', 'watch:0->1']);
    signals.disposeScope(scope);
    count(2);
    await Promise.resolve();
    expect(calls).toEqual([
      'effect:0',
      'cleanup:0',
      'effect:1',
      'watch:0->1',
      'cleanup:1',
      'watch:1->2',
    ]);
    stop();
  });

  it('propagates an initial throw and detaches its observed sources', async () => {
    expect(typeof effect).toBe('function');
    const count = signals.state(0);
    const error = new Error('effect failed');
    let runs = 0;
    expect(() =>
      effect(() => {
        count();
        runs++;
        throw error;
      }),
    ).toThrow(error);
    count(1);
    await Promise.resolve();
    expect(runs).toBe(1);
  });

  it('routes later errors through the component owner and stays subscribed', async () => {
    expect(typeof effect).toBe('function');
    const count = signals.state(0);
    const owner = new signals.ComponentContext();
    const seen: unknown[] = [];
    const ownerInHandler: unknown[] = [];
    let cleanups = 0;
    owner.errorHandlers = [
      (error) => {
        seen.push(error);
        ownerInHandler.push(signals.getCurrentComponent());
      },
    ];
    signals.pushContext(owner);
    let stop: () => void;
    try {
      stop = effect(() => {
        const value = count();
        if (value) throw new Error(`failure:${value}`);
        return () => {
          cleanups++;
        };
      });
    } finally {
      signals.popContext();
    }
    count(1);
    await Promise.resolve();
    count(2);
    await Promise.resolve();
    expect(seen.map((error) => (error as Error).message)).toEqual(['failure:1', 'failure:2']);
    expect(ownerInHandler).toEqual([owner, owner]);
    expect(cleanups).toBe(1);
    stop();
  });
});
