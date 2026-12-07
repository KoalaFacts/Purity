# 0063: Early interactivity during streaming and incremental hydration

**Status:** Accepted (`SV2-010`; tracked in [the surpass-Solid ledger](../plans/surpass-solid.md))
**Date:** 2026-12-07

## Context

`renderToStream()` and `boundaryConcurrency(n)` (ADRs [0006](./0006-streaming-suspense.md) and [0062](./0062-independent-boundary-progress.md)) flush the shell HTML early and stream resolved `suspense()` fragments out of order as their async resources settle. However:

1. Full-page `hydrate()` assumes the full stream has closed: the starter shell places its client module in the response suffix, and `suspense()` immediately runs `view()` against still-pending `<!--s:N-->` fallback markers instead of deferring adoption until `__purity_swap(N)` swaps in the resolved chunk.
2. `@purityjs/platform/islands` matches `<purity-island>` wrappers only by 1-based SSR document position at a single initial scan, re-invokes lazy import thunks per wrapper instead of deduplicating shared chunk imports, does not observe fragments spliced in later by streaming, and cannot consume document-level `#__purity_resources_N__` scripts emitted outside `<purity-island>` without deleting them before sibling islands hydrate.

`SV2-010` requires already-painted shell controls, ready out-of-order regions, and streamed islands to become interactive while slow regions remain pending, while preserving node identity, pre-hydration `<input>` edits, resource fetch counts, CSP nonces, mismatch diagnostics, and zero browser bundle budget raises.

## Decision

### 1. Streaming shell boot (`bootstrapModules`)

- Add `bootstrapModules?: readonly string[]` to `RenderToStreamOptions` (also accepted by `renderToStreamResponse()`), snapshotted in `snapshotRenderOptions(..., 'stream')` and validated in `validateRenderOptions` (rejecting empty strings, `\r`/`\n`, and `javascript:`/`vbscript:`/`data:` schemes).
- Emit `<script type="module" async${nonceAttr} src="${escAttr(src)}"></script>` inside the shell `head` immediately after the swap bootstrap script so client hydration or `mountIslands()` runs as soon as the shell paints, without waiting for the streaming body to close.

### 2. Pending-boundary registry and swap notification

- Without altering `@purityjs/core/ssr-bridge` (`PURITY_SWAP_SOURCE` stays byte-identical at `1,569 / 1,388` B), `renderToStream()` emits a small wrapper around `window.__purity_swap` when `shell.boundaries.size > 0`:
  - `window.__purity_swap.p`: `Set<number>` initialized with shell boundary IDs and extended whenever nested boundary chunks carry child IDs `c`.
  - `window.__purity_swap.l`: single optional callback `(id: number) => void` invoked after a non-promotion swap completes (`swapListeners = new WeakMap<SwapHook, Map<number, () => void>>()` dispatched on the client in `@purityjs/platform/streaming`, chaining any prior `l` hook so multiple roots compose safely).
  - Calling `__purity_swap(n, c?, k?)` registers any nested child boundary IDs `c` in `p`, runs the base DOM splice helper, and—unless `k` (`promote = 1` for collapsed-fallback promotions) is set—deletes `n` from `p` and calls `r.l?.(n)`.

### 3. Opt-in incremental full-page `suspense()` hydration (`@purityjs/platform/streaming`)

- Keep default `hydrate()` and `@purityjs/core/csr` free of streaming-boundary
  marker deferral (`core` `12,221 / 11,077`, `core-runtime` `2,019 / 1,778`, `core-hydration-bridge` `2,572 / 2,294`, `core-csr` `7,600 / 6,885`, and `runtime-all` `52,486 / 46,442` stay within their unchanged budgets, and `@purityjs/core` retains `+9,644` B tarball headroom under `473,730` B). Provide the opt-in `@purityjs/platform/streaming` entry (budget `2,368 / 2,112`, measured `2,339 / 2,082` B)
  exporting `hydrateStream(container, component)` and `enableStreamingHydration(enabled?)`:
  - Scopes `setSuspenseHydrationHook` during `hydrateStream()` (and re-arms it for nested `suspense()` during incremental boundary callbacks without leaking to subsequent plain `hydrate()` calls), while checking `!captureHydratingSuspense` inside `inflateDeferred()` so pending `<!--s:N-->` markers survive root-fragment and shadow-root inflation.
