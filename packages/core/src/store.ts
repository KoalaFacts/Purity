// store() — property-granular structured state (`@purityjs/core/store`,
// ADR 0055 property store). Reads go through a read-only proxy that tracks one
// version signal per (object, property) plus one structural signal per object
// for key sets (`in`, `Object.keys`, `for…in`, array length). Writes happen
// only inside `update(draft => …)`, which runs untracked inside one batch().
import { batch, type StateAccessor, state, untracked } from '@purityjs/signals';
import { ENABLE_SSR } from './hooks.ts';
import { consumeHydrationValue } from './ssr/hydration-cache.ts';
import { getSSRRenderContext } from './ssr/state.ts';

/** Deep read-only view of a store value. */
export type StoreView<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly StoreView<U>[]
    : T extends Date | Map<unknown, unknown> | Set<unknown> | WeakMap<object, unknown> | RegExp
      ? T
      : T extends object
        ? { readonly [K in keyof T]: StoreView<T[K]> }
        : T;

/** Applies writes to a mutable draft of the store in one batch. */
export type StoreUpdate<T> = (fn: (draft: T) => void) => void;

/** Options for {@link store}. */
export interface StoreOptions {
  /**
   * Stable key for SSR serialization and client hydration adoption.
   * During SSR (`renderToString` / `renderToStream`), the store's plain root
   * is recorded in the render's keyed hydration payload. During `hydrate()`,
   * a store created with the same key adopts a detached copy of that snapshot.
   */
  key?: string | undefined;
}

/** Options for {@link reconcile}. */
export interface ReconcileOptions {
  /**
   * Property name or selector used to match keyed entities across snapshots.
   * Defaults to `'id'`. Pass `null` to disable keyed matching and match
   * array elements strictly by index.
   */
  key?: PropertyKey | ((item: unknown) => unknown) | null | undefined;
  /**
   * When `true`, keys present in `target` that are absent from `next` are
   * preserved instead of deleted. Defaults to `false`.
   */
  merge?: boolean | undefined;
}

const RAW = Symbol('purity.store.raw');
const KEYS = Symbol('purity.store.keys');
const STORE_HYDRATION_PREFIX = '\0purity.store:';

type Signals = Map<PropertyKey, StateAccessor<number>>;
const signals = new WeakMap<object, Signals>();
const views = new WeakMap<object, object>();
const drafts = new WeakMap<object, object>();
const viewProxies = new WeakSet<object>();

const isWrappable = (value: unknown): value is object => {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return (
    value !== Object.prototype &&
    (proto === Object.prototype || proto === null || Array.isArray(value))
  );
};

const unwrap = (value: unknown): unknown =>
  (value !== null && typeof value === 'object' && (value as { [RAW]?: object })[RAW]) || value;

const signalFor = (target: object, key: PropertyKey): StateAccessor<number> => {
  let map = signals.get(target);
  if (!map) signals.set(target, (map = new Map()));
  let sig = map.get(key);
  if (!sig) map.set(key, (sig = state(0)));
  return sig;
};

const bump = (target: object, key: PropertyKey): void => {
  const sig = signals.get(target)?.get(key);
  if (sig) sig(sig.peek() + 1);
};

// Search arrays by plain value, so view and draft items (different proxies of
// the same object) are found: `d.list.indexOf(view.list[0])`.
const SEARCH = new Set<PropertyKey>(['indexOf', 'lastIndexOf', 'includes']);
const search = (target: unknown[], key: 'indexOf'): typeof Array.prototype.indexOf =>
  function (this: unknown[], item, ...rest) {
    // Read through the proxy so a view search tracks length and every index.
    for (let i = 0; i < this.length; i++) void this[i];
    // Elements may be stored proxies (`d.list = [...view.list]`): compare raw.
    return target.map(unwrap)[key](unwrap(item), ...rest);
  };

// Store proxies nested inside newly assigned objects (`d.list = [...view.list]`)
// are unwrapped on read. Values under non-writable, non-configurable properties
// (e.g. of frozen objects) are returned as they are: proxy invariants forbid a
// different value there.
const wrapIn = (
  target: object,
  key: PropertyKey,
  value: unknown,
  wrap: (value: object) => object,
): unknown => {
  const raw = unwrap(value);
  if (!isWrappable(raw)) return value;
  const desc = Object.getOwnPropertyDescriptor(target, key);
  return desc && desc.writable === false && !desc.configurable ? value : wrap(raw);
};

