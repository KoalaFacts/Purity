// ---------------------------------------------------------------------------
// Purity async transactions (`@purityjs/core/transaction`, ADR 0059)
//
// transaction(fn) holds authoritative state writes made through `tx.set()`
// until the async work settles, then applies them in one batch, so readers
// never see half of a multi-signal update. `tx.optimistic()` shows a
// tentative value at once and removes it exactly once when the transaction
// settles (commit, rejection or owner disposal).
// ---------------------------------------------------------------------------

import { batch, getCurrentContext, state, type StateAccessor, untracked } from '@purityjs/signals';
import type { StoreUpdate } from './store.ts';

/** Passed to the {@link transaction} callback. */
export interface Transaction {
  /** Stage an authoritative write, applied with the others when `fn` resolves. */
  set<T>(target: StateAccessor<T>, value: T): void;
  /** Show `value` now; it is removed exactly once when the transaction settles. */
  optimistic<T>(target: StateAccessor<T>, value: T): void;
  /** Stage a store draft mutation, applied in order inside the commit batch when `fn` resolves. */
  update<T>(update: StoreUpdate<T>, fn: (draft: T) => void): void;
  /**
   * Apply a tentative store draft mutation now; rolled back (and remaining
   * overlapping layers replayed) inside the settlement batch when the
   * transaction settles.
   */
  optimisticUpdate<T>(update: StoreUpdate<T>, fn: (draft: T) => void): void;
  /** Aborted when the owner that started the transaction is disposed first. */
  signal: AbortSignal;
}

interface Layer {
  tx: object;
  value: unknown;
}

interface Overlay {
  /** Authoritative value under the tentative layers. */
  base: unknown;
  /** Value this module last wrote, to detect writes made around it. */
  shown: unknown;
  layers: Layer[];
}

type Target = StateAccessor<any>;

const overlays = new Map<Target, Overlay>();
type AnyStoreUpdate = StoreUpdate<any>;
interface StoreLayer {
  tx: object;
  fn: (draft: any) => void;
}
interface StoreTouch {
  had: boolean;
  base: unknown;
  shownHad: boolean;
  shown: unknown;
}
interface StoreOverlay {
  layers: StoreLayer[];
  touched: Map<object, Map<PropertyKey, StoreTouch>>;
}
const storeOverlays = new Map<AnyStoreUpdate, StoreOverlay>();
const running = state(0);

/**
 * Number of transactions that have started and not yet settled (tracked).
 * It drops in the same batch as the settling transaction's commit, so a
 * reader never sees the count fall before the committed values.
 *
 * ```ts
 * html`<button ?disabled=${() => pendingTransactions() > 0}>Save</button>`;
 * ```
 */
export const pendingTransactions = (): number => running();

// A write made directly to an overlaid signal becomes its new base.
const adopt = (target: Target, entry: Overlay): void => {
  const current = target.peek();
  if (!Object.is(current, entry.shown)) entry.base = current;
};

const show = (target: Target, entry: Overlay): void => {
  const n = entry.layers.length;
  entry.shown = n ? entry.layers[n - 1].value : entry.base;
  target.set(entry.shown);
};

const write = (target: Target, value: unknown): void => {
  const entry = overlays.get(target);
  if (entry) {
    adopt(target, entry);
    entry.base = value;
  } else target.set(value);
};

const drop = (tx: object, targets: Target[] | null): void => {
  if (!targets) return;
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    const entry = overlays.get(target);
    if (!entry) continue;
    adopt(target, entry);
    entry.layers = entry.layers.filter((layer) => layer.tx !== tx);
    if (entry.layers.length) show(target, entry);
    else {
      overlays.delete(target);
      target.set(entry.base);
    }
  }
};

const isPlainOrArray = (value: unknown): value is object => {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return (
    value !== Object.prototype &&
    (Array.isArray(value) || proto === Object.prototype || proto === null)
  );
};

