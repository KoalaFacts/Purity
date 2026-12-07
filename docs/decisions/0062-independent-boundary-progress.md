# 0062: Independent progress for streamed Suspense boundaries

**Status:** Accepted (SV2-009; slice 1 shipped in #372, slice 2 nested streaming &
`reveal()` ordering groups added; implementation slices tracked in
[the surpass-Solid ledger](../plans/surpass-solid.md))
**Date:** 2026-11-08

## Context

`renderToStream()` (ADR [0006](./0006-streaming-suspense.md)) flushes the
shell with every `suspense()` fallback, then renders the deferred views one
after another and emits their chunks in declaration order. A fast sidebar
declared after a slow feed waits for the feed: its view does not even start
until the feed's chunk has been written
([SV2-009](../solid-v2-gap-analysis.md#sv2-009)). Solid v2's streaming
renderer flushes boundary fragments as they settle. The existing stream also
promises backpressure (a view starts only when the consumer has room),
per-boundary deadlines, request abort and bounded buffering; those must hold.

## Decision

1. `RenderToStreamOptions.boundaries?: BoundaryScheduler` (also accepted by
   `renderToStreamResponse()`) decides when deferred views start and when
   their chunks are written. A scheduler receives the boundaries lazily as
   `[id, start]` pairs and yields `[id, result]` in write order. The default
   is ADR 0006's behaviour exactly: one view at a time, chunks in declaration
   order.
2. `boundaryConcurrency(n)` lives in the opt-in entry
   `@purityjs/ssr/concurrency`, so streams that keep declaration order do not
   ship it. With `n > 1` (or `Infinity`), up to `n` deferred views render at once.
   Each chunk (`<template id="purity-s-N">`, its keyed resource script and
   `__purity_swap(N)`) is emitted as soon as its view settles — ready, thrown
   (fallback chunk), timed out (fallback chunk) or skipped. The swap helper
   addresses boundaries by id, so out-of-order chunks need no client change.
3. Views are started only when the producer runs, i.e. after the consumer
   pulled. While the consumer is paused, at most `n` views are in flight and
   at most `n` rendered chunks wait in memory. `n` is the memory bound the
   application chooses; it is not a default.
4. Each boundary keeps its own render session, `onError` reporting and the
   deadlines ADR 0006 gives it (the `suspense({ timeout })` clock from the
   shell, the renderer `timeout` from when its view starts).
5. Consumer cancel or request/`signal` abort aborts every in-flight view;
   their late settlement writes nothing and no chunk follows.
6. Invalid values (non-number, `< 1`, non-integer finite numbers, `NaN`) throw
   when `boundaryConcurrency()` is called, before any render starts.
7. Size: the scheduler hook costs the main `ssr` entry 49 B gzip / 31 B
   Brotli over ADR 0006's loop; the concurrent scheduler is 380 B gzip /
   320 B Brotli in its own entry (budget `ssr-concurrency`). The first slice
   put the option and scheduler in the main entry (+187 B gzip / +159 B
   Brotli); the owner chose the opt-in entry instead.

### Intentional differences from Solid

- Opt-in, not the default: existing streams keep their byte order, and
  applications choose their own buffering bound.
- No `Reveal`-style ordering groups in this slice; ordering between sibling
  boundaries is either declaration order (`1`) or natural progress (`n > 1`).

## Acceptance tests

`packages/ssr/tests/stream-concurrency.test.ts` (direct and prepared
streams): a fast second sibling is flushed while the first is still pending;
the default keeps declaration order; with 16 large views and
`boundaryConcurrency: 3` at most 3 views start while the consumer is paused;
a throwing sibling and a ready sibling are flushed before a timed-out one,
which still reports `onError(undefined, { phase: 'timeout' })`; consumer
cancel and external abort drop every in-flight view and leave no timers;
invalid values are rejected by `boundaryConcurrency()`. The existing `stream-backpressure.test.ts` and
`render-to-stream.test.ts` suites stay unchanged and green.

## Consequences

- Pages with independent slow regions can paint each region when it is
  ready instead of in source order.
- Later slices (ledger SV2-009): nested boundaries streamed independently
  (today nested `suspense()` inside a deferred view renders inline), reveal
  ordering groups, and SV2-010 early interactivity built on out-of-order
  chunks.

## Alternatives considered

- Make natural progress the default — rejected: it changes the wire order of
  every existing stream and the memory bound becomes implicit.
- Render every deferred view eagerly after the shell — rejected: ignores
  consumer backpressure and buffers every chunk.

## Slice 2 — Nested boundary streaming and streaming `reveal()` ordering groups

Extended `renderToStream()` and `renderToStreamResponse()` (`SV2-009` slice 2)
so nested `suspense()` boundaries stream independently after their enclosing
parent boundary swaps into the DOM, and `reveal(view, { order, tail })`
coordinates sibling streamed `suspense()` boundaries across both shell and
nested deferred views.

### Nested streaming and reveal contract

- **Nested independent progress:** Inside `renderBoundary()` when an
  opt-in concurrent `boundaries` scheduler is supplied (`schedule !== inOrder`),
  non-timed-out view passes run with `ctx.streamingMode = true`, collecting nested
  deferred `suspense()` boundaries under `boundaryPath` (`stream:<parentId>/view/...`)
  while still keeping raw-content nested boundaries (`<textarea>`, `<title>`,
  `<style>`) inline via `inlineBoundaries` and pruning `hiddenBoundaries`. When
  `options.boundaries` is omitted, default `renderToStream()` keeps nested
  boundaries inline inside their parent boundary session (preserving ADR 0006
  semantics, `SSRRenderContext` shape, and parent deadline/cancellation coupling).
- **Dynamic parent-after-swap queueing:** `createStream()` drives `BoundaryScheduler`
  with a live pull-based `IterableIterator` reading from `nestedQueue` first and
  otherwise pulling directly from live `shell.boundaries` (deleting each entry on
  pull). Nested child boundaries enqueue **only after** the enclosing parent's
  `<template>` + `__purity_swap(parentId)` chunk has been emitted and passes
  `</template` breakout checks.
- **Outer fault isolation & fallback reveal isolation:** If an outer boundary throws
  in `view()` or hits its `timeout`, its fallback renders inline (`streamingMode` off)
  and aborted view children never stream. Inside `suspenseSSR`'s `renderFallback()`,
  the enclosing `revealGroupStack` is temporarily cleared so nested fallbacks never
  delay sibling `reveal()` groups.
- **Streaming `reveal()` coordination & collapsed fallback promotion:**
  `@purityjs/core/loading`'s `reveal()` registers `SSRRevealGroup` entries on
  `SSRRenderContext` behind `if (ENABLE_SSR)` (0 bytes in browser builds). During
  streaming, `suspenseSSR` suppresses fallbacks for `tail: 'hidden'`, while
  `finalizePass()` collapses non-leader fallbacks for `tail: 'collapsed'` in
  inner-to-outer order (deferring any nested fallback-child boundaries and inner
  `reveal()` groups until their collapsed fallback is promoted, and preserving
  hidden fallback HTML to emit a lightweight swap promotion when the
  `'forwards'`/`'backwards'` cursor advances to a still-pending member). `createStream()`
  queues `'backwards'` leaders first, caps `inFlight + held` at
  `boundaryConcurrency(n)`'s `limit` (with deadlock-escape for oversized `'together'`
  groups), threads a stream-shared `islandCounter` into `renderBoundary()` so
  islands assign collision-free `data-pi-id` values directly without regex-rewriting
  raw HTML literals, re-indexes `<purity-island data-pi-id>` in DOM document order
  inside `__purity_swap` / `PURITY_SWAP_SOURCE` (so slow earlier islands or fallback
  children never stall ready later islands or reverse `'backwards'` reveal order),
  and releases settled chunks per group without blocking independent outside
  siblings.

### Acceptance tests and budget impact

- `packages/ssr/tests/stream-nested-reveal.test.ts` (40 cases across direct
  `renderToStream` and `renderToStreamResponse`) +
  `packages/core/tests/__purity_swap.test.ts` (14 cases): independent
  outer/nested flush, concurrent nested siblings, default inline nested
  boundaries + top-level `reveal()`, 3-level nested `hydrate()` with 0
  refetches, raw-content inline alongside streamed sibling, inner/outer throw &
  timeout isolation, fallback-nested `reveal()` isolation, deferred
  collapsed-fallback child swaps and inner `reveal()` group preservation upon
  promotion, immediate flushing of island-bearing parents over slow fallback
  children and of `'backwards'` island leaders ahead of slow earlier peers,
  collision-free fallback-child island IDs without rewriting raw `<textarea>`
  literals + document-order DOM island re-indexing (`mountIslands`), bounded
  `inFlight + held` queuing without oversized `'together'` deadlock, `reveal()`
  `'forwards'`/`'backwards'`/`'together'` + `'hidden'`/`'collapsed'` with
  collapsed fallback cursor promotion, low-concurrency / skipped-peer
  non-deadlock, and `cancel()`/`abort()` timer cleanup.
- Browser/client entries and `ssr-concurrency` keep unchanged budgets
  (`core-loading` `2,568 / 2,330` B, `platform-islands` `3,119 / 2,713` B,
  `ssr-concurrency` `389 / 328` B under `448 / 384`, `core-ssr-bridge` `1,569 /
  1,388` B under `1,664 / 1,408`, `runtime-all` `52,127 / 46,061` B under
  `52,736 / 46,464`); the server-only `@purityjs/ssr` entry aligns its budget
  (`frozenV7Budgets36`) to `10,240 / 9,280` B, measuring `26,591` raw /
  `9,977` gzip / `9,022` Brotli.