const readOnly = (): never => {
  throw new TypeError('[Purity] store views are read-only; write inside update(draft => …)');
};

const viewHandler: ProxyHandler<object> = {
  get(target, key, receiver) {
    if (key === RAW) return target;
    if (Array.isArray(target) && SEARCH.has(key)) return search(target, key as 'indexOf');
    signalFor(target, key)();
    // The proxy is the receiver, so getters read tracked properties.
    return wrapIn(target, key, Reflect.get(target, key, receiver), view);
  },
  has(target, key) {
    if (key === RAW) return true;
    signalFor(target, KEYS)();
    return Reflect.has(target, key);
  },
  ownKeys(target) {
    signalFor(target, KEYS)();
    return Reflect.ownKeys(target);
  },
  set: readOnly,
  deleteProperty: readOnly,
  defineProperty: readOnly,
  setPrototypeOf: readOnly,
};

const draftHandler: ProxyHandler<object> = {
  get(target, key, receiver) {
    if (key === RAW) return target;
    if (key === '__proto__') return Object.getPrototypeOf(target);
    if (Array.isArray(target) && SEARCH.has(key)) return search(target, key as 'indexOf');
    return wrapIn(target, key, Reflect.get(target, key, receiver), draft);
  },
  set(target, key, value, receiver) {
    if (key === '__proto__') {
      throw new TypeError('[Purity] store drafts cannot set __proto__');
    }
    const desc = Object.getOwnPropertyDescriptor(target, key);
    // Setters run with the draft as `this`, so their writes notify.
    if (desc?.set) return Reflect.set(target, key, value, receiver);
    const next = unwrap(value);
    const had = Object.prototype.hasOwnProperty.call(target, key);
    const prev = unwrap((target as Record<PropertyKey, unknown>)[key]);
    const length = Array.isArray(target) ? target.length : 0;
    if (had && Object.is(prev, next)) return true;
    (target as Record<PropertyKey, unknown>)[key] = next;
    bump(target, key);
    if (Array.isArray(target)) {
      // Shrinking via `length` drops indices; growing via index adds them.
      for (let i = target.length; i < length; i++) bump(target, String(i));
      if (target.length !== length) {
        bump(target, 'length');
        bump(target, KEYS);
      } else if (!had) bump(target, KEYS);
    } else if (!had) bump(target, KEYS);
    return true;
  },
  defineProperty(target, key, desc) {
    if (key === '__proto__') return false;
    const had = Object.prototype.hasOwnProperty.call(target, key);
    const ok = Reflect.defineProperty(target, key, desc);
    bump(target, key);
    if (!had) bump(target, KEYS);
    return ok;
  },
  deleteProperty(target, key) {
    if (!Object.prototype.hasOwnProperty.call(target, key)) return true;
    delete (target as Record<PropertyKey, unknown>)[key];
    bump(target, key);
    bump(target, KEYS);
    return true;
  },
};

function view(target: object): object {
  let proxy = views.get(target);
  if (!proxy) {
    proxy = new Proxy(target, viewHandler);
    views.set(target, proxy);
    viewProxies.add(proxy);
  }
  return proxy;
}

function draft(target: object): object {
  let proxy = drafts.get(target);
  if (!proxy) drafts.set(target, (proxy = new Proxy(target, draftHandler)));
  return proxy;
}

const clonePlain = (value: unknown, seen = new WeakMap<object, object>()): unknown => {
  const raw = unwrap(value);
  if (!isWrappable(raw)) return raw;
  const cached = seen.get(raw);
  if (cached) return cached;
  if (Array.isArray(raw)) {
    const out = new Array(raw.length);
    seen.set(raw, out);
    for (let i = 0; i < raw.length; i++) out[i] = clonePlain(raw[i], seen);
    return out;
  }
  const out: Record<PropertyKey, unknown> = {};
  seen.set(raw, out);
  const keys = Reflect.ownKeys(raw);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (k === '__proto__') continue;
    out[k] = clonePlain((raw as Record<PropertyKey, unknown>)[k], seen);
  }
  return out;
};

const walkRaw = (value: unknown, seen: Set<object>, hit?: Set<object>): boolean => {
  const raw = unwrap(value);
  if (!isWrappable(raw)) return false;
  if (hit?.has(raw)) return true;
  if (seen.has(raw)) return false;
  seen.add(raw);
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i++) if (walkRaw(raw[i], seen, hit)) return true;
  } else {
    for (const k of Reflect.ownKeys(raw)) {
      if (walkRaw((raw as Record<PropertyKey, unknown>)[k], seen, hit)) return true;
    }
  }
  return false;
};