const touchFor = (
  touched: Map<object, Map<PropertyKey, StoreTouch>>,
  obj: object,
  key: PropertyKey,
): StoreTouch => {
  let props = touched.get(obj);
  if (!props) touched.set(obj, (props = new Map()));
  let rec = props.get(key);
  if (!rec) {
    const had = Object.prototype.hasOwnProperty.call(obj, key);
    const base = had ? (obj as Record<PropertyKey, unknown>)[key] : undefined;
    props.set(key, (rec = { had, base, shownHad: had, shown: base }));
  }
  return rec;
};

const SEARCH = new Set<PropertyKey>(['indexOf', 'lastIndexOf', 'includes']);

const recordDraft = (root: object, touched: Map<object, Map<PropertyKey, StoreTouch>>): object => {
  const cache = new WeakMap<object, object>();
  const recRaw = new WeakMap<object, object>();
  const unwrapRec = (value: unknown, seen = new Set<object>()): unknown => {
    if (!isPlainOrArray(value)) return value;
    const direct = recRaw.get(value);
    if (direct) return direct;
    if (seen.has(value)) return value;
    seen.add(value);
    if (Array.isArray(value)) {
      let copy: unknown[] | undefined;
      for (let i = 0; i < value.length; i++) {
        const next = unwrapRec(value[i], seen);
        if (next !== value[i]) (copy ??= value.slice())[i] = next;
      }
      return copy ?? value;
    }
    let copy: Record<PropertyKey, unknown> | undefined;
    for (const k of Reflect.ownKeys(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, k);
      if (!desc || !('value' in desc)) continue;
      const next = unwrapRec(desc.value, seen);
      if (next !== desc.value) {
        copy ??= { ...value };
        copy[k] = next;
      }
    }
    return copy ?? value;
  };
  const touchArrayShrink = (t: unknown[], key: PropertyKey, nextLenVal: unknown): void => {
    touchFor(touched, t, 'length');
    if (key === 'length') {
      const oldLen = t.length;
      const newLen = Number(nextLenVal);
      if (Number.isFinite(newLen) && newLen < oldLen) {
        for (let i = Math.max(0, Math.floor(newLen)); i < oldLen; i++) {
          touchFor(touched, t, String(i));
        }
      }
    }
  };
  const syncShown = (t: object, key: PropertyKey, rec: StoreTouch, isArr: boolean): void => {
    rec.shownHad = Object.prototype.hasOwnProperty.call(t, key);
    rec.shown = rec.shownHad ? (t as Record<PropertyKey, unknown>)[key] : undefined;
    if (!isArr) return;
    const len = (t as unknown[]).length;
    const props = touched.get(t)!;
    const lenRec = props.get('length');
    if (lenRec) {
      lenRec.shownHad = true;
      lenRec.shown = len;
    }
    if (key === 'length') {
      for (const [k, r] of props) {
        if (typeof k === 'string') {
          const idx = Number(k);
          if (Number.isInteger(idx) && idx >= len && String(idx) === k) {
            r.shownHad = false;
            r.shown = undefined;
          }
        }
      }
    }
  };
  const wrap = (target: object): object => {
    const cached = cache.get(target);
    if (cached) return cached;
    const proxy = new Proxy(target, {
      get(t, key, receiver) {
        if (Array.isArray(t) && SEARCH.has(key)) {
          return (...args: unknown[]) => {
            if (args.length) args[0] = recRaw.get(args[0] as object) ?? args[0];
            return Reflect.apply(t[key as 'indexOf'] as (...a: unknown[]) => unknown, t, args);
          };
        }
        const val = Reflect.get(t, key, receiver);
        if (!isPlainOrArray(val)) return val;
        const desc = Object.getOwnPropertyDescriptor(t, key);
        if (desc && desc.writable === false && !desc.configurable) return val;
        return wrap(val);
      },
      set(t, key, value, receiver) {
        const desc = Object.getOwnPropertyDescriptor(t, key);
        if (desc?.set) return Reflect.set(t, key, value, receiver);
        const unwrapped = unwrapRec(value);
        const isArr = Array.isArray(t);
        if (isArr) touchArrayShrink(t as unknown[], key, unwrapped);
        const rec = touchFor(touched, t, key);
        const ok = Reflect.set(t, key, unwrapped, t);
        if (ok) syncShown(t, key, rec, isArr);
        return ok;
      },
      deleteProperty(t, key) {
        if (Array.isArray(t)) touchFor(touched, t, 'length');
        const rec = touchFor(touched, t, key);
        const ok = Reflect.deleteProperty(t, key);
        if (ok) {
          rec.shownHad = false;
          rec.shown = undefined;
        }
        return ok;
      },
      defineProperty(t, key, desc) {
        const isArr = Array.isArray(t);
        const nextDesc = 'value' in desc ? { ...desc, value: unwrapRec(desc.value) } : desc;
        if (isArr) {
          touchArrayShrink(
            t as unknown[],
            key,
            'value' in nextDesc ? nextDesc.value : (t as unknown[]).length,
          );
        }
        const rec = touchFor(touched, t, key);
        const ok = Reflect.defineProperty(t, key, nextDesc);
        if (ok) syncShown(t, key, rec, isArr);
        return ok;
      },
    });
    cache.set(target, proxy);
    recRaw.set(proxy, target);
    return proxy;
  };
  return wrap(root);
};

