# Changelog

## Unreleased

### Breaking changes

- The seven libraries now ship ES modules only. The CLI already used ESM.
  CommonJS bundles and `require` export conditions have been removed.
  Use `import { state } from '@purityjs/core'` in an ES module. In a CommonJS
  application, use `const { state } = await import('@purityjs/core')` inside
  an async function. Use `vite.config.mts` or `vite.config.mjs` for an ESM
  Vite config in a CommonJS project. Public import paths are unchanged.

### Changed

- Client AOT removes constant bindings, recognizes inline getters and indexes
  eligible selection updates in `each`, `list` and `virtualEach`. Keyed moves
  retain their lookup index. Single-observer signals and compact dependency
  storage reduce retained row memory (SV2-008, SV2-012, SV2-015).
- Visible islands defer loading until activation. Security evaluation now runs
  in CI, and the release workflow verifies all eight archives before upload
  and checks registry contents before the consumer smoke test.

- Eliminated `oldKeyIndex = new Map()` allocations in `reconcileKeys()` via a
  cleared scratch `KeyedEntry._o` index, pre-allocated `keys = new Array(len)`
  in `reconcileEach()`, and switched redundant `parentNode?.removeChild(node)`
  helpers to `.remove()` across `control.ts`, `boundary.ts`, `loading.ts`,
  `component.ts`, `elements.ts`, `control/hydrate.ts`, and
  `runtime/hydrate-runtime.ts` (`SV2-015`): `runtime-all` shrank from
  `159,079 / 52,523 / 46,437 B` to `158,924 / 52,502 / 46,390 B` (-47 Brotli B,
  +74 B headroom; `core` `11,064 B`, `core-virtual` `4,534 B`, `core-boundary`
  `1,798 B`, `core-loading` `2,320 B`), `each-heap.ts` median `1,865 B/row`,
  and Chromium `Filter 10k` flipped from `82.6 vs 66.9 ms` to `52.0 vs 53.9 ms`
  vs Solid `2.0.4`.

- Reduced `each()` per-row memory and reconcile allocation overhead (`CQ-05`
  slice 2) and eliminated dead compiler watchers without raising any bundle
  budget: static single-`Element` `each()` rows skip `nodeOwners` `WeakMap`
  registration while dynamic roots keep full `replaceOwnedNodes` tracking;
  `reconcileKeys()` adds an empty-list fast path, reuses a parallel entries
  array to skip duplicate map lookups, iterates `keyToEntry.values()` in
  `bulkClear()`, and skips `lis()` on pure deletions/unmoved insertions; and
  `@purityjs/compiler` (`genSimpleTemplate`, `genPositionalBindings`,
  `generateHydrateLinked`) guards `_w(...)` behind `if (_f0 || ...)` so
  static-expression templates create zero watchers (`each-heap.ts` median
  1,893 → 1,866 B/row; `core-virtual` 4,543 / 4,608 B Brotli; all 30 entries and
  17 fixtures pass unchanged budgets).

### Fixed

- Async routes distinguish parameters during string and streaming SSR. Delayed
  route views can adopt server-rendered controls without losing the first
  post-bind click. Empty virtual lists show their first rows in the same
  update that receives data.

- Normalized Windows path separators in
  [check-declarations.test.ts](./scripts/check-declarations.test.ts) so
  `npm run test:declarations` passes locally on Windows as well as Linux CI.

- `@purityjs/vite-plugin` now wires `configureServer` to watch route file
  `add` and `unlink` events under `routes.dir`, invalidating `purity:routes`
  and regenerating `emitTo` manifests in Vite dev without requiring a manual
  server restart (`SV2-013` slice 2).

- Client-side `asyncRoute()` in `@purityjs/router` now validates client loader
  `3xx` `Location` redirects against `http:` / `https:` URLs and falls through
  safely on unsafe schemes or malformed headers (`SV2-011`).

- `@purityjs/vite-plugin` `strictAot` output verification (`staticString`) now
  recognizes static zero-expression template-literal module specifiers and
  computed member names emitted by Rolldown minification (such as
  ``import(`@purityjs/core/jit`)`` inside split lazy chunks), preventing external
  dynamic compiler imports from bypassing strict client builds (`SV2-012`).

### Added

- The Vite plugin accepts `execution: 'js'` for independent binding groups and
  `execution: 'wasm'` for eligible numeric expressions with a JavaScript
  fallback. See the [execution report](./docs/plans/targeted-execution.md).