type ReconcileKey = PropertyKey | ((item: unknown) => unknown) | null;

const extractKey = (item: unknown, key: ReconcileKey): unknown => {
  if (key === null || !isWrappable(item) || Array.isArray(item)) return undefined;
  const value =
    typeof key === 'function'
      ? key(item)
      : Object.prototype.hasOwnProperty.call(item, key)
        ? (item as Record<PropertyKey, unknown>)[key]
        : undefined;
  return value === null ? undefined : value;
};

const canReconcileInPlace = (prev: unknown, next: unknown, key: ReconcileKey): boolean => {
  if (!isWrappable(prev) || !isWrappable(next)) return false;
  if (Array.isArray(prev) !== Array.isArray(next) || Object.isFrozen(prev)) return false;
  if (!Array.isArray(prev) && key !== null) {
    const pk = extractKey(prev, key);
    const nk = extractKey(next, key);
    if (pk !== undefined || nk !== undefined) {
      return pk !== undefined && nk !== undefined && Object.is(pk, nk);
    }
  }
  return true;
};

function reconcileArray(
  targetDraft: unknown[],
  targetRaw: unknown[],
  nextRaw: unknown[],
  key: ReconcileKey,
  merge: boolean,
  active: Map<object, object>,
): void {
  const oldItems = targetRaw.map(unwrap);
  let byKey: Map<unknown, object[]> | undefined;
  if (key !== null) {
    byKey = new Map();
    for (let i = 0; i < oldItems.length; i++) {
      const item = oldItems[i];
      const ok = extractKey(item, key);
      if (ok !== undefined) {
        let bucket = byKey.get(ok);
        if (!bucket) byKey.set(ok, (bucket = []));
        bucket.push(item as object);
      }
    }
  }
  const claimed = new Set<object>();
  for (let i = 0; i < nextRaw.length; i++) {
    const nextItem = unwrap(nextRaw[i]);
    if (isWrappable(nextItem) && active.has(nextItem)) {
      targetDraft[i] = active.get(nextItem);
      continue;
    }
    const nk = extractKey(nextItem, key);
    if (nk !== undefined) {
      const bucket = byKey!.get(nk);
      if (bucket) {
        while (bucket.length > 0 && claimed.has(bucket[0]!)) bucket.shift();
        if (bucket.length > 0) {
          const matched = bucket.shift()!;
          claimed.add(matched);
          if (!Object.isFrozen(matched)) {
            reconcileNode(draft(matched), nextItem as object, key, merge, active);
            targetDraft[i] = matched;
          } else {
            targetDraft[i] = nextItem;
          }
          continue;
        }
      }
      targetDraft[i] = nextItem;
      continue;
    }
    const prevItem = i < oldItems.length ? oldItems[i] : undefined;
    if (i < oldItems.length && Object.is(prevItem, nextItem)) {
      targetDraft[i] = prevItem;
    } else if (
      i < oldItems.length &&
      !claimed.has(prevItem as object) &&
      extractKey(prevItem, key) === undefined &&
      canReconcileInPlace(prevItem, nextItem, key)
    ) {
      claimed.add(prevItem as object);
      reconcileNode(draft(prevItem as object), nextItem as object, key, merge, active);
      targetDraft[i] = prevItem;
    } else {
      targetDraft[i] = nextItem;
    }
  }
  if (targetRaw.length !== nextRaw.length) targetDraft.length = nextRaw.length;
}

