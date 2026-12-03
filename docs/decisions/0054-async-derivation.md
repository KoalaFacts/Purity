# 0054: Async derivation through the reactive graph

**Status:** Proposed (SV2-003; implementation slices tracked in
[the surpass-Solid ledger](../plans/surpass-solid.md))
**Date:** 2026-11-06

## Context

`compute()` caches whatever its function returns, including a `Promise`.
`resource()` exposes `data`, `loading` and `error` as separate accessors, so
`data()` is `undefined` before the first fetch resolves. A fetched value
therefore cannot feed an ordinary synchronous `compute()` chain without each
consumer checking `undefined` and `loading()` by hand
([SV2-003](../solid-v2-gap-analysis.md#sv2-003)).

Solid v2 (rc.20) lets a memo return a `PromiseLike` or `AsyncIterable`;
reading an unresolved memo propagates "not ready" through downstream memos
until a `Loading` boundary handles it.

Purity's `compute()` already caches a thrown error, rethrows it to every
reader, and recomputes when a source version changes. An unresolved read can
reuse that path instead of adding a second propagation mechanism to the hot
signal graph.

## Decision

Add `asyncCompute(fn)` in an opt-in entry, `@purityjs/core/async`, with its
own bundle budget. `@purityjs/signals` and the existing core entries do not
change.

```ts
import { state, compute } from '@purityjs/core';
import { asyncCompute, isPending } from '@purityjs/core/async';

const id = state(1);
const user = asyncCompute(({ signal }) => fetchUser(id(), { signal }));
const greeting = compute(() => `Hello, ${user().name}`); // a plain sync compute
```

Contract:

1. **Tracking.** `fn` is tracked like `compute()` until it returns; reads after
   the first `await` are not tracked. A change to a tracked read starts a new
   run.
2. **Unresolved reads.** Until the first run settles, reading `user()` throws a
   `PendingError` (exported; `isPending(err)` tests for it). A downstream
   `compute()` caches and rethrows it like any other error, so no `undefined`
   and no `Promise` reaches application code as resolved data. When the value
   settles to a new value, downstream readers re-run; a run that settles to a
   value `Object.is`-equal to the current one keeps the current outcome, so
   downstream readers (including a chained `asyncCompute`) do not re-run.
3. **Retained content.** After a run has settled once, a later run keeps the
   previous outcome (value, or rejection) while it is in flight;
   `user.pending()` (tracked) is `true` meanwhile. Only the very first load
   throws `PendingError`. Readers depend on the outcome, not on run starts, so
   a run that has not settled yet does not re-run downstream derivations.
4. **Supersession.** Each run gets a fresh `AbortSignal`; starting run B aborts
   run A's signal. A settlement from any run other than the latest is
   ignored, so if A resolves after B only B becomes current. A superseded
   run's rejection is dropped without logging: it is a stale result, not an
   error of the current value.
5. **Rejection.** A rejected run that is still the latest becomes the current
   outcome: reading throws the rejection reason (downstream computes cache
   it) and `pending()` is `false`. A rejection caused by its own abort is
   ignored. A later successful run clears the error.
6. **Synchronous results.** If `fn` returns a non-thenable value, it settles in
   the same pull with no `PendingError`. A thenable always settles after the
   current pull, even one that calls back synchronously.
7. **Chaining.** If `fn` throws `PendingError` (it read an unresolved upstream
   async value), synchronously or as the rejection of an `async` function,
   the run stays pending rather than settling as an error; the upstream
   settlement re-runs `fn`. Only reads before the first `await` are tracked
   (as everywhere in the graph), so read upstream values before awaiting;
   an untracked unresolved read stays pending with nothing to re-run it.
8. **Disposal.** `user.dispose()`, or disposal of the owning component, row or
   watch scope, aborts the in-flight run and ignores its settlement. Reading
   a disposed accessor returns the last settled outcome, or keeps throwing
   `PendingError` if none settled; `pending()` is `false` once disposed.
   Abort listeners run synchronously inside the read that starts the next run,
   so they should not write signals.

9. **`AsyncIterable` results (slice 2).** If `fn` returns a non-thenable
   object with `Symbol.asyncIterator` (for example an `async function*`), the
   run iterates it: each yielded value becomes the current outcome in turn
   (equal values keep it, as in point 2), `pending()` is `true` until the
   first value and `false` from then on, and a rejection of `next()` becomes
   the current outcome like a rejected promise (a `PendingError` rejection
   stays pending, as in point 7). A thenable that is also iterable is treated
   as a promise. A superseded or disposed run aborts its `signal`, drops every
   later value, and closes the iterator (`for await` + `break`, so `return()`
   runs) when its next value arrives; a source parked on a wait that never
   yields again must listen to `signal` to stop sooner. An error thrown while closing a
   superseded iterator is a stale result and is dropped like a stale
   rejection (point 4). An iterable that ends
   without yielding settles nothing: on first load the value stays pending;
   on a later run the previous outcome is kept and `pending()` stays `true`.
   As in point 1, only synchronous reads are tracked: `fn` itself and, for an
   `async function*`, its body up to the first `await`/`yield` (the first
   `next()` runs inside the same pull), so a generator can chain an upstream
   `asyncCompute` like an `async` function.

Deferred to later slices of SV2-003 (each recorded in the ledger before it
ships): SSR priming through `SSRRenderContext` like `resource()`; and the
view-level loading boundary, which belongs to SV2-004.

## Intentional differences from Solid

- **Explicit API, opt-in entry.** `compute()` keeps caching a returned
  `Promise` as a value; async behaviour is chosen with `asyncCompute`, so
  existing code and the zero-dependency signal graph are unchanged and apps
  that do not use it pay no bytes.
- **Pending is an error value.** Unresolved state travels through the existing
  cached-error path. A `watch()` whose first run reads an unresolved value
  without a guard throws `PendingError` from `watch()` like any throwing
  effect, so effects guard the read (`try` + `isPending()`) or check
  `pending()` first until the SV2-004 boundary handles it in views.
- **`AsyncIterable` closure is cooperative.** Solid closes a superseded
  iterator; Purity closes it at its next value and gives every run an
  `AbortSignal` for waits in flight, so the opt-in entry stays inside its
  existing bundle budget (slice 2).

## Acceptance tests

- source → `asyncCompute` → `compute` → `watch`: the watch never receives
  `undefined` or a `Promise`; it first sees `PendingError`, then the value.
- Run A superseded by B, A resolving last: only B's value is ever current; A's
  signal is aborted.
- A rejection of the latest run is rethrown by downstream computes; a stale
  rejection is ignored; an abort-caused rejection is ignored.
- Refetch after a settled value: readers keep the old value and
  `pending()` is `true` until the new one lands.
- Disposal mid-flight aborts the signal and ignores the settlement.
- Slice 2: an `AsyncIterable` result delivers every yielded value in order;
  a superseded or disposed run's later values are dropped and its iterator is
  closed exactly once; a `next()` rejection becomes the outcome, a stale one is
  ignored.
- `asyncCompute` reading an unresolved `asyncCompute` stays pending, then
  settles from the upstream value; an upstream refetch re-runs the downstream
  only once, with the new value.

## Consequences

- A new public entry and budget; the existing entries do not grow.
- Effects and views that read async values handle `PendingError` until the
  SV2-004 boundary lands; this is documented next to the API.

## Slice 3 — SSR priming and hydration continuity

Added optional `{ key }` (`AsyncComputeOptions`: static string or reactive
getter) to `asyncCompute(fn, options?)` in `@purityjs/core/async` for SSR
priming and synchronous client hydration adoption, together with multi-pass
`PendingError` handling in `@purityjs/ssr` (`renderToString`, `renderToStream`,
and `suspense()`).

### Server priming and hydration contract

- **Key isolation:** Server-resolved values are stored under
  `__purity_async__:<key>` in `SSRRenderContext.resolvedDataByKey` and errors in
  `resolvedErrorsByKey`, sharing the serialized `<script id="__purity_resources__">`
  (and per-boundary `<script id="__purity_resources_N__">`) transport without
  colliding with `resource(..., { key })` or `store(..., { key })` keys.
- **Multi-pass `PendingError` retry:** On pass 1, reading an uncached keyed
  `asyncCompute` registers its SSR fetch (with request/boundary `AbortSignal`
  and `boundaryIdStack` scoping) into `pendingPromises` and throws
  `PendingError`. `renderToString`, `renderToStream` shells and boundaries,
  and synchronous `suspense()` placeholders await the registered promise(s) and
  retry on subsequent passes without logging false errors. Chained keyed
  `asyncCompute` instances resolve iteratively across passes, `AsyncIterable`
  sources capture their first yielded value and close the server iterator cleanly,
  and pass-2 rejections surface to enclosing `errorBoundary()` / SSR callers.
- **Client continuity:** On the client, `asyncCompute` evaluates its static or
  reactive `key` before the first fetch; if `consumeHydrationValue` finds a
  primed value (including `0`, `false`, `""`, and `null`), the initial run
  settles synchronously with `pending() === false` and zero client fetches,
  preserving live SSR DOM. Subsequent reactive key changes trigger normal
  refetches while retaining the primed value. Because skipping the initial
  `fn` run prevents reactive tracking inside an unexecuted async computation,
  computations with reactive inputs must pass a reactive `key: () => ...`
  getter covering those dependencies (which also keeps SSR cache keys distinct
  per input), while static string keys apply to dependency-free fetches.
- **Zero browser SSR overhead:** In `"browser"` builds (`__SSR__ = false`),
  `ENABLE_SSR` dead-code-eliminates the server priming branch cleanly.

### Acceptance tests and budget impact

- `packages/ssr/tests/async-compute-ssr.test.ts` (7 cases): keyed Promise
  priming & 0-fetch hydration, reactive getter `key` refetch with retained
  content, chained keyed `asyncCompute()` across passes, `AsyncIterable` first
  yield priming & iterator cleanup, pass-2 rejection to `errorBoundary()` /
  uncaught reject, `renderToStream()` + `suspense()` boundary payload, key
  namespace isolation, falsy JSON values, and synchronous return values.
- `scripts/declaration-consumers/core.ts`: `AsyncComputeOptions` + `@ts-expect-error`
  negative contract.
- Bundle size: `core-async` measured `1,217` raw / `703` gzip / `630` Brotli
  bytes (updated budget `768` gzip / `640` Brotli); `ssr` measured `23,641` raw /
  `8,727` gzip / `7,905` Brotli (within unchanged `9,856 / 8,960` budget); no
  other package entry or app fixture exceeded its budget.
