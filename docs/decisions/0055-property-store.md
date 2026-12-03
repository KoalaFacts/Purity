# 0055: Add a property-granular store as an opt-in core entry

**Status:** Proposed
**Date:** 2026-11-06

## Context

A `state()` holds one `Object.is`-compared value. Nested forms and entity
collections either replace the whole object (every reader reruns) or are
hand-split into one signal per field. Solid v2 (rc.20) ships proxy stores
with draft updates (`createStore`) and keyed snapshot adoption
(`reconcile`, projections). This is ledger row SV2-005 in
[`docs/plans/surpass-solid.md`](../plans/surpass-solid.md).

## Decision

Add `store(initial)` in the new opt-in entry `@purityjs/core/store`, built
only on the public `state`/`batch`/`untracked` primitives, so the signal
graph and every existing entry stay byte-for-byte unchanged.

- `store(obj)` returns `[view, update]`. `obj` must be a plain object or
  array (`TypeError` otherwise). The store adopts the object; it does not
  clone it.
- **Reads.** `view` is a read-only proxy. Reading a property tracks one
  version signal for that (object, property). `in`, `Object.keys`,
  `for…in` and other own-key reads track one structural signal per object.
  Array `length` is an ordinary tracked property. Plain objects and arrays
  are wrapped on read (one cached proxy per object, so `view.a === view.a`);
  other objects (Date, Map, class instances) are returned as they are.
- **Writes.** Assigning, deleting or defining through `view` throws a
  `TypeError`. `update(draft => …)` runs the callback untracked inside one
  `batch()`, so effects see all of its writes once. A write equal by
  `Object.is` notifies nobody. Adding or deleting a key bumps the structural
  signal; array writes that change `length` bump `length`, the structural
  signal and every dropped index. Store values assigned directly to a draft are
  stored as their plain objects, never as proxies.
- **Edges.** Getters and setters run with the proxy as `this`, so they read
  tracked properties and write through the draft. Symbol keys are tracked
  like string keys. Array `indexOf`/`lastIndexOf`/`includes` compare plain
  values, so an item read from the view is found in a draft (and the other
  way round). Store values nested inside a newly built object or array
  (`d.list = [...view.list, x]`, `d.list = view.list.filter(…)`,
  `d.b = { inner: view.a }`) stay writable and tracked: proxies stored that
  way are unwrapped on read. Drafts never replace a prototype: reading
  `__proto__` returns the real prototype unwrapped (like a plain object, so
  writing a property onto it changes that prototype; never index drafts with
  untrusted keys), assigning `__proto__` throws. `Object.defineProperty` on a
  draft notifies like an assignment. A value under a non-writable,
  non-configurable property (every property of a frozen object) is returned
  as it is, untracked: proxy invariants forbid a wrapped view there.
  `Object.freeze` is shallow, so writes inside such a value do not notify;
  freeze data you put in a store deeply or not at all.
- **Not covered in slice 1:** `Object.getOwnPropertyDescriptor(view, k).value`
  returns the plain object (writing to it bypasses notification), and a
  draft kept after `update` returns still writes and notifies outside a
  batch. Both are documented misuse; use `update` for every write.
- **Errors.** A throwing `update` keeps the writes made before the throw
  (no transaction rollback), notifies their readers and rethrows.
- **Disposal.** Signals are created lazily on first read and are held in
  `WeakMap`s keyed by the raw objects, so a dropped store, or an object
  removed from it, is collected with its signals. Nothing is owned by a
  component scope.

### Intentional differences from Solid

- Setter is a draft callback only (no path-setter overloads), one API.
- No rollback on a throwing update; transactions belong to SV2-007.
- Keyed adoption of server snapshots (`reconcile`-style, by a selected key)
  and SSR serialization are deferred to slice 2 of this ADR.

## Acceptance tests

`packages/core/tests/store.test.ts`: a nested write reruns only readers of
that property; equal writes (including `NaN`) notify nobody; added and
deleted keys rerun `Object.keys`/`in`/`for…in` readers and a reader of a
missing key; array `push`/`splice`/`reverse`/`length = 0`; one effect run
per update; writes through the view throw; store values assign as plain
objects; non-plain objects are not wrapped; a throwing update; draft reads
inside an enclosing derivation are untracked; view items found in a draft;
accessors; `__proto__` refused; `defineProperty`; symbol keys and frozen
data; `pop`/`shift`/`unshift`/`sort` and sparse index writes; a template text binding and a
keyed `each()` update from store writes and keep existing row nodes.
`each()` accepts `readonly` arrays (type-only change) so store arrays pass
directly.

