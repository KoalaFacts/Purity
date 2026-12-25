// ---------------------------------------------------------------------------
// Client-side hydration cache — primed by `hydrate()` from the
// `<script id="__purity_resources__">` tag emitted by renderToString.
//
// Two parallel stores:
//   * `hydrationCache` (positional) — consumed in creation order. Used by
//     resources that didn't opt into a stable key. Best-effort: shifts
//     under conditional resource creation (the long-standing limitation
//     called out in ADR 0004).
//   * `hydrationCacheByKey` (keyed) — looked up by the user-supplied
//     `key` option on `resource()`. Stable across reorders / conditionals;
//     the recommended path for any resource whose creation isn't
//     unconditional.
// ---------------------------------------------------------------------------

let hydrationCache: unknown[] | null = null;
let hydrationCursor = 0;
let hydrationCacheByKey: Record<string, unknown> | null = null;

/** @internal Take ownership of a fresh, already normalized root cache. */
export function installHydrationCache(
  ordered: unknown[],
  keyed: Record<string, unknown> | null,
): void {
  hydrationCursor = 0;
  hydrationCache = ordered;
  hydrationCacheByKey = keyed;
}

// Incoming cache data is copied into a null-prototype target, never aliased.
// JSON-owned "__proto__" and other reserved keys remain ordinary data; the
// copy does not allocate an intermediate Object.keys array.

/**
 * Accept the legacy array shape (`[v0, v1, …]`) or the new object shape
 * (`{ ordered: [...], keyed: {...} }`). Older renderToString output is the
 * array; new output uses the object form when at least one resource opts
 * into a `key`. Defensive against unknown shapes — anything else is
 * treated as "no cache."
 *
 * @internal
 */
export function primeHydrationCache(data: unknown): void {
  if (Array.isArray(data)) return installHydrationCache(data, null);
  if (data && typeof data === 'object') {
    const obj = data as { ordered?: unknown; keyed?: unknown };
    return installHydrationCache(
      Array.isArray(obj.ordered) ? obj.ordered : [],
      obj.keyed && typeof obj.keyed === 'object'
        ? (Object.assign(Object.create(null), obj.keyed) as Record<string, unknown>)
        : null,
    );
  }
  clearHydrationCache();
}

/**
 * Consume the next positional value, or — if `key` is supplied and present
 * in the keyed cache — return that. Returns `undefined` on miss; the
 * caller falls back to fetching normally.
 *
 * @internal
 */
export function consumeHydrationValue(key?: string): unknown {
  if (key !== undefined) {
    if (hydrationCacheByKey && key in hydrationCacheByKey) {
      return hydrationCacheByKey[key];
    }
    return undefined;
  }
  if (!hydrationCache || hydrationCursor >= hydrationCache.length) return undefined;
  return hydrationCache[hydrationCursor++];
}

/** @internal Merge streamed per-boundary keyed entries without resetting prior cache state. */
export function mergeHydrationCacheKeyed(keyed: Record<string, unknown>): void {
  Object.assign((hydrationCacheByKey ??= Object.create(null)), keyed);
}

/** Delayed branches can resolve in any order. Only keyed values belong to
 * a known consumer. Leave the active root's positional cursor untouched. */
export function captureHydrationCache(): (bind: () => void) => void {
  const keyed = hydrationCacheByKey;
  return (bind) => {
    const undo = checkpointHydrationCache();
    const values: unknown[] = [];
    hydrationCache = values;
    hydrationCacheByKey = keyed;
    try {
      bind();
    } finally {
      // A newer root may have hydrated during bind.
      if (hydrationCache === values) undo();
    }
  };
}

/** @internal Capture module-global resource hydration state before a root attempts adoption. */
export function checkpointHydrationCache(): () => void {
  const values = hydrationCache;
  const cursor = hydrationCursor;
  const keyed = hydrationCacheByKey;
  return () => {
    hydrationCache = values;
    hydrationCursor = cursor;
    hydrationCacheByKey = keyed;
  };
}

/** @internal */
export function clearHydrationCache(): void {
  hydrationCache = null;
  hydrationCursor = 0;
  hydrationCacheByKey = null;
}