const adoptStore = (entry: StoreOverlay): void => {
  for (const [obj, props] of entry.touched) {
    for (const [key, rec] of props) {
      const curHad = Object.prototype.hasOwnProperty.call(obj, key);
      const curVal = curHad ? (obj as Record<PropertyKey, unknown>)[key] : undefined;
      if (curHad !== rec.shownHad || (curHad && !Object.is(curVal, rec.shown))) {
        rec.had = curHad;
        rec.base = curVal;
      }
    }
  }
};

const restoreStore = (entry: StoreOverlay): void => {
  for (const [obj, props] of entry.touched) {
    const isArr = Array.isArray(obj);
    let lengthRec: StoreTouch | undefined;
    for (const [key, rec] of props) {
      if (isArr && key === 'length') {
        lengthRec = rec;
        continue;
      }
      if (rec.had) (obj as Record<PropertyKey, unknown>)[key] = rec.base;
      else delete (obj as Record<PropertyKey, unknown>)[key];
    }
    if (lengthRec) (obj as unknown[]).length = lengthRec.base as number;
  }
  entry.touched.clear();
};

const replayStore = (update: AnyStoreUpdate, entry: StoreOverlay): void => {
  if (!entry.layers.length) {
    storeOverlays.delete(update);
    return;
  }
  update((d) => {
    const proxy = recordDraft(d, entry.touched);
    for (let i = 0; i < entry.layers.length; i++) entry.layers[i]!.fn(proxy);
  });
};

/**
 * Run async work whose state writes become visible together. Writes staged
 * with `tx.set()` / `tx.update()` are applied in one batch when `fn` resolves
 * and discarded when it rejects; values shown with `tx.optimistic()` /
 * `tx.optimisticUpdate()` are removed when it settles either way. Called
 * synchronously inside an owner (component setup, a render, a `watch()` run),
 * the transaction is aborted when that owner is disposed or the watch
 * re-runs: its writes are discarded, its tentative values removed and the
 * returned promise rejects with the abort reason. Event handlers run outside
 * any owner, so their transactions always settle.
 *
 * ```ts
 * await transaction(async (tx) => {
 *   tx.optimistic(title, draft);           // shown now
 *   const saved = await save(draft);
 *   tx.set(title, saved.title);            // both applied together
 *   tx.set(updatedAt, saved.updatedAt);
 * });
 * ```
 */