## Consequences

- New entry `core-store` with its own budget (gzip 1,024 B, Brotli 960 B;
  measured 983 / 894). No existing entry changes size.
- Numbering: first proposed as 0054; renumbered to 0055 because SV2-003's
  ADR 0054 (async derivation) merged first.

## Slice 2 — Keyed snapshot adoption and SSR hydration

Added `reconcile(target, next, options?)` and `store(initial, { key })` SSR
serialization and client hydration adoption in `@purityjs/core/store`, plus a
type-only widening of `eachSSR()`'s `listAccessor` parameter to accept
`readonly T[]` directly.

### Keyed snapshot adoption (`reconcile`)

- `reconcile(draft, next, options?)` diffs a plain object/array snapshot into a
  store draft (or plain store target) inside one `batch()` and `untracked()`
  pass, returning `target`.
- Array elements and nested keyed object properties match by `options.key`
  (default `'id'`, supporting property keys, selector functions, or `null` for
  positional element-by-element diffing). Matched objects keep their raw
  reference and cached view proxy identity, and unchanged fields emit zero
  notifications.
- Falsy keys `0` and `''` count as valid keys (`null`/`undefined` mean
  unkeyed). Duplicate keys in `next` adopt each existing object at most once
  (no aliasing). Cycles in `next` terminate via an ancestor map. Frozen nested
  objects replace cleanly instead of attempting in-place mutation, and
  non-writable non-configurable properties are skipped.
- Passing a read-only `StoreView` throws the same `TypeError` as direct writes
  even when the snapshot is identical. `'__proto__'` keys in untrusted JSON
  snapshots go through the draft setter and throw `TypeError`.
- `options.merge` (default `false`) retains absent keys on plain objects when
  `true` instead of deleting them.

### SSR serialization and hydration (`store(initial, { key })`)

- When `options.key` is provided during SSR (`renderToString` / `renderToStream`),
  the store records its live plain root in `resolvedDataByKey` under the
  namespaced `\0purity.store:<key>` prefix so it shares JSON payload escaping,
  `nonce`, `serializeResources`, and per-boundary streaming without colliding
  with `resource(..., { key })`.
- Outside an SSR render pass, `store(initial, { key })` checks
  `consumeHydrationValue('\0purity.store:' + key)` and, when the cached payload
  matches object/array kind, adopts a detached plain copy (`clonePlain`) so
  live store mutations never corrupt rollback/multi-root hydration cache state.
  In browser builds (`__SSR__ = false`), `getSSRRenderContext()` is
  dead-code-eliminated.

### Intentional differences in slice 2

- `reconcile()` is an explicit function taking a draft/plain target rather than
  an argument form of `update()`, keeping `update(draft => ...)` single-shape.
- SSR hydration is opt-in per store via `{ key }` (no unkeyed positional store
  table), matching `resource({ key })`'s conditional-branch safety.

### Acceptance tests and budget impact

- `packages/core/tests/store-reconcile.test.ts` (9 tests): keyed entity adoption
  by `'id'` across reorders/removals/partial updates, `each()` DOM row & edited
  `<input>` preservation, custom string/symbol/function/`0`/`''`/`null` keys,
  nested entity ID replacement vs in-place update, `merge` modes, untracked
  single-batch execution, cycles/duplicate keys/frozen/`__proto__`/read-only
  view guards, and detached dropped items.
- `packages/ssr/tests/store-ssr.test.ts` (6 tests): `renderToString` + readonly
  `each()`, multi-pass SSR serialization + escaping + `nonce` +
  `serializeResources: false`, namespace isolation with `resource({ key })`,
  `hydrate()` in-place DOM adoption + `reconcile()` + detached clone rollback,
  `renderToStream` shell + streaming `suspense()` swap + hydration, and shape
  mismatch fallback.
- Bundle size: `core-store` measured `5,102` raw / `1,920` gzip / `1,768` Brotli
  bytes (updated budget `1,920` gzip / `1,792` Brotli; all 29 other package
  entries and all 17 app profiles unchanged).