- Frozen `Solid 2.0.0-rc.18` comparative rows/binding benchmark and payload
  harness (`SV2-001` / `SV2-015`): added
  [bench-rc18.ts](https://github.com/KoalaFacts/Purity/blob/e966a7c7c5295380efdcff293a58e5c1acd166a3/benchmark/tools/bench-rc18.ts), extended
  [profile.ts](./benchmark/tools/profile.ts) with `filter-10k`,
  `clear-filter-10k`, `sort-label-10k`, `create-10k-bound`, and `tmpdir()`
  output, and archived
  [sv2-015-rc18-rows-binding-report.json](./benchmark/solid-v2/sv2-015-rc18-rows-binding-report.json)
  (Purity faster on 11/18 ops; combined deduplicated Brotli JS payloads
  `12,323 B` vs `15,338 B`).

- Cross-browser multi-root keyed list focus/selection preservation and lifecycle
  acceptance (`SV2-008` slice 3): upgraded
  [multi-root.html](./benchmark/apps/purity/multi-root.html),
  [multi-root.ts](./benchmark/apps/purity/multi-root.ts), and
  [virtual-browser-check.ts](./benchmark/tools/virtual-browser-check.ts) to test
  prepend, same-ID object replacement, rotate, reverse, mixed insert/removal,
  reactive `position()` actions, and exact-once `onDispose()` across both native
  `Element.prototype.moveBefore` and forced `DocumentFragment` fallback modes on
  Chromium and WebKit, and documented the focus-preservation contract in
  [docs/reactivity.md](./docs/reactivity.md).

- Vite DevTools panel `owner` and `source` attribution display (`SV2-013`
  slice 2): [devtools-client.ts](./packages/vite-plugin/src/devtools-client.ts)
  now displays `[owner]` tags, `Owner:` / `Source:` details, owner/source text
  search filtering, and a `Sources: Off / On` header toggle calling
  `__purity_inspect__.captureSources()`, with transformed-app stale-binding and
  HMR preserve-state/cleanup/reload verification in
  [devtools-browser.ts](./packages/vite-plugin/tests/devtools-browser.ts) and
  [docs/debugging.md](./docs/debugging.md).

- Published consumer upgrade, host adapter compatibility, and upgraded `--app`
  accessibility acceptance (`SV2-016`):
  - [published-smoke.ts](./packages/cli/scripts/published-smoke.ts)
    (`npm run test:published-cli`) now verifies live npm mixed-delivery
    `--app` scaffolding alongside `client` and `ssr`, recording `dist.integrity`
    and `package-lock.json` SHA-256 digests.
  - Host compatibility scripts
    ([verify-worker.mjs](./examples/ssr-stream-cf-workers/scripts/verify-worker.mjs),
    [verify-edge.mjs](./examples/ssr-stream-vercel-edge/scripts/verify-edge.mjs),
    [verify-deno-bundle.mjs](./examples/ssr-stream-deno/scripts/verify-deno-bundle.mjs))
    verify zero `node:` imports and streaming/mid-stream cancellation locally and
    in CI.
  - [sv2-016-acceptance.ts](./packages/cli/scripts/sv2-016-acceptance.ts)
    (`npm run test:browser:sv2-016`) verifies in-place `0.5.2 -> 0.6.0`
    candidate tarball `--app` upgrades, Node host contracts, and multi-engine
    `axe-core` / keyboard-only `422`+status / `320px` reflow / `200%` text-size /
    emulated `forced-colors` checks, archived at
    [benchmark/solid-v2/sv2-016-consumer-host-a11y-report.json](./benchmark/solid-v2/sv2-016-consumer-host-a11y-report.json).

- Installed-app routing, mutation, and composition acceptance (`SV2-011`,
  [packages/cli/scripts/app-composition-smoke.ts](./packages/cli/scripts/app-composition-smoke.ts),
  `npm run test:browser:app-composition` in CI): scaffolds `purity app --app`
  outside the monorepo against all 8 candidate tarballs, verifies server-only
  secret stripping, layout+page header/`Set-Cookie` merge, 404/302/500/403 HTTP
  contracts, nested `/admin/_404`, no-JS POST (`422` / `303` PRG), and explicit
  opt-in SPA composition (`configureNavigation`, keyed `each(() => [routeKey()])`
  - `asyncRoute()`, `enhanceForms`) preserving outer shell input identity across
    `422` focus/input retention, aborted-POST retry, targeted `[['notes']]` query
    invalidation, dynamic/search params, back/forward history, error recovery, and
    stale-loader cancellation, with explicit document vs SPA navigation guidance in
    [docs/server-rendering.md](./docs/server-rendering.md) and archived comparator
    evidence at
    [benchmark/solid-v2/sv2-011-app-composition-report.json](./benchmark/solid-v2/sv2-011-app-composition-report.json).

- Installed-consumer strict-AOT & restrictive-CSP acceptance suite (`SV2-012`,
  [packages/vite-plugin/tests/strict-aot-csp-smoke.ts](./packages/vite-plugin/tests/strict-aot-csp-smoke.ts),
  `npm run test:browser:strict-aot-csp` in CI): packs candidate `@purityjs/*`
  tarballs outside the monorepo, builds lazy file-system routes and lazy/streamed
  islands with SSR (`npm ci --omit=dev` prod deploy), verifies actionable negative
  builds, audits every emitted client chunk with `oxc-parser` (7 chunks totaling
  `56,379` raw / `20,345` gzip / `18,190` Brotli B with 0 `Function()` / `eval()` /
  compiler references), archives
  [benchmark/solid-v2/sv2-012-strict-aot-csp-report.json](./benchmark/solid-v2/sv2-012-strict-aot-csp-report.json),
  and exercises buffered/SPA hydration (`script-src 'self'`) and progressive
  streaming (`script-src 'self' 'nonce-...'`) without `check:bundle` budget changes;
  when pending `suspense()` boundaries keep the stream open, `renderToStream()`
  folds escaped `import(...)` bootstrap calls into the nonced `window.__purity_swap`
  `<script>` so WebKit boots hydration before stream EOF.

- Early interactivity during SSR streaming and named/streamed islands
  ([ADR 0063](./docs/decisions/0063-streaming-early-hydration.md) `SV2-010`):
  - `renderToStream()` and `renderToStreamResponse()` accept
    `bootstrapModules?: readonly string[]` (snapshotted, validated against
    empty/multiline and `javascript:`/`vbscript:`/`data:` URLs, emitted as
    `<script type="module" async>` with strict-CSP `nonce` at the end of the
    shell) and wrap `window.__purity_swap` with a `.p` pending boundary `Set`
    and `.l` post-swap callback hook (extended on nested child chunks and
    preserved across collapsed-fallback promotions).
  - Opt-in `@purityjs/platform/streaming` (`hydrateStream`,
    `enableStreamingHydration`) adopts painted shell controls and fast
    out-of-order `suspense()` boundaries immediately while slower boundaries
    stay pending, preserving DOM node identity, pre-hydration `<input>` edits,
    array views, reactive accessor slots, `each()` fragment-row ownership on
    settle/reorder, nested `<!--s:N-->` markers, custom-element DSD trees, keyed
    boundary resource priming (`#__purity_resources_N__`, 0 client refetches),
    enclosing error-boundary propagation on stream view failures, mismatch
    diagnostics, and walk-error fresh-mount recovery.
  - `@purityjs/platform/islands` adds optional `name?: string` on
    `island(view, options)` (`data-pi-name`), named manifests
    (`Record<string, IslandEntry>`) in `mountIslands()`, `WeakMap` lazy-thunk
    deduplication with failure eviction, named-only `observeIslands()` with
    `MutationObserver` + `AbortSignal` cleanup and enclosing `<!--s:N-->`
    boundary script binding (`islandResourceScripts`) for pre-swapped and
    late-streamed islands, root-scoped `#__purity_resources*` shared resource
    priming in `hydrate()` (isolated across independent SSR roots, read-only,
    with island-local precedence), and documented `'interact'`
    trusted-activation limits.
  - Added opt-in bundle budget entry `platform-streaming` (`2,368 / 2,112` B;
    measured `2,339 / 2,082` B) without raising any existing budget (`core`
    `12,221 / 11,077`, `core-runtime` `2,019 / 1,778`, `core-ssr-bridge`
    `1,569 / 1,388`, `core-hydration-bridge` `2,572 / 2,294`,
    `platform-islands` `3,441 / 3,059`, `ssr` `10,223 / 9,247`,
    `runtime-all` `52,486 / 46,442`; core tarball total `464,086` B with
    `+9,644` B headroom under `473,730` B).

- Nested boundary independent streaming and streaming `reveal()` ordering groups
  ([ADR 0062](./docs/decisions/0062-independent-boundary-progress.md) `SV2-009`
  slice 2): `renderToStream()` and `renderToStreamResponse()` keep default
  inline nested boundaries when `options.boundaries` is omitted, and stream
  nested `suspense()` boundaries independently with `boundaryConcurrency(n)` once
  their parent chunk swaps in (keeping raw-content descendants inline, isolating
  outer timeouts/throws, and renumbering `island()` IDs in document manifest
  order across out-of-order boundaries without holding non-island siblings).
  `reveal(view, { order, tail })` coordinates sibling streamed `suspense()`
  chunks across `'forwards'`, `'backwards'`, and `'together'` with `'hidden'` /
  `'collapsed'` fallbacks (isolating fallback children, deferring collapsed
  fallback children and inner `reveal()` groups until promotion, enforcing
  `inFlight + held <= limit`, promoting collapsed fallbacks as the cursor
  advances, and pairing a stream-shared `islandCounter` — without regex-rewriting
  raw HTML — with `__purity_swap` document-order DOM re-indexing so neither fast
  islands nor `'backwards'` leaders stall) with zero browser bytes in
  `core-loading` (`2,568 / 2,330` B unchanged); `platform-islands` stays
  `3,119 / 2,713` B, `core-ssr-bridge` measures `1,569 / 1,388` B (budget
  `1,664 / 1,408`), `ssr-concurrency` measures `389 / 328` B (budget
  `448 / 384`), and the server-only `ssr` entry measures `26,591` raw / `9,977`
  gzip / `9,022` Brotli (budget `10,240 / 9,280`).

- `transaction()` integration with `store()` drafts (`tx.update()` /
  `tx.optimisticUpdate()`) and `@purityjs/platform/actions` `optimistic()`
  ([ADR 0059](./docs/decisions/0059-async-transaction.md) slice 3): stages store
  draft mutations across async work and layers tentative store drafts with
  nested object/array tracking, external write adoption, atomic callback
  throw recovery, and overlapping-transaction replay inside the settlement
  batch without growing `@purityjs/core/store` (`1,920 / 1,768` B). Wires
  `optimistic(action, options)` onto `transaction()` so `pendingTransactions()`
  tracks in-flight actions, `apply(args, tx)` and optional `commit(args, res,
  tx)` compose with `tx.optimistic()`/`tx.optimisticUpdate()`, and owner
  disposal aborts the request and runs rollback once; `platform-actions` stays
  within its existing `4,736 / 4,224` B budget (`4,490 / 4,020`), and opt-in
  `core-transaction` budget updates to `2,112 / 1,920` B gzip / Brotli
  (measured `2,055 / 1,864`).

- `asyncCompute(fn, { key })` SSR priming and client hydration continuity
  ([ADR 0054](./docs/decisions/0054-async-derivation.md) slice 3): awaits keyed
  Promise and `AsyncIterable` derivations across `renderToString`,
  `renderToStream`, and `suspense()` SSR passes (isolated under
  `__purity_async__:<key>` in the hydration payload), supports reactive key
  getters, and adopts primed values synchronously during `hydrate()` with zero
  initial client fetches and retained refetch continuity. Updated `core-async`
  budget to 768 / 640 B gzip / Brotli (measured 703 / 630); `ssr` stays within
  its unchanged `9,856 / 8,960` budget (`8,727 / 7,905`).

- `reveal(view, options?)` and `loading()` SSR markers (`<!--ld:v-->` /
  `<!--ld:f-->`) + client `hydrate()` adoption
  ([ADR 0057](./docs/decisions/0057-loading-boundary.md) slices 2–3):
  coordinates sibling `loading()` reveal order (`'forwards'`, `'backwards'`,
  `'together'`) and waiting fallbacks (`'collapsed'`, `'hidden'`), emits SSR
  boundary markers, and adopts matching views or fallbacks in place across root
  `hydrate()`, `when()`, `each()`, DSD shadow roots, and `suspense()` streams
  without disconnecting live DOM. Updated `core-loading` budget to 2,624 /
  2,368 B gzip / Brotli (measured 2,568 / 2,330); no other entry grew.

- `errorBoundary(view, fallback)` SSR boundary markers (`<!--eb:v-->` /
  `<!--eb:f-->`) and client `hydrate()` adoption
  ([ADR 0056](./docs/decisions/0056-error-boundary.md) slice 2): adopts
  whichever branch rendered on the server (view or fallback, including
  `@click=${reset}` handlers), cleanly reconciles server/client drift,
  supports root `hydrate()`, `when()`, `each()` row mappers, DSD shadow
  roots, and streaming `suspense()` chunks, and guards hydrated subtrees
  against later reactive throws while keeping matching DOM nodes connected in
  place. Updated `core-boundary` budget to 2,048 / 1,856 B gzip / Brotli
  (measured 2,012 / 1,817); `core-runtime` stays within its unchanged `2,048 /
  1,792` budget (`2,019 / 1,778`).

- `reconcile(target, next, options?)` and `store(initial, { key })` SSR
  serialization / client hydration adoption in `@purityjs/core/store`
  ([ADR 0055](./docs/decisions/0055-property-store.md) slice 2): adopts keyed
  snapshots in place by stable ID (`default: 'id'`, or custom key/selector/`null`
  positional mode, plus `merge`) without breaking view proxy identity or
  unrelated property subscriptions, and serializes/adopts `{ key }` stores across
  `renderToString`, `renderToStream`, and `hydrate()`. Updated `core-store`
  budget to 1,920 / 1,792 B gzip / Brotli (measured 1,920 / 1,768).

## 0.6.0

### Added

- `from(subscribe, initial?)` in the new opt-in entry `@purityjs/core/from`
  ([ADR 0060](./docs/decisions/0060-owner-composition.md) slice 2): reads a
  push-based external source (a store's `subscribe`, an emitter, an
  observable) as a reactive accessor; the unsubscribe function runs exactly
  once when the creating component, effect run, `each()` row or `root()` is
  disposed. Throws outside any owner. New bundle budget `core-from`.

- `virtualEach()` row renderers get `each()`'s third argument,
  `position: () => number` — the row's current index in the whole list (not
  the rendered window), updated on keyed moves without re-rendering the row
  ([ADR 0058](./docs/decisions/0058-each-current-position.md) slice 2).

