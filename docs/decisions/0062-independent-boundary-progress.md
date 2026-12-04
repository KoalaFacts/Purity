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

- **Nested independent progress:** Inside `renderBoundary()`, non-timed-out
  view passes run with `ctx.streamingMode = true`, collecting nested deferred
  `suspense()` boundaries under `boundaryPath` (`stream:<parentId>/view/...`)
  while still keeping raw-content nested boundaries (`<textarea>`, `<title>`,
  `<style>`) inline via `inlineBoundaries` and pruning `hiddenBoundaries`.
- **Dynamic parent-after-swap queueing:** `createStream()` drives `BoundaryScheduler`
  with a live pull-based `IterableIterator` backed by `pendingQueue`. Parent
  child boundaries enqueue (via depth-first prepend) **only after** the
  enclosing parent's `<template>` + `__purity_swap(parentId)` chunk has been
  emitted and passes `</template` breakout checks — preserving client swap
  markers and working seamlessly with both default `inOrder` and
  `boundaryConcurrency(n)` without exceeding bounded concurrency.
- **Outer fault isolation:** If an outer boundary throws in `view()` or hits its
  `timeout`, its fallback renders inline (`streamingMode` off) and aborted view
  children never stream.
- **Streaming `reveal()` coordination:** `@purityjs/core/loading`'s `reveal()`
  registers `SSRRevealGroup` entries on `SSRRenderContext` behind `if (ENABLE_SSR)`
  (0 bytes in browser builds). During streaming, `suspenseSSR` suppresses
  fallbacks immediately for `tail: 'hidden'` (`<!--s:N--><!--/s:N-->`), and
  `finalizeRevealGroups()` collapses non-leader fallbacks for `tail: 'collapsed'`
  (first kept for `'forwards'`/`'together'`, last kept for `'backwards'`).
  `createStream()` holds settled member chunks in `ActiveRevealGroup` and
  releases them per `'forwards'`, `'backwards'`, or `'together'` order without
  blocking independent outside siblings, low concurrency (`limit < members`),
  or `null`/rejected peers.

### Acceptance tests and budget impact

- `packages/ssr/tests/stream-nested-reveal.test.ts` (18 cases across direct
  `renderToStream` and `renderToStreamResponse`): independent outer/nested flush,
  concurrent nested siblings, 3-level nested `hydrate()` with 0 refetches,
  raw-content inline alongside streamed sibling, inner/outer throw & timeout
  isolation, `reveal()` `'forwards'`/`'backwards'`/`'together'` + `'hidden'`/`'collapsed'`
  (top-level and nested inside deferred boundaries), low-concurrency / skipped-peer
  non-deadlock, and `cancel()`/`abort()` timer cleanup.
- Zero bundle budget raises: `core-loading` unchanged at `2,568 / 2,330` B,
  `ssr-concurrency` unchanged at `380 / 320` B, and `ssr` measured
  `26,278` raw / `9,657` gzip / `8,720` Brotli (within unchanged `9,856 / 8,960`).