function reconcileNode(
  targetDraft: object,
  nextRaw: object,
  key: ReconcileKey,
  merge: boolean,
  active: Map<object, object>,
): void {
  const targetRaw = unwrap(targetDraft) as object;
  if (Object.is(targetRaw, nextRaw) || active.has(nextRaw)) return;
  active.set(nextRaw, targetRaw);
  try {
    if (Array.isArray(targetRaw)) {
      reconcileArray(targetDraft as unknown[], targetRaw, nextRaw as unknown[], key, merge, active);
      return;
    }
    const tRec = targetDraft as Record<PropertyKey, unknown>;
    const nRec = nextRaw as Record<PropertyKey, unknown>;
    if (!merge) {
      for (const k of Reflect.ownKeys(targetRaw)) {
        if (Object.prototype.hasOwnProperty.call(nextRaw, k)) continue;
        if (Object.getOwnPropertyDescriptor(targetRaw, k)?.configurable !== false) {
          delete tRec[k];
        }
      }
    }
    for (const k of Reflect.ownKeys(nextRaw)) {
      const had = Object.prototype.hasOwnProperty.call(targetRaw, k);
      const desc = had ? Object.getOwnPropertyDescriptor(targetRaw, k) : undefined;
      if (desc && desc.writable === false && !desc.configurable && !desc.set) continue;
      const nextVal = unwrap(nRec[k]);
      if (isWrappable(nextVal) && active.has(nextVal)) {
        tRec[k] = active.get(nextVal);
        continue;
      }
      const prevVal = had ? unwrap((targetRaw as Record<PropertyKey, unknown>)[k]) : undefined;
      if (had && Object.is(prevVal, nextVal)) continue;
      if (had && canReconcileInPlace(prevVal, nextVal, key)) {
        reconcileNode(draft(prevVal as object), nextVal as object, key, merge, active);
      } else {
        tRec[k] = nextVal;
      }
    }
  } finally {
    active.delete(nextRaw);
  }
}

/**
 * Diff a snapshot into a store draft (or plain store target) inside one batch,
 * matching array items and nested entities by stable key (default `'id'`) so
 * existing object/view identities and untouched property subscriptions are
 * preserved.
 */
export function reconcile<T extends object>(
  target: T,
  next: StoreView<NoInfer<T>>,
  options?: ReconcileOptions,
): T {
  if (viewProxies.has(target)) readOnly();
  const targetRaw = unwrap(target);
  const nextRaw = unwrap(next);
  if (!isWrappable(targetRaw) || !isWrappable(nextRaw)) {
    throw new TypeError('[Purity] reconcile() needs plain objects or arrays');
  }
  if (Array.isArray(targetRaw) !== Array.isArray(nextRaw)) {
    throw new TypeError('[Purity] reconcile() cannot reconcile an array with a non-array');
  }
  const key = options?.key === undefined ? 'id' : options.key;
  const merge = options?.merge === true;
  batch(() =>
    untracked(() => {
      if (Object.is(targetRaw, nextRaw)) return;
      const targets = new Set<object>();
      walkRaw(targetRaw, targets);
      const nextSource = walkRaw(nextRaw, new Set(), targets)
        ? (clonePlain(nextRaw) as object)
        : nextRaw;
      reconcileNode(draft(targetRaw), nextSource, key, merge, new Map());
    }),
  );
  return target;
}

/**
 * Create a property-granular store from a plain object or array.
 *
 * Returns `[view, update]`. Reading `view.a.b` inside `compute()`/`watch()`
 * or a template binding subscribes to that property only. Plain objects and
 * arrays are wrapped on read; other objects (Date, Map, class instances) are
 * returned as they are. The view is read-only: change it with
 * `update(draft => { draft.a.b = 1; draft.list.push(x); })`, which applies
 * every write in one batch and notifies only readers of changed properties
 * (equal writes, compared with `Object.is`, notify nobody). Pass
 * `{ key }` to serialize the store into the SSR hydration payload and adopt
 * a detached snapshot copy during `hydrate()`.
 *
 * @example
 * ```ts
 * const [form, setForm] = store({ name: '', address: { city: '' } });
 * html`<input :value=${() => form.address.city}
 *   @input=${(e) => setForm((d) => { d.address.city = e.target.value; })} />`;
 * ```
 */
export function store<T extends object>(
  initial: T,
  options?: StoreOptions,
): [view: StoreView<T>, update: StoreUpdate<T>] {
  if (!isWrappable(initial)) {
    throw new TypeError('[Purity] store() needs a plain object or array');
  }
  let root = unwrap(initial) as T;
  if (options?.key !== undefined) {
    const storeKey = STORE_HYDRATION_PREFIX + options.key;
    const ssrCtx = ENABLE_SSR ? getSSRRenderContext() : null;
    if (ssrCtx) {
      (ssrCtx.resolvedDataByKey as Record<string, unknown>)[storeKey] = root;
    } else {
      const hydrated = consumeHydrationValue(storeKey);
      if (isWrappable(hydrated) && Array.isArray(hydrated) === Array.isArray(root)) {
        root = clonePlain(hydrated) as T;
      }
    }
  }
  return [
    view(root) as StoreView<T>,
    (fn) => {
      batch(() => untracked(() => fn(draft(root) as T)));
    },
  ];
}