- `pendingTransactions()` from `@purityjs/core/transaction`
  ([ADR 0059](./docs/decisions/0059-async-transaction.md) slice 2): the
  tracked number of running transactions, falling in the same batch as each
  commit or rollback. `core-transaction` stays inside its budget.

- `asyncCompute(fn)` accepts `AsyncIterable` results
  ([ADR 0054](./docs/decisions/0054-async-derivation.md) slice 2): each yielded
  value becomes current, `pending()` is `true` until the first one, rejections
  become the outcome, and a superseded or disposed run drops later values and
  closes its iterator. `core-async` stays inside its budget.

- `__purity_inspect__` nodes carry `owner` (component tag path, outermost
  first) and, after `__purity_inspect__.captureSources(true)`, `source` (the
  creation stack frame) in development builds
  ([ADR 0061](./docs/decisions/0061-inspector-attribution.md)); production
  builds are unchanged.
- `getOwner()`, `runWithOwner(owner, fn)` and `root(fn)` in the new opt-in
  entry `@purityjs/core/owner`
  ([ADR 0060](./docs/decisions/0060-owner-composition.md)): bind work created
  in a later callback to a component, effect run or row so it is released with
  it (released at once if that owner is already gone or being released), and create detached
  owners whose `dispose` releases them exactly once. New bundle budget
  `core-owner`.