export function transaction<R>(fn: (tx: Transaction) => R | PromiseLike<R>): Promise<R> {
  const controller = new AbortController();
  const key = {};
  let staged: Map<Target, unknown> | null = null;
  let shownOn: Target[] | null = null;
  let stagedUpdates: Array<[AnyStoreUpdate, (draft: any) => void]> | null = null;
  let shownStores: AnyStoreUpdate[] | null = null;
  let settled = false;
  let release: (() => void) | null = null;

  const assertOpen = (): void => {
    if (settled) throw new Error('[Purity] transaction already settled');
  };

  const finish = (commit: boolean): boolean => {
    if (settled) return false;
    settled = true;
    const NONE = {};
    let commitErr: unknown = NONE;
    try {
      batch(() => {
        running.set(running.peek() - 1);
        drop(key, shownOn);
        if (commit && staged) for (const [target, value] of staged) write(target, value);
        if (shownStores || (commit && stagedUpdates)) {
          const affected = new Set<AnyStoreUpdate>(shownStores ?? undefined);
          if (commit && stagedUpdates) {
            for (let i = 0; i < stagedUpdates.length; i++) affected.add(stagedUpdates[i]![0]);
          }
          for (const u of affected) {
            const entry = storeOverlays.get(u);
            if (!entry) continue;
            u(() => {
              adoptStore(entry);
              restoreStore(entry);
            });
            if (shownStores?.includes(u)) {
              entry.layers = entry.layers.filter((layer) => layer.tx !== key);
            }
          }
          try {
            if (commit && stagedUpdates) {
              for (let i = 0; i < stagedUpdates.length; i++) {
                stagedUpdates[i]![0](stagedUpdates[i]![1]);
              }
            }
          } catch (err) {
            commitErr = err;
          } finally {
            for (const u of affected) {
              const entry = storeOverlays.get(u);
              if (entry) replayStore(u, entry);
            }
          }
        }
      });
    } finally {
      staged = shownOn = stagedUpdates = shownStores = null;
      release?.();
    }
    if (commitErr !== NONE) throw commitErr;
    return true;
  };

  const tx: Transaction = {
    set(target, value) {
      assertOpen();
      (staged ??= new Map()).set(target, value);
    },
    optimistic(target, value) {
      assertOpen();
      let entry = overlays.get(target);
      if (entry) adopt(target, entry);
      else overlays.set(target, (entry = { base: target.peek(), shown: undefined, layers: [] }));
      entry.layers.push({ tx: key, value });
      if (!(shownOn ??= []).includes(target)) shownOn.push(target);
      show(target, entry);
    },
    update(update, mut) {
      assertOpen();
      (stagedUpdates ??= []).push([update, mut]);
    },
    optimisticUpdate(update, mut) {
      assertOpen();
      let entry = storeOverlays.get(update);
      if (!entry) storeOverlays.set(update, (entry = { layers: [], touched: new Map() }));
      update((d) => {
        if (entry!.layers.length) adoptStore(entry!);
        try {
          mut(recordDraft(d as object, entry!.touched) as typeof d);
        } catch (err) {
          restoreStore(entry!);
          if (entry!.layers.length) {
            const proxy = recordDraft(d as object, entry!.touched);
            for (let i = 0; i < entry!.layers.length; i++) entry!.layers[i]!.fn(proxy);
          } else {
            storeOverlays.delete(update);
          }
          throw err;
        }
      });
      entry.layers.push({ tx: key, fn: mut });
      if (!(shownStores ??= []).includes(update)) shownStores.push(update);
    },
    signal: controller.signal,
  };

  running.set(running.peek() + 1);
  return new Promise<R>((resolve, reject) => {
    const ctx = getCurrentContext();
    if (ctx) {
      const onDispose = (): void => {
        release = null;
        if (!settled) {
          controller.abort();
          finish(false);
          reject(controller.signal.reason);
        }
      };
      (ctx.disposers ??= []).push(onDispose);
      // Settled transactions leave no disposer behind on long-lived owners.
      release = () => {
        const list = ctx.disposers;
        const i = list ? list.indexOf(onDispose) : -1;
        if (i >= 0) list!.splice(i, 1);
      };
    }
    let result: R | PromiseLike<R>;
    try {
      result = untracked(() => fn(tx));
    } catch (err) {
      finish(false);
      reject(err);
      return;
    }
    Promise.resolve(result).then(
      (value) => {
        try {
          if (finish(true)) resolve(value);
        } catch (err) {
          reject(err);
        }
      },
      (err: unknown) => {
        try {
          if (finish(false)) reject(err);
        } catch (finishErr) {
          reject(finishErr);
        }
      },
    );
  });
}