- During `hydrateStream()`, `suspense(view, fallback)` returns a `DeferredTemplate` whose hydration step locates its outer `<!--s:N-->` / `<!--/s:N-->` marker pair:
  - **Already resolved** (non-streamed `renderToString()`, or chunk `N` already settled before `hydrateStream()` ran): primes `#__purity_resources_N__` keyed entries (with cache checkpoint/rollback), adopts the DOM between `<!--s:N-->` and `<!--/s:N-->` in place, and removes both markers (plus `#__purity_resources_N__` when no islands were rendered inside the boundary).
  - **Still pending** (`window.__purity_swap?.p?.has(N)`): leaves `<!--s:N-->fallback<!--/s:N-->` untouched so the shell continues hydrating immediately around it, preserving surrounding node identity and user edits (such as typed `<input>` values), and binds an `onDispose` cleanup on the owning context.
  - When `__purity_swap(N)` swaps the resolved `<template>` chunk into place, the registered listener:
    1. Checkpoints the global hydration cache, reads `#__purity_resources_N__` (`<script type="application/json">`), and merges its `keyed` entries via `mergeHydrationCacheKeyed()` (so resolved boundary resources do not refetch on the client and do not overwrite shell or peer caches).
    2. Creates a child `ComponentContext` under the surviving parent owner, executes `view()` under `enterHydration()`, and inflates in place between `<!--s:N-->` and `<!--/s:N-->` (including custom-element DSD hydration and nested pending `suspense()` boundaries recursively).
    3. On structural mismatch throws, logs the standard walk warning, restores the cache checkpoint, tears down the failed child context, clears between `<!--s:N-->` and `<!--/s:N-->`, and fresh-mounts `view()` before `<!--/s:N-->` without disturbing already-hydrated siblings.
    4. Removes `<!--s:N-->`, `<!--/s:N-->`, and removes `#__purity_resources_N__` when no nested `<purity-island>` sits inside the adopted boundary, then schedules child mount callbacks.

### 4. Named, deduplicated, stream-observed islands

- Extend `island(view, { hydrate?, name? })` so named islands emit `data-pi-name="${escAttr(name)}"` during SSR (making conditional/skipped islands unambiguous even when conditional rendering omits earlier islands from SSR).
- Extend `mountIslands(views, { root?, onMount? })` and add `observeIslands(views, { root?, onMount?, signal? })` in `@purityjs/platform/islands`:
  - `mountIslands()` accepts either positional arrays (`IslandEntry[]`) or named manifests (`Record<string, IslandEntry>` matched via `data-pi-name`), while `observeIslands()` requires a named manifest (`Record<string, IslandEntry>`) and throws on positional arrays so out-of-order chunks never misalign by index.
  - Both deduplicate lazy `() => import(...)` / loader thunks per `IslandEntry` in a module-level `WeakMap` (evicting rejected or `null` resolutions so retries succeed).
  - `observeIslands()` runs an initial `mountIslands()` pass and attaches a `MutationObserver` on `root` (torn down by the returned cleanup function or `signal`), binding enclosing `<!--s:N-->` boundary resource scripts (`islandResourceScripts` `WeakMap`) both on initial scan (for already-swapped chunks) and on subsequent mutations while ignoring prior closed sibling boundaries, so newly swapped `<purity-island>` elements hydrate automatically while slower regions remain pending and `runtime-all` stays within its unchanged budget.
- In `hydrate.ts` (`prepareResourceHydrationCache`), when hydrating a `<purity-island>` root, scope shared `#__purity_resources*` `keyed` lookup to the island's ancestor SSR root (direct children + consecutive adjacent scripts, without scanning the whole document or crossing into independent sibling roots) plus enclosing streamed boundary scripts from `islandResourceScripts`, merged read-only alongside island-local scripts (island-local keys winning on collision).

### 5. Trusted-activation limits

The `'interact'` trigger records and replays ordinary first user actions (`click`, `submit`, and ARIA `Enter`/`Space` keydown on custom interactive roles) after hydration completes. Browsers restrict genuine transient user activation to synchronous event dispatch within the original gesture turn, so the following actions start hydration immediately without synthetic post-hydration replay:

- Modified mouse clicks (`ctrl`/`meta`/`shift`/`alt` or non-primary buttons),
- Native `<input type="file">` / `<input type="color">` pickers,
- `<a target="_blank">` and `<a download>` links,
- Web APIs gated on live user activation (`window.open()`, Clipboard/Fullscreen/Share/Permissions prompts, media `play()` with audio) triggered from an unhydrated control.

Applications needing synchronous first-click access to activation-gated browser APIs should choose `'load'`, `'idle'`, or `'visible'` rather than `'interact'`.