- `boundaryConcurrency(n)` in the new opt-in entry `@purityjs/ssr/concurrency`
  ([ADR 0062](./docs/decisions/0062-independent-boundary-progress.md)), passed
  as the new `boundaries` option of `renderToStream()` /
  `renderToStreamResponse()`: up to `n` deferred `suspense()` views render
  at once and each chunk is flushed as soon as its view settles, so a fast
  region no longer waits for a slow sibling declared before it. Views still
  start only on consumer demand, so at most `n` rendered chunks are buffered.
  Without it the stream keeps declaration order. New bundle budget
  `ssr-concurrency`.
- `transaction(fn)` in the new opt-in entry `@purityjs/core/transaction`
  ([ADR 0059](./docs/decisions/0059-async-transaction.md)): writes staged with
  `tx.set()` are applied in one batch when the async work resolves and
  discarded when it rejects; `tx.optimistic()` shows a tentative value at once
  and removes it exactly once when the transaction settles. Overlapping
  tentative values stack per signal; disposing the owner it was started in
  (setup or render) aborts it.
  New bundle budget `core-transaction`.
- `each()` passes the row renderer a third argument, `position: () => number`,
  the row's current index ([ADR 0058](./docs/decisions/0058-each-current-position.md)).
  It follows keyed reorders without re-rendering the row (same nodes, focus
  and input state), is created lazily on first read, and is supplied on the
  server (`eachSSR`) and to hydrated rows. Existing arguments are unchanged.
- `asyncCompute(fn)` in the new opt-in entry `@purityjs/core/async`
  ([ADR 0054](./docs/decisions/0054-async-derivation.md)): feed a
  Promise-returning computation into ordinary `compute()` chains. Unresolved
  reads throw `PendingError` (test with `isPending`), which downstream computes
  cache and rethrow, so no `undefined` or `Promise` reaches application code as
  data; refetches keep the previous value while `pending()` is `true`; a newer
  run aborts the previous run's `AbortSignal` and only the latest run can become
  current. Existing entries do not change size.
- `store(initial)` in the new entry `@purityjs/core/store` ([ADR 0055](./docs/decisions/0055-property-store.md)):
  property-granular nested state. Reads through the returned read-only view
  track one property at a time (key sets and array length separately);
  `update(draft => …)` applies writes in one batch and notifies only readers
  of changed properties. New bundle budget `core-store`; no existing entry
  changes size.
- `errorBoundary(view, fallback)` in the new opt-in entry
  `@purityjs/core/boundary` (ADR 0056): a throw while the view renders, or later
  from one of its bindings or watches, replaces only that part of the page with
  `fallback(error, reset)`; `reset()` renders the view again, and a throwing
  fallback reaches the next outer boundary or the component's `onError`. On the
  server a synchronous throw renders the fallback. Hydrated content is not
  guarded yet.
- `loading(view, fallback)` in the new opt-in entry `@purityjs/core/loading`
  (ADR 0057): while the view's first render reads an unresolved
  `asyncCompute()` value it shows `fallback()`, and renders the view once that
  value settles; after that a refetch keeps the shown view, its DOM nodes and
  edited input state. Rejections go to the surrounding `errorBoundary()` or
  `onError`. On the server an unresolved read renders the fallback.
  `PendingError` gains an optional `source`. New bundle budget `core-loading`.

### Changed

- Text slots (`${() => value}` rendering a string, number or boolean) skip the
  DOM write when the text is unchanged and no longer allocate a node list for a
  text update. Re-running a grouped template watcher for a sibling binding no
  longer queues a `characterData` mutation on unchanged text.
- Attribute (`name=${() => v}`), boolean-attribute (`?name=`) and property
  (`.name=`) bindings remember their last value and skip the write when a
  sibling binding in the same template changes. A focused input's typed value,
  caret and selection are no longer reset by an unrelated update, and unchanged
  attributes no longer trigger style invalidation. A binding still writes when
  its own value changes; a DOM value changed outside Purity is no longer
  overwritten by a sibling's update.
- `each()` and `list()` compute each row key once per update (twice before for
  any change of order) and before any new row is created, so a throwing key
  function no longer creates and then discards rows. The keyed diff skips the
  unchanged rows at the start and end of the list and releases, indexes and
  reorders only the changed range. An `each()` inside a `when()`/`match()`
  branch or inside another row no longer rewrites the branch's node list when
  its keys are unchanged.
- `each()` rows hold item and position state in a bare item signal instead of
  full `state()` objects, reducing per-row heap overhead.
- Signal graph propagation reuses a module-level stack in `markCheck` and
  allocates in `resolveCheck` only when descending.
- Update `@purityjs/vite-plugin`'s `oxc-parser` dependency from 0.156.0 to
  0.160.0.
- Update new project scaffolds to install the 0.6.0 package set.

### Fixed

