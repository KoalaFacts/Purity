# Targeted execution in Purity

**Implementation report against [main at a39cfab](https://github.com/KoalaFacts/Purity/tree/a39cfabb712804a1ebdbea00eca54e48e6cea752).** The implementation connects asynchronous route adoption, compile-time binding analysis and visible island activation. Client builds can opt into grouped JavaScript updates or WebAssembly arithmetic with JavaScript fallback. Both modes reuse the live row index for eligible class selections. The package boundaries, size budgets and [gap ledger](../solid-v2-gap-analysis.md) are unchanged.

A change should reach exactly the live consumers that depend on it. Give each piece of work a scope, a reason to run and a point at which it stops. Two opposite mistakes show why this matters. A selected ID wakes every row in a table. An async route at the root can leave a visible server-rendered button without a click handler.

## How the eight packages fit together

| Path   | Responsibility                                                                                                                              | Work to remove                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Build  | `compiler` describes each template and emits straight-line code. `vite-plugin` links the required helpers and selects the target.           | Parsing generated JavaScript to rediscover helper usage and emitting a second hydration factory to choose a strategy.          |
| Render | `router` identifies route instances. `ssr` owns request-local work and emits HTML, boundary markers and permitted data.                     | Collisions between distinct instances, repeated loads of explicitly transferable data and transport of server-only state.      |
| Adopt  | `core` binds an existing DOM range to one live owner. `platform` attaches islands, forms and external sources for their declared lifetimes. | Independent rules for root and nested adoption, replacement of matching DOM while code loads and subscriptions after disposal. |
| Update | `signals` propagates changes. `core` maps the changed data to mounted bindings, keeping list structure separate from row values.            | Broadcasting a one-row change to every row and recomputing unchanged structure.                                                |
| Ship   | `cli` exercises the generated application exactly as a user starts it.                                                                      | Relying on a rewritten demo shell to validate the default entry.                                                               |

Keep the identifiers local. A template slot belongs to a compiled template, a row key to a particular mounted list, and a route instance to a render session. A global registry connecting all three would make disposal and request isolation harder. Keep direct DOM output, current scheduling semantics, JIT support, strict AOT, Web Components and the existing entry points.

## Design references

[Solid's selector](https://docs.solidjs.com/reference/secondary-primitives/create-selector) motivates notifying only readers whose selection changed. [Vue's lazy hydration](https://vuejs.org/guide/components/async.html#lazy-hydration) separates the decision to attach handlers from the presence of server DOM. [Qwik's resumability](https://qwik.dev/docs/concepts/resumable/) illustrates a different tradeoff involving serialized event references. Purity keeps its existing template walkers and client loaders. The tests cover interaction after binding. They make no claim about replaying an earlier event or matching another framework's performance.

## Reproduce the observations

Use Node 24, installed workspace dependencies and Playwright Chromium. Run from the repository root.

```sh
npm run build:packages
node benchmark/tools/targeted-execution.ts
node benchmark/tools/targeted-execution.ts --measure-selection
node benchmark/tools/targeted-execution.ts --group-bindings --measure-selection
node benchmark/tools/targeted-bindings.ts
node benchmark/tools/keyed-selection.ts --measure
node benchmark/tools/static-bindings.ts --measure
node --expose-gc benchmark/tools/graph-memory.ts
node benchmark/tools/dynamic-rows.ts --measure
node benchmark/tools/dynamic-rows.ts --layout
node benchmark/tools/windowed-rows.ts --measure
node --conditions=development benchmark/tools/virtual-browser-check.ts chromium
```

The [diagnostic](../../benchmark/tools/targeted-execution.ts) exercises the built packages with a [strict AOT browser fixture](../../benchmark/tools/fixtures/targeted-execution.ts). It asserts route identity, click delivery, retained nodes, list work and cleanup. The original strict diagnostic failed four assertions on the baseline. The second invocation adds timing and heap sampling. The CLI and compiler checks below are separate.

## 1. Make the first click work and preserve the node

**SV2-010, SV2-011, SV2-016.** The [generated application](../../packages/cli/template/app/src/app.ts) and its [client entry](../../packages/cli/template/app/src/entry.client.ts) use a direct route root. The [composition smoke test](../../packages/cli/scripts/app-composition-smoke.ts) replaces the root with a shell containing a nested outlet. The [actions smoke test](../../packages/cli/scripts/app-actions-smoke.ts) now also exercises the original root.

| After string SSR and hydration in Chromium 159.0.8154.6 | Server / client loader calls | Client view calls | Clicks handled out of one | Original button retained |
| ------------------------------------------------------- | ---------------------------- | ----------------- | ------------------------- | ------------------------ |
| Baseline root returns `asyncRoute`                      | 1 / 1                        | 0                 | 0                         | Yes                      |
| Baseline template wraps `asyncRoute`                    | 1 / 1                        | 1                 | 1                         | No                       |
| Updated root or nested outlet                           | 1 / 1                        | 1                 | 1                         | Yes                      |

Review found a second failure in delayed views returning `when()` or `each()` directly. These control handles previously became the text `[object Object]`. The adopter now dispatches the handle inside the active branch and keeps nested row markers paired. The built Chromium check exercises all six view shapes with both string and streaming SSR, including rows that return a conditional or another list directly. The [route tests](../../packages/router/tests/route-hydration.test.ts) also hide and restore a conditional, move its row in both directions and verify the restored button stays with its siblings through disposal.

A second check used a generated `--app` project, production Vite builds and the default root. Instrumenting the page with a button and counters reproduced the missed click on static `/` and streamed `/time`, including pages without a loader. Adding a wrapper restored the click and replaced the node. These checks cover a click after the page module loaded. Early event replay is a separate question.

[Root hydration](../../packages/core/src/hydrate.ts) and [nested matches](../../packages/core/src/control/hydrate.ts) now share a single adoption path. The pending match retains the server branch. Its owner cancels pending work on disposal. When the module is ready, the walker binds in place from the current anchor. A failed loader or render can show the error view without replacing an adjacent input. A detected walker mismatch releases the partial owner and rerenders the local branch.

The [route tests](../../packages/router/tests/route-hydration.test.ts) cover layouts, row movement, navigation, unmount, missing markers, error views and delayed responses resolving out of order across roots. Delayed branches can reuse explicitly keyed resources from their own root. Positional resources refetch because callback order cannot establish identity. The generated project retained the original button, edit, focus and selection on both static `/` and streamed `/time` in local production checks with Chromium and WebKit.

## 2. Separate route identity from transferable data

**SV2-009, SV2-010, SV2-011.** Two outlets in one render requested `/items/:id` with `42` and `84`. Both string and streaming SSR loaded only `42` and rendered `42,42`. Distinct `keyPrefix` values produced two loads and `42,84` in both modes. [ADR 0025](../decisions/0025-async-route-composer.md) documents this escape hatch. The default CLI renders one outlet. This finding concerns multiple instances in the same render.

[ADR 0064](../decisions/0064-async-route-identity.md) describes the session-local identity, including sorted parameter pairs, manifest entry, boundary and caller prefix. [String and stream tests](../../packages/router/tests/route-identity.test.ts) now return `42,84,42` with one load per ID, verify request isolation, and cover retries and cancellation. For otherwise identical custom request overrides whose relative order can change, supply distinct stable prefixes.

The executable factory stays in the server session. The browser still runs its loader. Automatic transfer of loader results would require a separate review of which fields may cross the request boundary, how to identify each outlet, and when to invalidate its data. No such channel is enabled here.

## 3. Limit selection updates to live rows

**SV2-005, SV2-008, SV2-015, SV2-017.** The [benchmark row](../../benchmark/apps/purity/app.ts) reads a common selected ID. Before automatic indexing, [generated bindings](../../packages/compiler/src/codegen.ts) shared a watch for class, ID and label. Suppressing equal DOM writes left all three accessors running on every notified row. This section records the initial experiment. Section 8 covers the default compiler path.

| Mounted rows | Shared ID, switch 1 → 2 | Store property per ID | Row-owned flag per ID | Class mutations in each case |
| -----------: | ----------------------: | --------------------: | --------------------: | ---------------------------: |
|           10 |                      30 |                     6 |                     6 |                            2 |
|        1,000 |                   3,000 |                     6 |                     6 |                            2 |
|       10,000 |                  30,000 |                     6 |                     6 |                            2 |

Numbers count accessor evaluations in a separate Chromium fixture. First selection took three evaluations in each indexed variant. Repeating the same selection or selecting after a clear took zero in all variants. No selection invoked the list key function. Reordering retained the two row nodes and selection. Reinserted rows reflected the current ID. This is evidence about work performed, with no elapsed-time or framework ranking claim.

The [list-local prototype](../../benchmark/tools/fixtures/row-selection.ts) registers a reader during row creation and releases it with `onDispose`. A batch updates the previous and next flags. Readers can share one numeric key. The [lifecycle checks](../../benchmark/tools/fixtures/selection-scenarios.ts) cover independent lists, edits, focus, reordering, multiple readers, last-reader disposal and twenty pages of churn. The index returned to zero after clearing 10,000 rows and after unmount.

[Chromium measurements](../../benchmark/tools/measure-selection.ts) for 10,000 rows, reported as ranges of two local run medians

| Operation             | Shared selected ID | Row-owned flags |
| --------------------- | -----------------: | --------------: |
| Mount                 |       26.6–38.9 ms |    36.6–52.1 ms |
| Switch, per change    |     3,482–8,673 µs |          2–3 µs |
| Swap                  |         1.9–2.7 ms |      2.9–7.3 ms |
| Clear                 |         3.2–5.6 ms |     4.2–10.9 ms |
| Mounted V8 heap delta |           11.94 MB |  15.15–15.17 MB |

One warmup preceded seven timed cycles with alternating order. Selection times cover 101 changes through the DOM update and exclude paint. Heap deltas use three forced-GC samples and exclude native DOM memory. Both cleared heaps were within 2.5 kB of baseline. Selection improved at the cost of extra mount work and live memory. Keep the helper local to this experiment and leave ordinary lists and the official benchmark unchanged.

**Why avoid a permanent selection store?** A [store](../../packages/core/src/store.ts) creates a signal for each property read. Deleting the property leaves that signal in the target's map. In a separate Node 24.22.1 heap check, keeping an empty view alive after 50,000 distinct keys retained about 20 MiB over the starting heap. A write/delete control with no reads and the run after dropping the view were both within 1 KiB of baseline.

To repeat the heap check, run Node with `--conditions=production --expose-gc`. Warm up 3,000 keys. In a fresh store update, set each key, call `watch(() => view[key])`, immediately dispose the watch and delete the key. Sample `heapUsed` before, with the empty view held, and after release. Use four event-loop turns with forced GC at each point and the median of three runs.

## 4. Let the compiler report what it emits

**SV2-012, SV2-015.** Previously the [Vite transform](../../packages/vite-plugin/src/index.ts) parsed generated factories for helper imports and watch usage. A hydratable module with fewer than two shared slots also generated the fallback factory.

In a separate transform-only check, count calls to the built plugin's `oxc-parser` `parseSync` with input name `purity-factory.js` or `purity-ssr-factory.js`. Invoke `purity({ strictAot: true, hydratable })` and its `transform` once per input and target. Each run also parsed the source module once.

| Generated factory parses                                      |   CSR | Hydratable client |   SSR |
| ------------------------------------------------------------- | ----: | ----------------: | ----: |
| One `html` paragraph with one value slot                      | 1 → 0 |             3 → 0 | 1 → 0 |
| [Purity benchmark module](../../benchmark/apps/purity/app.ts) | 3 → 0 |             6 → 0 | 3 → 0 |

The compiler now counts slots before emitter selection and reports helper usage and watch requirements alongside the code. The plugin emits one chosen hydration factory per template. The [linkage tests](../../packages/vite-plugin/tests/factory-linkage.test.ts) exercise this contract. The source parser, server-only stripping and strict final bundle audit remain active.

The two fixtures retained identical CSR and SSR code and source maps. Hydration output now passes both ends of each connected range in shared and inline slots. These checks measure duplicated work and output, without a build-time speed claim.

## 5. Compile a dependency plan once

**SV2-012, SV2-015.** The [Vite transform](../../packages/vite-plugin/src/execution.ts) intersects the parsed template positions with the existing module AST. It records direct accessors and static paths such as `item().id` and `item().label()`, including reads in binary expressions and conditions with literal alternatives. The IDs stay local to the template. Adjacent bindings with equal read sets share a watcher. An opaque arrow getter gets its own watcher. Events and two-way bindings retain their existing setup.

The compiler consumes the same partition for creation and hydration. A sequence A, B, A stays in that order. If an initial read throws, the generated factory releases earlier groups. Dynamic subscriptions still come from actual signal reads on each run. See [compiler tests](../../packages/compiler/tests/binding-groups.test.ts) and [client adoption tests](../../packages/vite-plugin/tests/aot-runtime.test.ts).

The table reports one selection change in the same strict AOT Chromium fixture with 10,000 rows. Both variants perform two class writes. The grouped run reads no ID or label **bindings**. The class expression itself can still read a row ID.

| Selection source    | Default binding reads | Grouped JS binding reads |
| ------------------- | --------------------: | -----------------------: |
| Shared selected ID  |                30,000 |                   10,000 |
| Store indexed by ID |                     6 |                        2 |
| Row-owned flags     |                     6 |                        2 |

Grouping removes unrelated work within each row. Reducing the set of rows notified requires an indexed source. The official benchmark still uses the shared ID. In a separate paired local run with `--measure-selection`, median mounted V8 heap for 10,000 rows grew from 11.94 MB to 17.62 MB with the shared ID and from 15.26 MB to 19.30 MB with row-owned flags. These figures exclude native DOM. Keep the shared watcher as the default and measure the application's mount and update mix before enabling grouping.

## 6. Choose the execution backend at build time

**SV2-012, SV2-015.** `purity({ execution: 'js' })` keeps grouped expressions in JavaScript. `purity({ execution: 'wasm' })` also lowers eligible arithmetic into [import-free f64 functions](../../packages/vite-plugin/src/numeric-kernel.ts). The build emits a WebAssembly module and a JS fallback from the same ordered operations. A module shares each distinct program across templates. Reads stay in their original getter and execute once per occurrence. Lowering skips expressions such as `a() * 2 + b()` where eager argument evaluation could move a read before coercion. The first numeric call initializes the module. If construction fails, that program uses JS for the rest of its lifetime. Non-numeric operands always use JS. DOM, signals, callbacks and SSR stay in JS.

The [two-binding fixture](../../benchmark/tools/fixtures/targeted-bindings.ts) runs the same two independent changes in production Chromium 159.0.8154.6. Sizes cover the complete single client chunk compressed with gzip level 9. They do not measure package size or execution speed.

| Client build      | Reads per single-source update | Native instances before mount / after mount / after changes |    gzip |
| ----------------- | -----------------------------: | ----------------------------------------------------------: | ------: |
| Default           |                              2 |                                                   0 / 0 / 0 | 3,104 B |
| Grouped JS        |                              1 |                                                   0 / 0 / 0 | 3,121 B |
| Grouped with Wasm |                              1 |                                                   0 / 2 / 2 | 3,343 B |

All three builds render the same values and perform zero reads after unmount. The [kernel tests](../../packages/vite-plugin/tests/numeric-kernel.test.ts) cover disabled compilation, coercion, signed zero, infinities and NaN. Prefer JS when WebAssembly compilation is disallowed or when its additional cost outweighs any measured benefit.

## 7. Activate only the visible island

**SV2-010.** In the [64-sibling test](../../packages/platform/tests/island-mount.test.ts), the number of intersection observers and parent removal watchers each fell from 64 to 1. Targets still register individually. Nested parents remain independent. The [streaming regression](../../packages/platform/tests/island-streaming.test.ts) checks that the initial shell and each added subtree are scanned once each, down from twice.

The [production browser check](../../benchmark/tools/targeted-bindings.ts) serves real SSR markup and separate Vite chunks from memory. With the island below the viewport, Chromium requested the view chunk zero times and performed zero loader calls, binding reads and Wasm instantiations. Scrolling into view triggered one request and one mount, retained both original SSR elements and created two numeric instances. Updating the first value changed only its read counter. Scrolling away and back caused no additional work.

The same split build also ran under `script-src 'self'` in Chromium. It kept both server nodes and performed the same isolated update with zero Wasm instances. The fallback preserves rendering after a denied compilation attempt. Choose JS up front to avoid the attempt entirely.

## 8. Reuse the row index for selection

**SV2-008, SV2-015.** The default `purity()` transform now indexes eligible `each()` and `list()` selections independently of the execution backend. The [AOT matcher](../../packages/vite-plugin/src/keyed-class.ts) checks that a comparison such as `selectedId() === item().id` uses a Purity state and the same field as `row => row.id`. When the key function is omitted, the comparison must use the item itself. The compiler emits one subscription per eligible list and a writer for its proven targets. The [shared runtime](../../packages/core/src/control.ts) supplies a lookup into the current row map, including after reordering or hydration. New rows initialize from the current selection. The experiment in section 3 needed a separate signal per key.

The [production check](../../benchmark/tools/keyed-selection.ts) builds each fixture four ways. The baseline is `purity({ keyedSelection: false })`. The default, JS and Wasm builds all gave the same update counts. Results cover one switch between two present keys at **10, 1,000 and 10,000 rows**. N is the row count.

| Fixture                                                               | Baseline reads    | Indexed reads    | Baseline class writes | Indexed class writes |
| --------------------------------------------------------------------- | ----------------- | ---------------- | --------------------: | -------------------: |
| [Keyed table](../../benchmark/tools/fixtures/keyed-selection.ts)      | 2N IDs, N labels  | 0 IDs, 0 labels  |                     2 |                    2 |
| [Standalone list](../../benchmark/tools/fixtures/list-selection.ts)   | 2N IDs, N labels  | 0 IDs, 0 labels  |                     2 |                    2 |
| [Identity keys](../../benchmark/tools/fixtures/identity-selection.ts) | N selected values | 1 selected value |                     2 |                    2 |

The identity probe counts reads with a test-only proxy applied after AOT. The other two fixtures use counters on data properties. Unrelated row getters in section 5 contain statements that prevent this optimization. Their previous measurements remain useful for applications with opaque getters.

The table below records the 10,000-row table fixture on Chromium 159.0.8154.6 before the storage changes in section 9. Switch timings use the median of seven warm runs of ordinary data, each averaging 101 changes through the microtask flush. Paint is excluded. Timing varies with machine load. The mounted V8 heap delta is the median of three samples after garbage collection and excludes native DOM. The table contains no arithmetic kernels, so all builds execute selection in JavaScript.

| Table build       | Client gzip | Mounted V8 heap |       Switch |
| ----------------- | ----------: | --------------: | -----------: |
| Indexing disabled |     6,041 B |    11,880,084 B | 25,105.94 µs |
| Default           |     6,158 B |    10,699,732 B |      2.97 µs |
| Grouped JS        |     6,183 B |    10,698,880 B |      2.97 µs |
| Wasm option       |     6,183 B |    10,698,360 B |      3.96 µs |

Standalone list gzip grew from 4,366 to 4,438 B. The regression gate checks work counts and results. Repeating a selection writes nothing. Editing a table label reads one label and no ID. The gate covers both batch orders, same-key replacement, reordering, clearing, reinsertion and independent list lifetimes. [Adoption tests](../../packages/vite-plugin/tests/aot-runtime.test.ts) also cover NaN, original server elements and a single writer for class, ARIA and tab order.

Selection alone needs at most two map lookups per eligible list. Each matching row receives one write per compiled attribute or property. Additional reactive reads of the selection remain independent. Structural updates still reconcile the list. Keep keys stable and getters pure. The compiler requires direct, unambiguous state bindings, strict comparisons and literal choices. It leaves custom elements, indirect getters, eager setup calls and conflicting attribute or property writes on the ordinary reactive path. Client creation renders primitive key text once. Object coercion and hydrated text retain their normal tracking.

## 9. Eliminate static bindings before planning updates

**SV2-012, SV2-015.** The [client AOT pass](../../packages/vite-plugin/src/static-bindings.ts) evaluates a bounded subset of primitive expressions, including literal arrow getters. It writes known text and display attributes into the template AST, then plans JS groups and Wasm kernels against the compacted slots. The original slot numbers still locate source expressions, including calls in comments. Components with no remaining bindings need no watcher, slot swap or value array. Complex static templates build their prototype on first use. Each call gets an independent clone.

The pass requires an ordinary single HTML root. It leaves calls, property reads, events, form bindings and URL handling to their existing paths. It skips custom elements, parser-sensitive trees and conflicting attribute writes. Adjacent text stays dynamic when HTML parsing could merge nodes and invalidate binding positions. Server and hydration builds preserve their original marker and slot layout.

The [static card check](../../benchmark/tools/static-bindings.ts) mounts 10,000 copies of [one view](../../benchmark/tools/fixtures/static-bindings.ts) without list reconciliation. With `--measure` both production builds use the same installed runtime. The control wraps each slot in a comma expression that keeps it opaque during AOT. The minifier drops the unused zero. The check verifies that the control still imports both helpers and renders the same data.

First mount uses eight alternating pairs of fresh documents in Chromium 159.0.8154.6. Each sample includes the first factory invocation and DOM insertion. It excludes page load, module evaluation and paint. Warm mounts and heap measurements use seven runs after one warmup per build. All values are local medians. Heap deltas follow forced GC and exclude native DOM.

| Static card fixture         |     Control |    Folded | Reduction |
| --------------------------- | ----------: | --------: | --------: |
| Whole client chunk, gzip    |     2,789 B |   1,345 B |     51.8% |
| First mount of 10,000 cards |    53.95 ms |  20.35 ms |     62.3% |
| Warm mount of 10,000 cards  |     53.2 ms |   24.9 ms |     53.2% |
| Mounted V8 heap delta       | 4,716,364 B | 200,660 B |     95.7% |

The compiler now omits both `watchEffectInternal` and `swapSlot` for this view. The regression gate checks these omissions, escaped text, DOM count and cleanup. A separate mixed button retains its static span, updates its counter on click and stops updating after disposal under a same-origin script policy. No time or heap threshold runs in CI.

The [graph probe](../../benchmark/tools/graph-memory.ts) retains 50,000 row scopes with an item, a label signal and one effect. It measures heap per row after GC on Node 24.22.1, with one warmup and five samples for each shape. The first disposer and second dependency use exact-sized arrays. Removing stale sources and disposing the effect share the same edge cleanup.

| Reads per effect |  Before |   After | Reduction |
| ---------------- | ------: | ------: | --------: |
| Item             | 1,297 B | 1,169 B |      9.9% |
| Item and label   | 1,657 B | 1,249 B |     24.6% |

Repeating the section 8 keyed table with default options reduced the 10,000-row mounted V8 heap from 10,699,732 B to 8,691,100 B (18.8%). Its client chunk grew from 6,158 B to 6,193 B gzip. Selection still read zero IDs and labels and wrote two classes. The local switch median was 2.97 µs. These results describe these fixtures only.

## 10. Remove work from live rows and the first visible window

**SV2-008, SV2-012, SV2-015.** The client compiler recognizes inline getters and the initial literal choices for indexed selection. The [production table](../../benchmark/apps/purity/app.ts) row factory now has one function check instead of three. An object key can still read reactive state when converted to text. Primitive text updates reuse the text node directly. The generated code still accepts changes between text, arrays and nodes.

The key map now survives a reorder. A separate array tracks DOM order. A swap writes no map entries and a single deletion removes one key. New rows are staged before updating retained ones. If a row callback throws, the index and staged resources are restored. This cannot undo arbitrary side effects inside user callbacks. Structural edits still scan input keys and update retained rows. Only selection switches can skip that work.

The [dynamic table check](../../benchmark/tools/dynamic-rows.ts) uses the real app in Chromium 159.0.8154.6, with fresh documents, the same generated labels, a same-origin script policy and an empty external stylesheet. Run with `--save app-before.js` before changing packages, rebuild them and pass `--before app-before.js`. The following medians cover nine alternating pairs after one warmup pair at 10,000 rows. Script time ends after the reactive microtask. The separate `--layout` run forces layout after each action. Both exclude paint.

| Action                  | Script before | Script after | With layout before | With layout after |
| ----------------------- | ------------: | -----------: | -----------------: | ----------------: |
| Create 10,000 rows      |       73.4 ms |      68.5 ms |           632.1 ms |          610.8 ms |
| Update 1,000 labels     |        3.9 ms |       2.5 ms |           201.6 ms |          222.3 ms |
| Switch selection        |        4.7 µs |       3.8 µs |            5.49 µs |           5.49 µs |
| Swap rows               |        6.6 ms |       5.5 ms |            95.2 ms |           93.7 ms |
| Remove the selected row |        5.2 ms |       3.2 ms |            93.8 ms |           94.3 ms |
| Clear                   |       14.9 ms |      12.0 ms |            76.5 ms |           77.7 ms |

The whole table chunk fell from 6,970 to 6,856 B gzip. The script savings do not guarantee faster layout. In a second paired run, the 1,000-label update including layout went from 205.9 to 197.8 ms. Neither the direction nor magnitude of that layout change was stable. CI checks DOM identity, update correctness and cleanup at 1,000 and 10,000 rows without a timing threshold.

The graph now stores each dependency as a producer, version and observer position in a single flat array. A state with just one observer holds it directly. Repeating the section 9 probes gave the following results.

| Fixture                                  |      Before |       After |
| ---------------------------------------- | ----------: | ----------: |
| Item, retained bytes per row             |     1,169 B |     1,057 B |
| Item and label, retained bytes per row   |     1,249 B |     1,081 B |
| 10,000 mounted keyed rows, V8 heap delta | 8,691,100 B | 7,634,560 B |
| Keyed table client chunk, gzip           |     6,193 B |     6,118 B |

The [virtual list](../../benchmark/apps/purity/virtual.ts) shares one position index for duplicate detection and height lookup. Uniform heights use arithmetic until a measurement needs a tree. A previously empty 320 px viewport with 32 px rows used to show only spacers in the first update. It now shows 18 rows in that update. In a local production probe switching between the first two keys 501 times, row ID reads fell from 9,018 to zero. The probe chunk grew from 6,865 to 7,007 B gzip. Ordinary lists do not import the virtual renderer.

The [virtual browser check](../../benchmark/tools/virtual-browser-check.ts) exercised Chromium 159, Firefox 159 and WebKit 27.2. With 10,000 rows all three showed 18 initial rows and reached position 9,999. Switching by keyboard updated two ARIA attributes and preserved focus. Selection survived scrolling away and back, and retired nodes received no later writes. Multi-root reorders also passed the forced fragment fallback. Server rendering still emits the full list.

## 11. Clear a large table and release retired rows

**SV2-008, SV2-015.** A list directly owned by a mounted component can retire its initial row roots on its first structural change. The component keeps the anchor and its static siblings. A shorter-lived watch can stop while its DOM remains mounted, so it keeps the original component snapshot. Lists inside separate branch scopes are outside this retention result.

The [memory check](../../benchmark/tools/memory-leak-check.ts) holds the mount handle and data source across a forced collection after clearing 10,000 initially mounted rows. Against `6984dcf`, retained row elements fell from **10,000 to zero**. Refilling and unmounting succeeded. The positive control detected all ten deliberately retained mounts.

For more than 32 entries, the list checks every root in DOM order before calling `replaceChildren`. A foreign node in the middle, even one substituted for a row, forces individual removal. A root list populated after mount can also use a single native removal on unmount after the component detaches its anchor.

The [dynamic table check](../../benchmark/tools/dynamic-rows.ts) with `--before` and `--layout` compared the same production app with `6984dcf` in Chromium 159.0.8154.6. After one warmup pair, nine alternating pairs gave medians of 124.2 → 120.8 ms for clear after the 10,000-row sequence and 9.0 → 10.9 ms at 1,000. The sequence removes one selected row before clear. The app grew from 6,875 to 6,936 B gzip.

A separate create-then-clear probe with exactly 10,000 rows and 13 alternating pairs measured 107.7 → 107.2 ms with layout and 9.5 → 11.0 ms without layout. Checking ownership has a cost. These measurements give no reliable speedup for clearing a fully laid-out ordinary table.

In a separate nine-pair root teardown probe on 10,000 four-cell rows, mounting empty and then populating reduced the median direct unmount from 149.9 to 118.8 ms including layout. All 10,000 disposers ran exactly once. Starting full kept the per-node path and measured 148.9 → 128.1 ms with overlapping interquartile ranges. Treat that variation as noise.

### Limit the number of mounted rows when the application allows it

Run `node benchmark/tools/dynamic-rows.ts --clear` after building the packages. The [fixture](../../benchmark/tools/fixtures/clear-rows.ts) uses identical data, four-cell rows, 32 px row height and a 320 px scrollport on the same build. It verifies visibility at both ends, clears at the bottom, checks disposal and scroll extent, then refills at the top and unmounts. The medians below cover nine alternating pairs after one warmup pair. They include synchronous layout and exclude paint.

| Renderer      | Rows at bottom |     Create |    Clear |   Refill |  Unmount |
| ------------- | -------------: | ---------: | -------: | -------: | -------: |
| `each`        |         10,000 | 1,017.1 ms | 107.8 ms | 946.8 ms | 121.5 ms |
| `virtualEach` |             18 |     5.5 ms |   1.3 ms |   3.8 ms |   0.6 ms |

Windowing already existed and remains opt-in. It reduces the DOM available to browser search, printing and accessibility tools. Keep `each` when every row must remain in the document. The data index for a virtual list still depends on the number of source rows.

## 12. Compile marked lists for viewport mounting

**SV2-008, SV2-015.** The [Vite plugin](../../packages/vite-plugin/README.md#mount-rows-on-demand) can now lower a direct keyed `each` to the existing `virtualEach` helper. Both `windowedEach: true` and a static empty `data-purity-window` attribute are required. The compiler checks the container's sole child, imported binding, key and single row root. It shares scope analysis with indexed selection and replaces only the callee. Ordinary lists need no virtual runtime import. This pass runs only for strict client creation.

The original [browser check](../../benchmark/tools/windowed-rows.ts) compared two builds of the [same app](../../benchmark/tools/fixtures/windowed-rows.ts). It checks 10,000 rows of 32 px in a 320 px viewport, including the geometry of every visible row at both ends, offscreen edits, selection, clear from the bottom, immediate refill and unmount. Selection reread zero keys and labels. Updating a row after it left the window triggered zero label reads.

| Plugin setting       | Initial label reads | Rows after flush / at bottom | Mount with layout | Clear with layout | App gzip |
| -------------------- | ------------------: | ---------------------------: | ----------------: | ----------------: | -------: |
| Default              |              10,000 |              10,000 / 10,000 |          166.9 ms |           13.2 ms |  5,232 B |
| `windowedEach: true` |                  40 |                      18 / 18 |            5.6 ms |            0.5 ms |  7,667 B |

Chromium 159.0.8154.6 medians cover nine alternating pairs after one warmup pair. Timers start after data preparation and include the reactive flush and forced layout, excluding paint. The instrumented app adds 2,435 B gzip to load the virtual renderer. This fixture uses one label per `div`, so its timings are separate from the four-cell table above. The first window bounds DOM and subscription work. Building the source key index still takes linear time. CI checks the work and results without timing thresholds.

## 13. Bound first-mount work for fixed rows

**SV2-008, SV2-015.** With both windowing opt-ins, a static `data-purity-row-height="32"` promises a constant 32 px stride and globally unique, stable keys. [The compiler](../../packages/vite-plugin/src/index.ts) links a fixed-height renderer. It slices the dense source array before reading keys and calculates offsets arithmetically.

Before the scrollport is available, the renderer divides a 1,280 px estimate by the declared stride and rounds up. It requests between 8 and 40 rows, limited by the data length. The first viewport measurement can expand or shrink this range. Subsequent work scales with the visible rows and overscan. Preparing or filtering application data can still take linear time. Measured lists retain full duplicate handling and variable heights.

Run `node benchmark/tools/windowed-rows.ts --measure` after building the packages. The same 10,000-row fixture now rotates three modes for nine trials after warmup. Chromium 159.0.8154.6 medians include reactive flush and layout, excluding data preparation and paint. ID reads include binding reads and two animation frames. A jump goes directly to the bottom. Refill follows clear without an intervening frame.

| Mode     | Extra gzip | Initial ID reads | Jump | Refill |    Mount |   Clear |
| -------- | ---------: | ---------------: | ---: | -----: | -------: | ------: |
| Eager    |        0 B |           30,000 |    1 | 30,000 | 198.8 ms | 16.0 ms |
| Measured |    2,340 B |           10,080 |   36 | 10,036 |   7.4 ms |  0.8 ms |
| Fixed    |    1,587 B |              138 |   54 |     54 |   4.1 ms |  0.7 ms |

Both windows settled at 18 rows. Fixed rows read the current slice's keys again on scroll. Measured rows reuse keys from their initial scan. The [regression tests](../../packages/core/tests/virtual-position.test.ts) reject reads in the intervening 9,800 rows and verify creation indices, live positions and disposal. The browser check caps fixed window ID reads and compares the extra gzip against measured mode.

### Installed size

Against `e653f81`, the full virtual entry changed from 5,054 to 5,028 B gzip. The original measured fixture added 2,435 B gzip. Ordinary table output stayed at 6,936 B. The [browser build](../../packages/core/share-browser-maps.ts) also reuses 37 identical source maps after resolving relative source paths. Executable modules stay separate. The [pack check](../../benchmark/bundle-size/verify-published-source-maps.mjs) follows browser map references and verifies the original sources. Local `npm pack --dry-run --json` gave 335,401 → 307,243 B for core, or 452,836 → 424,678 B including signals and compiler. The build-time Vite plugin changed from 167,500 to 168,706 B.

## 14. Ship a single module format

SV2-014 and SV2-015. The seven libraries ship only ESM. The CLI already did.
Existing ESM conditions for development, production, browser and SSR still select
the same targets. Source files, declarations and source maps remain available.

Local `npm pack` compressed bytes with the same toolchain, before at `16a61d3`
and after removing CommonJS builds and export conditions.

| Package            | Dual build | ESM only |
| ------------------ | ---------: | -------: |
| core               |    307,243 |  210,916 |
| signals            |     47,206 |   37,787 |
| compiler           |     70,229 |   56,776 |
| router             |     82,779 |   67,353 |
| platform           |    172,200 |  130,494 |
| ssr                |    114,682 |   91,428 |
| vite-plugin        |    168,706 |  122,009 |
| cli                |     31,039 |   31,039 |
| All eight archives |    994,084 |  747,802 |

Core plus its two runtime dependencies fell from 424,678 to 305,479 bytes
(28.07% smaller). The original published 0.4.0 core archive was 947,461 bytes,
so the installation now downloads 67.76% less package data on that comparison.
These totals exclude registry metadata and external tools. The fixed-window
browser fixture still adds 1,587 bytes gzip because it already consumed ESM.

## 15. Share template logic and specialize primitive text

SV2-012 and SV2-015. Both JIT entries use the same helper binder. Parsing
ordinary and raw text now uses one child loop. Inline and shared hydration
walkers use the same marker and adoption logic. One group handler per factory
serves radio and checkbox bindings, and a single accessor needs only one
guard per watch.

For client-only AOT, a synchronous inline getter such as `() => count() * 2`
can write directly to a text node created by a simple element factory.
The compiler checks the expression's result without executing it. Unknown
calls, mixed branches, parser-created placeholders and hydrated slots keep
their existing handling. The runtime skips identical text writes in both paths.

Complete production JavaScript compared with `d9d11cb` using Node 24.22.1,
ES2022, gzip level 9 and Brotli quality 11. Each row uses the same application
source before and after. The two doubled counters differ only in whether the
getter is passed by name or written inline.

| Application                 | gzip before | gzip after | Brotli before | Brotli after |
| --------------------------- | ----------: | ---------: | ------------: | -----------: |
| Doubled counter, inline CSR |       2,835 |      2,336 |         2,590 |        2,095 |
| Doubled counter, named CSR  |       2,858 |      2,848 |         2,611 |        2,591 |
| Counter, CSR AOT            |       2,850 |      2,840 |         2,595 |        2,580 |
| Counter, hydratable AOT     |       3,240 |      3,253 |         2,974 |        2,989 |
| Form, hydratable AOT        |       6,732 |      6,743 |         6,069 |        6,086 |
| Counter, JIT                |       8,937 |      8,792 |         8,244 |        8,067 |
| Hydration, JIT              |      14,914 |     14,769 |        13,687 |       13,564 |
| Hydration, AOT              |       9,232 |      9,222 |         8,421 |        8,373 |

The inline counter dropped 499 bytes gzip (17.6%) by omitting the general
slot helper. Applications that still need that helper save less. Two
hydratable counter variants grew by 13 bytes gzip each and the hydratable
form grew by 11 bytes. All 17 standard profiles and both doubled counters
passed browser checks in Chromium, Firefox and WebKit. All existing budgets
passed. The [measurement guide](../../benchmark/bundle-size/README.md)
includes both commands and the scope of the measurements.

## 16. Prove primitive results across local declarations

**SV2-012, SV2-015.** Strict client AOT shares a [module scope analysis](../../packages/vite-plugin/src/module-bindings.ts)
with keyed selection. It can follow immutable getter bindings and recognize
private signals whose initial value and every observed write are primitive.
The transform keeps the original accessor and its reactive reads. A text-only
application can then omit general node and array replacement code.

Complete production JavaScript in bytes, measured against `9db3e79` with the
same fixture source hashes, Vite version and compression settings.

| Application                          | gzip before | gzip after | Brotli before | Brotli after |
| ------------------------------------ | ----------: | ---------: | ------------: | -----------: |
| Counter, CSR AOT (both entry points) |       2,840 |      2,330 |         2,580 |        2,088 |
| Doubled counter, named getter        |       2,848 |      2,340 |         2,591 |        2,098 |
| Doubled counter, inline getter       |       2,336 |      2,336 |         2,095 |        2,095 |

The new mutable getter control retained general replacement at 2,848 bytes
gzip and 2,591 bytes Brotli. All 17 standard profiles and three doubled
counters passed in Chromium, Firefox and WebKit. The other 15 standard
profiles had unchanged gzip sizes. A bundle that still uses general slots
elsewhere can save less. With npm 12.0.2, the Vite plugin archive grew from
121,834 to 125,736 bytes (+3.2%). The analysis adds no client dependency.
The two CSR counter budgets allow 2,432 bytes
gzip and 2,176 bytes Brotli each. See the [measurement guide](../../benchmark/bundle-size/README.md).

## 17. Reduce shared work across application templates

**SV2-008, SV2-012, SV2-015.** Strict client AOT recognizes nested templates
and simple local functions that return a template. The parent inserts the
result once. The child keeps its own effects, event handlers and owner.
An unknown result can still be a live getter. Prototype preparation and
instance binding share the same DOM path generator. Both locate all targets
before replacing any of them.

The mount dispatcher belongs to the component that registered a hook.
Components without a hook allocate no queue. Plain mounts can omit the
dispatcher even when other modules use signals. Effects and derived values
share cleanup. Explicit watchers retain the last successful sample and
allocate a fresh snapshot only for a tuple of sources.

Compared with `3b4860c` using Node 24.22.1 and Vite package 8.3.8001,
[18 independent production builds](../../benchmark/bundle-size/README.md#dashboard-and-benchmark-applications)
each emitted one smaller JS chunk under both compression methods. These
figures include application code. Each row measures a separate page.

| Entry         | gzip before | gzip after | Brotli before | Brotli after |
| ------------- | ----------: | ---------: | ------------: | -----------: |
| Dashboard     |      10,259 |     10,201 |         9,286 |        9,226 |
| Keyed rows    |       6,915 |      6,592 |         6,270 |        5,974 |
| Cart          |       6,792 |      6,680 |         6,192 |        6,081 |
| Master/detail |       7,315 |      7,269 |         6,634 |        6,583 |
| Report        |      11,976 |     11,852 |        10,634 |       10,448 |
| Virtual list  |       7,479 |      7,477 |         6,832 |        6,820 |

Of the 17 standard profiles, 14 shrank in gzip. The three form profiles
grew by 5, 8 and 7 bytes (runtime, AOT and CSR AOT). Retaining all core
exports cost 14 extra gzip bytes. The full runtime went from 52,102 to
52,060 gzip bytes. With npm 12.0.2 the build-time plugin archive measured
127,135 bytes, about 1.4 kB above the previous measurement. The core,
compiler and signals archives totaled 303,887 bytes. No size budgets changed.

The [row benchmark](../../benchmark/tools/dynamic-rows.ts) compared the two
production chunks in Chromium 159.0.8154.6. Each run used nine alternating
pairs after warmup. At 10,000 rows, medians without forced layout were
83.8 → 82.7 ms for creation, 3.1 → 3.4 ms for updates, 4.9 → 4.6 µs for
selection and 13.5 → 14.1 ms for clearing. With `--layout`, creation changed
from 608.8 to 691.9 ms in one run and from 696.7 to 645.0 ms in the next.
Swapping rows took longer in both layout runs (75.6 → 91.2 ms and
86.9 → 91.8 ms). Paint was excluded. The repeatable result here is the
reduction in shipped JavaScript. These timings do not establish a speedup.

## 18. Reduce structural work and measure layout separately

**SV2-008, SV2-015.** Compared with `6ba6e12`, the [keyed reconciler](../../packages/core/src/control.ts)
can find rows by their position relative to either end of the previous array.
The [10,000-key regression](../../packages/core/tests/each-reconcile.test.ts)
counts 2 map lookups instead of 10,000 when swapping indices 1 and 998, then
0 instead of 9,999 when deleting index 998. Key extraction and retained row
updates still visit the input. The renderer records original offsets only
after a duplicate and marks the longest increasing subsequence within the
changed interval. Retained empty rows still separate insertion runs.

The [selection check](../../benchmark/tools/keyed-selection.ts) now swaps the
first two rows of a styled `list()` while keeping all 10,000 mounted. With
indexing disabled, selection used to rewrite every class. It now writes two.
Reordering writes zero class or style attributes in all four compiler modes.
The [native row tests](../../packages/core/tests/list.test.ts) also cover
external edits, removed attributes and custom element callbacks.

### Cost of swapping two styled list items

Run `node benchmark/tools/dynamic-rows.ts --list --save before.js` with
the previous core build, then `node benchmark/tools/dynamic-rows.ts --list --before before.js`
with the new one. Keep the fixture and compiler identical. The production
fixture uses `height: 20px;` on every row. It checks node identity, selection,
200,000 px total height and teardown. Each run used nine alternating pairs
after warmup in Chromium 159.0.8154.6. The flush ends after the reactive
microtask. The layout interval covers a synchronous height read including
pending style work. Timers exclude paint. Each median is independent.

| Run |  Flush (ms) | Layout (ms) |  Total (ms) |
| --- | ----------: | ----------: | ----------: |
| 1   | 29.5 → 34.2 |  25.8 → 5.0 | 58.2 → 40.5 |
| 2   | 24.8 → 45.4 |  27.8 → 6.6 | 54.9 → 50.5 |

Reading the live declarations costs time. Both runs spent less time in
layout and finished sooner. The fixture grew from 4,559 to 4,600 B gzip.
The `each` runtime grew from 2,496 to 2,508 B gzip and from 2,285 to 2,295 B
Brotli. All size limits stayed in place.

### Full four-column table

The original fixture keeps the browser's default table layout. At 10,000
rows, swapping took 5.1 → 4.4 ms and deleting took 3.2 → 2.9 ms without a
forced layout. With `--layout` the two runs disagreed. Swapping took
53.2 → 76.4 ms and 95.1 → 81.9 ms. Deleting took 63.7 → 75.7 ms and
93.6 → 76.7 ms. Creation took 439.7 → 467.6 ms and 534.5 → 570.2 ms.
The app grew from 6,592 to 6,597 B gzip.

The separate `--columns` experiment changes only `table-layout` between
`auto` and `fixed`. It verifies equal table heights and column widths and
checks for wrapped or overflowing labels. Swaps took 47.8 → 41.7 ms in
one run and 45.1 → 47.6 ms in another. Neither experiment establishes a
consistent table layout improvement. Purity leaves column sizing and the
choice of windowing to the application.

## Limits

The scheduler and longest increasing subsequence strategy are unchanged. List reconciliation reuses the input offsets for the subsequence calculation and shares node replacement across slots, branches and lists. Further streaming optimizations depend on profiling. Event replay and a public selection API remain open design questions.

Use focused checks for each change and record before/after evidence against the same commit inputs. The [comparison plan](./surpass-solid.md) governs any framework performance claim. No whole gap is accepted by these experiments.