- A `watch()` or `onDispose()` created directly in a `root()` that was
  already disposed inside its own `fn` (or in a destroyed component or a
  disposed effect run) is released at once instead of registering into a
  disposer list nobody runs, so late or racing setup code no longer leaks
  effects ([ADR 0060](./docs/decisions/0060-owner-composition.md)), and a
  throwing late disposer is logged rather than propagated.
- `each()` and `debounced()` store function-valued items/values as data rather
  than invoking them as state updaters.
- Standalone `generate()`'s `__purity_sw__` helper reuses Text nodes and skips
  unchanged text writes to match runtime `swapSlot`.
- Preserve the first binding write in compiled grouped template watchers when an
  accessor returns the values array itself.

- `@purityjs/vite-plugin` file-system routes: a `loader` exported on the same
  line as other code (`export default Page; export const loader = …`) or in a
  multi-declarator export (`export const meta = {}, loader = …`) is now
  flagged `hasLoader: true`, so the router runs it; before, the line-anchored
  scan missed it and the loader never ran. Detection now uses the module's
  static exports via `oxc-parser`, so `loader` text inside a string and a
  type-only `export type { loader }` no longer set the flag (ADR 0022 amended).
- `@purityjs/vite-plugin`: the on-disk `routes.ts` written for a TypeScript
  `emitTo` path is const-asserted, so `import { routes } from
  './.purity/routes.ts'` keeps literal patterns and `hasLoader` flags.
  Before, `pattern` widened to `string`, `LoaderDataOf<'/users/:id', typeof
  routes>` was `undefined`, and `asyncRoute(routes[i], …)` failed under
  `exactOptionalPropertyTypes` (ADR 0032 amended, ADR 0034). The virtual
  module and non-TypeScript emit paths are unchanged.
- `@purityjs/vite-plugin` declarations compile without Node types. The built
  `index.d.ts` named Node's global `Buffer`, so a client tsconfig without
  `@types/node` and with `skipLibCheck: false` failed with TS2591 as soon as
  it imported `LoaderDataOf` or the emitted `routes.d.ts`. The inline-limit
  callback now receives Node's `Buffer` when Node types are loaded and
  `Uint8Array` otherwise. Emitted JavaScript is unchanged.
- `@purityjs/vite-plugin` types work under `exactOptionalPropertyTypes`:
  `const plugin: Plugin = purity()` failed because the `resolveId`/`load`/
  `transform` options and `PurityOutputOptions.paths` rejected the
  `undefined` Vite passes, and `purity({ hydratable: flag })` with
  `flag: boolean | undefined` was rejected. Every optional member of
  `PurityPluginOptions`, `RoutesOptions` and the hook parameter types now
  accepts `undefined`. Emitted JavaScript is unchanged.
- `watch()` accepts effects and callbacks with any return type. A returned
  function still runs as cleanup and other values are ignored, as at runtime;
  before, `watch(() => console.log(count()))` — the README example — and
  `watch(count, (v) => list.push(v))` failed to type-check under `strict`.
- Untyped `component()` calls type-check: props default to
  `Record<string, any>` and slots to no-argument accessors (they defaulted to
  `never`, so `({ title }, { default: body }) => … ${body()}` from the README
  failed under `strict`). Explicit generics are unchanged.
- `each()`, `when()`, `match()` and `virtualEach()` are typed as returning
  `DocumentFragment`, like `html`, so `parent.appendChild(each(…))` and a
  `when()` returned from an `each()` row compile. The runtime values are
  unchanged.
- `@purityjs/ssr`'s `html` is a typed drop-in inside components and list
  rows: `component()` render functions and `each()`/`virtualEach()` row
  callbacks accept its `SSRHtml` result (``component('x', () => html`…`)``
  with the server `html` failed to type-check).
- `purity()` from `@purityjs/vite-plugin` is checked against Vite's `Plugin`
  type at build time, so a hook that drifts from Vite's signature fails the
  package build instead of a consumer's strict config.
- `@purityjs/vite-plugin`'s published hook types no longer use `any`: hooks
  take `this: unknown` and read only the exported `PurityHookContext` members
  (`warn`, `environment.config.consumer`); `generateBundle` takes the exported
  `PurityOutputOptions` and `PurityOutputBundle`. The stale hand-written
  `src/index.d.ts` (it declared only `include`/`strictAot` and `transform`)
  is removed; the generated `dist/index.d.ts` is the declaration file.

## 0.5.2

### Fixed

- Compile a lone `${...}` directly inside `<table>`, `<tbody>`, `<thead>`,
  `<tfoot>`, `<tr>` or `<colgroup>` to a comment placeholder instead of a text
  placeholder. The HTML parser moves text out of these elements, so the old
  placeholder broke slot paths and stopped `each()` rows rendering inside a
  table section unless an adjacent `${null}` was added.
- Release a component's `onMount` callbacks even when one of them throws an
  unhandled error, so their closures are not retained.
- Update new project scaffolds to install the 0.5.2 package set.

### Changed

- Update the Vite plugin's `oxc-parser` dependency from 0.154.0 to 0.156.0.

## 0.5.1

- Complete the coordinated package release with README documentation for every package.
- Update new project scaffolds to install the 0.5.1 package set.

## 0.5.0

### Added

- Split the framework into `@purityjs/signals`, `@purityjs/compiler`,
  `@purityjs/core`, `@purityjs/router`, `@purityjs/platform`, `@purityjs/ssr`,
  `@purityjs/vite-plugin`, and `@purityjs/cli`. See the
  [entry-point guide](docs/core-entry-points.md) before upgrading.
- Use strict client-only AOT by default; opt in to hydration with
  `purity({ hydratable: true })`. Template transformation
  failures report source locations instead of falling back to JIT, and client
  output checks reject retained Purity runtime compilation. SSR keeps its
  server compiler support. See [strict AOT builds](packages/vite-plugin/README.md#strict-aot-builds).
- Record the [SolidJS competitor roadmap](docs/solid-competitor-roadmap.md),
  separating stable behavior contracts, forward targets, and release evidence.

### Fixed

- Send later component-owned watch/effect failures to the existing `onError`
  chain after releasing failed-run work. Independent queued effects keep
  running; unhandled failures still reach the console, and initial watch
  failures remain synchronous.
- Run error handlers under the component receiving the error, so reactive
  recovery work and disposal hooks belong to that component and are released
  when it unmounts, including when a parent handles a descendant's failure.
- Update development/deployment transitives to fast-uri 3.1.9, Undici 7.30.1,
  and Zod 4.6.6. Scope the Zod override to Vercel and verify the installed
  builder and schema consumers; see the [tooling scope and remaining v3 use](docs/security.md#development-and-deployment-dependencies).
- Update the development glob and minimatch overrides to address the
  filesystem traversal and glob amplification advisories. Verify the Vercel
  Edge builder and isolated streaming responses with the updated dependencies.

### Changed

- Upgrade Purity packages together to 0.5.0 and rebuild client and server
  output. Router and platform features use their own package imports, and
  templates use the core JIT entry when runtime compilation is needed.
- Replace the `each(..., { virtual: true })` option with `virtualEach()` from
  `@purityjs/core/virtual`. The former `@purityjs/core/internal` entry is no
  longer exported; see the [upgrade mapping](docs/core-entry-points.md#upgrading-from-040).
- Reduce the local 0.5.0 core installation archives, including signals and
  compiler, to 333,157 bytes compressed versus 947,461 bytes for the published
  0.4.0 core archive (64.8% less). This measures npm archives, not browser
  bundle size. See the [merged-source measurement](benchmark/bundle-size/evidence/2026-11-02-core-pack-50/merged-main-local.json)
  and [earlier audit](benchmark/bundle-size/evidence/2026-11-02-core-pack-50/README.md).
- Share the programmatic component factory's final render/mount path while
  preserving callback-slot discovery and lifecycle order. Remove redundant
  ownership lookups and cleanup wrappers, keeping the original bundle limits;
  preserve the [measured inputs and results](benchmark/bundle-size/evidence/2026-10-24-reactive-errors/README.md).
- Use Apache-2.0 for Purity from 0.5.0. Preserve the original MIT copyright and
  permission notice for earlier source; published releases through 0.4.0 remain
  MIT. Third-party components retain their own licenses.
- Include the full license and applicable retained notices in each of the eight
  npm tarballs, with package-level checks in CI and the manual publish preflight.
  See [licensing scope](docs/licensing.md).

## 0.4.0 — 2026-10-23

Coordinated release of `@purityjs/core`, `@purityjs/ssr`,
`@purityjs/vite-plugin`, and `@purityjs/cli`. It changes ownership and
rendering behaviour that existing apps can observe; read the upgrade notes.

### Changed

- Isolate the Vite plugin's text-edit and source-map helpers for dependency-free
  testing, preserving generated code, mappings, and public type exports.
- Share SSR session caches and per-pass defaults across string, shell, and
  boundary rendering while preserving mode-specific context fields and policies.
- Separate passive SSR context state and hydration caches from server adapter
  registration, removing the internal runtime import cycle while preserving
  entry exports, render-pass scope cleanup, and resource cancellation behavior.
- Split core into feature entry points and separate JIT compilation, AOT runtime,
  and compiler tooling. Move scope ownership below rendering and reactivity.
  Migrate imports using the [entry-point mapping](docs/core-entry-points.md).
  Upgrade the Vite plugin with core: server action handlers are stripped from
  client code when imported from `@purityjs/core/actions`.
- Preserve the previous all-features bundle limits and enforce smaller limits
  for individual entries. Keep the root and AOT runtime free of JIT code.
- Register server control-flow rendering when an SSR pass starts, removing
  HTML string builders and streaming suspense handling from client controls.
  Preserve marker grammar, duplicate-key diagnostics, and cancellation behavior.
- Register server resource handling at SSR entry so client resources no longer
  retain multipass fetching and boundary cancellation implementations. Preserve
  retry, polling, hydration caches, and eager/lazy resource behavior.
- Compile proven ordinary `each` calls to a smaller list runtime without
  virtual scrolling code. Keep `each(..., { virtual: true })` and dynamic
  options unchanged; upgrade core and the Vite plugin together.
- Effects own the reactive work they create. Watchers, computes and bindings
  created inside an effect, a `when()`/`match()` branch or an SSR render pass
  are disposed when that owner re-runs or goes away, instead of accumulating.
- `when()` and `match()` dispose the hidden branch. Showing it again renders it
  fresh, so local state inside a branch does not survive a switch.
- Attributes that mix literal text with an interpolation (`title="x ${v}"`,
  `class="a-${b}"`) are compile errors, at runtime and in AOT builds. They were
  previously compiled with the expression silently dropped.
- Raw-text and RCDATA elements (`<style>`, `<script>`, `<textarea>`, `<title>`)
  render the same on the client, in SSR and after hydration. SSR no longer
  writes hydration markers or entity-escapes `<style>` content inside them,
  the template parser reads their content as text up to the element's own end
  tag, and they accept nested templates and control flow, contributing their
  text. Only HTML-namespace elements qualify; SVG and MathML elements of the
  same name parse markup. Nested SSR HTML inside them is treated as
  well-formed framework output: for malformed markup (implied end tags, table
  foster parenting) the SSR `textContent` can differ from the client until
  hydration rewrites it.
- A `compute()` that throws caches its error and rethrows it on every read
  until a source changes, instead of returning its previous value.
- All four packages declare `"sideEffects": false`, and production builds drop
  the inspector hook (gated on `NODE_ENV`).

### Fixed and improved

- Preserve field-error accessibility references when validated forms move between
  shadow trees containing conflicting generated IDs.
- Cancel enhanced form requests and restore their state when forms or their hosts
  are removed inside shadow trees, while preserving connected synchronous moves.
- Keep asynchronous form validation messages associated with the correct field
  inside shadow roots, including independently enhanced sibling forms.
- Update the documentation site to markdown-it 15.0.3 to fix parser denial-of-service
  advisories, without changing framework runtime dependencies.
- Cancel a pending navigation loader when the next route skips view transitions,
  including routes that honor a newly enabled reduced-motion preference.
- Keep shared query requests and browser revalidation alive when their first
  consumer unmounts, while releasing each consumer's custom-state bindings.
- Keep pending resource requests and retries alive when source dependencies
  change without changing the key, avoiding a permanently loading resource.
- Cancel pending resource polling timers when their component or effect owner
  is disposed, including successful and failed fetches.
- Preserve AOT warning and source-map positions for CR and Unicode line
  separators, including multiline slot expressions in client and SSR output.
- Run custom-element and factory-component mounted hooks under their owner,
  so reactive work and cleanup registered there are released on teardown.
  Cancel queued and remaining mounted hooks when their component is removed.
- Avoid a secondary TypeError when an error handler unmounts its component
  and releases the remaining handlers, while retaining teardown error reporting.
- Release subscriptions and completed child scopes when component or list-row
  initialization throws, while retaining committed row data when a later key
  or row initializer fails during an update. Failed component renders retain their existing lifecycle
  and error-propagation behavior.

- Keep the Vercel example's Edge runtime declaration in a tracked API wrapper
  so the deployment builder recognizes it after bundling. Verify the real
  builder output and streaming responses in an isolated Edge runtime in CI.
- Reactive child bindings render returned DOM nodes and templates instead of
  stringifying them, and release the previous child scopes on updates.
- `list()` shares the keyed reconciler used by `each()`, including duplicate-key
  diagnostics and ownership cleanup.
- Browser signals share listener binding and cleanup across modern and legacy
  event targets.
- `each()` and `list()` keep DOM and scopes consistent when keys repeat.
- Effects that feed each other through signals are cut off after a bounded
  number of runs per flush instead of looping.
- Dirty propagation and CHECK resolution are iterative, so very long derived
  chains no longer overflow the call stack.
- `compute()` created in a disposed scope is released and dead observer edges
  are dropped.
- A watcher that disposes itself mid-run (`stop()` in its callback, or
  unmounting its owner) releases the cleanup it returns and the reactive work
  it creates afterwards, instead of leaking them.
- `mediaSignal()` and `devicePixelRatioSignal()` pair listener attach/detach
  correctly on legacy and adversarial `MediaQueryList` targets.
- Upper-case void tags (`<BR>`) serialize without a closing tag, and static
  `<style>`/`<script>` content is no longer entity-escaped.
- A leading newline in `<textarea>`, `<pre>` and `<listing>` survives SSR and
  the client cloning path.
- The Vite plugin compiles only `html` tagged templates found in the module
  AST, not text in comments or string literals. Import cleanup and helper
  insertion also use parsed declarations, preserving literal import text,
  remaining bindings, comments and call annotations.
- AOT-compiled modules no longer break when user code declares a binding with
  the name of a helper the Vite plugin injects (`__purity_fl__` and friends).
- Client and SSR coerce values the same way (arrays, functions, `null`/`false`).
- Scaffolded projects use TypeScript `^7.0.2`.

### Security

- SSR writes every `<` in dynamic `<style>` content as the CSS escape `\3c `.
  CSS reads it as `<`, but no context can turn it into a tag: not the style
  itself, an SVG/MathML parent, or a parent template the style is spliced into
  at runtime. Until hydration, such a style's `textContent` shows the escape.
- Raw-text detection follows the HTML parser's foreign-content, integration
  point and script-escape rules; when unsure, content is escaped.

### Upgrade notes

- Update all four packages together to 0.4.0. The SSR and Vite plugin packages
  require `@purityjs/core` `^0.4.0`; generated projects use the same range.
- Migrate imports using the [0.4 entry-point guide](docs/core-entry-points.md).
  `html` moves from the root to `/jit`; browser integrations, router, actions,
  islands, and query APIs move to their feature subpaths. Types follow their
  feature. SSR-only `html` remains in `@purityjs/ssr`.
- Rebuild both client and server output with the upgraded Vite plugin. Runtime
  helpers move from `/compiler` to `/runtime` or `/internal`; removed generator
  wrappers and `valueText` are detailed in the entry-point guide. Do not reuse
  pre-0.4 generated templates or mix source and dist aliases.
- Keep state that must survive a `when()`/`match()` switch outside the branch
  (a signal in the parent).
- Bind a mixed attribute as one expression, e.g.
  ``title=${() => `x ${v()} y`}``.
- `<title>`/`<textarea>` SSR output changes: no `<!--[-->` markers, and
  `<textarea>`/`<pre>`/`<listing>` content is preceded by one newline that the
  browser consumes. Update snapshot tests that pin the old output.
- Bundlers may discard side-effect-only imports such as
  `import '@purityjs/core'` because the packages declare `sideEffects: false`;
  import the APIs you use.
- Package bundle budgets now track published entries; the `@purityjs/core/compiler`
  budget grew with raw-text support (see `benchmark/bundle-size`).

## 0.3.4 — 2026-10-05

### Fixed

- Materialise templates inside nested array slots when hydration recreates an
  array item. Preserve real child nodes, event handlers and reactive bindings
  instead of rendering `[object Object]`. Flatten mixed arrays without mutating
  caller data and ignore cyclic repeats consistently with SSR.

### Security

- Reject markup-injecting doctype options consistently in buffered, streaming, and static
  SSR before starting components or request cancellation scopes. Snapshot validated
  supported render options, including inherited defaults and getters, so component
  code cannot change the later streaming prefix or nonce. Reject non-string doctypes
  and nonces without invoking potentially stateful string conversions.

## 0.3.3 — 2026-10-04

Coordinated security patch for `@purityjs/core`, `@purityjs/ssr`,
`@purityjs/vite-plugin`, and `@purityjs/cli`.

### Fixed

- Detach repeated signal reads correctly after nested bindings are removed.
  Invalidate removed observer back-pointers before swap-and-pop so disposal
  and dependency truncation cannot leave stale subscriptions or break later cleanup.

### Security

- Escape HTML delimiters and Unicode line separators in generated JavaScript
  string literals so inline embedding cannot terminate the enclosing script.
- Reject dynamic script source and script content property bindings in runtime,
  AOT, SSR, and hydration compilation, including nested templates.
- Enforce same-origin `Origin` and reject cross-site Fetch Metadata before
  `handleAction()` executes a matched mutation. API clients must send Origin;
  handlers remain responsible for authentication and authorization.
- Generated Node adapters reject authority-changing request targets and static
  symlink/junction reads outside the public client directory. Existing apps
  must apply the adapter source changes and redeploy; a CLI upgrade alone
  cannot update an already generated server.

Evidence and migration boundaries: [security audit](docs/security-audit-2026-10-03.md).

### Migration

- Upgrade the Purity packages together to 0.3.3, rebuild client and server
  artifacts, and redeploy. SSR, Vite plugin peers, and CLI-generated projects
  now require core `^0.3.3`.
- Keep script source static and serialize data separately. Dynamic script
  content, including `.text`, is rejected even in scripts declared as JSON.
- Non-browser action clients must send an exact matching HTTP(S) Origin.
  Authentication and authorization remain the application's responsibility.
- Existing generated Node servers need the adapter source fixes applied.
  Upgrading the CLI does not rewrite a previously scaffolded `server.ts`.

## 0.3.2 — 2026-10-03

Coordinated security patch for `@purityjs/core`, `@purityjs/ssr`,
`@purityjs/vite-plugin`, and `@purityjs/cli`.

### Security fixes

- SSR HTML wrappers require private registration. JSON payloads, structural
  copies, proxies, and prototype inheritance cannot grant raw HTML permission.
- Dynamic inline event handlers and `srcdoc` bindings fail compilation,
  including custom elements and nested AOT templates. URL attribute bindings
  and native URL properties reject executable schemes before assignment.
- Client builds reject server-only asset and worker imports, `new URL()` asset
  references, and CSS URL references. Production regressions cover inline and
  emitted assets, explicit query flags, library output, and dynamic URL globs.
- CSS URL inspection uses a forward scanner to avoid regex backtracking on
  long, malformed values.

### Upgrade notes

- Update the Purity packages together to 0.3.2, rebuild both client and server
  artifacts, and redeploy. SSR and Vite plugin now require core `^0.3.2`;
  newly scaffolded projects use the same version range.
- Use `@event` listeners instead of dynamic `on*` bindings. Review any dynamic
  `srcdoc` use and manual `__purity_ssr_html__` objects. `markSSRHtml()` is an
  explicit trusted-markup API, not a sanitizer; wrappers remain module-instance
  scoped.
- Custom-element property bindings preserve typed objects and accessors.
  Components must validate inputs before forwarding them to native URL or HTML
  sinks. Literal templates and explicit raw DOM APIs remain application trust
  boundaries. See [rendering security](docs/security.md) for the checked scope.

## 0.3.1 — 2026-10-03

- Balance nested fragment markers when hydrating template arrays so the built
  SSR starter retains its existing nodes and first interaction.
- Scaffold the matching package versions and verify published CLI projects.

## 0.3.0 — 2026-10-03

Coordinated release of `@purityjs/core`, `@purityjs/ssr`,
`@purityjs/vite-plugin`, and `@purityjs/cli`.

### Added

- A deployable `--app` starter with route render modes, SSR streaming, static
  generation, route response metadata, and forms connected to Server Actions.
- Progressive form enhancement with pending state, duplicate submission
  prevention, field errors, cancellation, query refresh, and action redirects.
- Automatic visible-row rendering for `each()` and an opt-in development
  reactive graph panel through `purity({ devtools: true })`.
- Reproducible production bundle budgets, browser checks, and memory retention
  checks for the inspector, client components, and SSR boundaries.

### Fixed and improved

- Template arrays hydrate against existing server-rendered nodes. This includes
  the fix required by source-linked consumers such as Press Floor.
- Node client disconnects, render deadlines, and independent Suspense deadlines
  cancel route loaders and async resources.
- Streaming respects backpressure, encodes output incrementally, and releases
  consumed boundary callbacks and shell snapshots.
- WebSocket state survives back/forward cache reconnection, and control-flow
  hydration callbacks register on demand.
- The workspace toolchain uses Vite+ 1.0 and Vitest 5.

### Upgrade notes

- Update all four packages together to 0.3.0. The SSR and Vite plugin packages
  now require `@purityjs/core` `^0.3.0`; generated projects use the same range.
- The API remains pre-1.0. Review the route, form, SSR, and debugging guides
  before adopting the new options.
- Production bundle figures describe the checked fixtures. Control-flow and
  hydration AOT bundles still retain JIT fallback dependencies; this release
  does not claim a universal size or speed advantage.

## 0.2.4 — 2026-09-27

Ship the AOT hydration fix merged after 0.2.3: production SSR projects now
retain server-rendered Custom Element hosts and Shadow DOM controls while
attaching client behavior. The first interaction on lazy islands is also
replayed against the live DOM target. Browser checks cover node retention and
the first click in Chromium, Firefox, and WebKit.

## 0.2.3 — 2026-09-26

Fixed typed component props during SSR hydration. The parent now binds
properties before Declarative Shadow DOM children hydrate, preserving numbers,
booleans, objects, and null without rebuilding their existing nodes. Object
and function props are no longer reflected into SSR host attributes, avoiding
accidental disclosure through string conversion.

## 0.2.2 — 2026-09-26

The CLI's SSR starter now runs `npm run preview` on Windows, loads the server
bundle with a file URL, serves built client assets, and hydrates its counter
without producing `NaN`. The public `html` return type no longer exposes the
internal hydration template, so a scaffolded TypeScript project type-checks.
Generated builds now run a TypeScript check before bundling.

## 0.2.1 — 2026-09-26

This coordinated patch release verifies npm Trusted Publishing for all four
packages. It contains no framework API or runtime changes. The CLI now
scaffolds projects with the 0.2.1 package versions.

## 0.2.0 — 2026-09-26

Purity 0.2.0 is a coordinated release of `@purityjs/core`,
`@purityjs/vite-plugin`, and `@purityjs/cli`. It is the first npm release of
`@purityjs/ssr`.

### Added

- Server rendering with streaming, static generation, hydration, and opt-in
  islands.
- Router primitives, file-system route manifests, layouts, data loaders,
  error boundaries, and server actions.
- Form-associated custom elements, focus delegation, and documented browser
  accessibility checks.
- Query, optimistic update, persistence, lifecycle, observer, environment,
  capability, and live-data signal primitives.
- A built-in reactive graph inspection hook and an SSR project option in the CLI.

### Upgrade notes

- Update the framework packages together to 0.2.0. The SSR and Vite plugin
  packages require `@purityjs/core` `^0.2.0`.
- Server action dispatch no longer accepts `GET` or `HEAD` requests. Use a
  mutation method such as `POST`; `handleAction()` returns `null` for other
  methods so the surrounding router can handle them.
- The default `interceptLinks()` behavior now handles only same-origin
  `http:` and `https:` links. Other URL schemes use their native browser
  behavior.
- Invalid `listSSR()` tag and attribute names are now rejected or omitted.
  `renderToString()` rejects a `doctype` option that is not a single doctype
  declaration. Correct any previously accepted unsafe markup inputs.
- The CLI now requires a safe project directory name. Names that escape the
  current directory or contain shell or HTML metacharacters are rejected.

The public API remains pre-1.0 and may change between minor releases.
