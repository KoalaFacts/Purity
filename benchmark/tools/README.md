# benchmark/tools — long-running profiler

CPU + memory + I/O profiling for the head-to-head bench scenarios. Use these
tools to find bottlenecks once the bench has identified a regression you want
to dig into.

## Production bundle sizes

Use `npm run check:bundle` from the repository root for matched runtime/AOT
counter builds, compressed-size budgets, and CI reports. Add `-- --verify`
to check both built counters in Chromium. See the
[bundle measurement guide](../bundle-size/README.md) for the scope and limits.

## Prereqs

For tools that use a preview on port 4173, start from the repository root
with Node 24 and the root lock installed.

```bash
npm run build:packages
npm run build -w benchmark
npm run preview -w benchmark -- --port 4173
```

Production builds consume the built package exports. Rebuild the affected
packages and the benchmark after source changes. Only the development server
uses local source aliases. Preview serves the existing output. An unminified
`PROFILE_MINIFY=0` build is useful for profiling. Rebuild without that option
before collecting production comparisons.

Set `CHROMIUM_PATH` to use a system Chrome/Chromium instead of Playwright's
bundled browser. `run-bench.ts`, `tools/profile.ts`, `tools/sanity.ts` and
`tools/memory-leak-check.ts` honour it, and so does every browser check and
a11y scanner that takes its engines from `tools/playwright-engines.ts`
(directly or through `tools/browser-engines.ts`): the `test:browser:*` scripts,
`test:browser:devtools`, the `a11y*` tools and the `bundle-size/` browser
verifiers. Prefer a headless-shell binary:
a full Chrome build in headless mode requests `/favicon.ico`, and checks that
assert an empty console then see its 404.

## Single-framework profile

```bash
node tools/profile.ts <framework> <scenario>
node tools/analyze.ts <profile-dir>
```

Run these commands from `benchmark` using Node 24.

Frameworks: `purity | solid | svelte | vue | react`
Scenarios: `create | append | replace | update | swap | clear-after-create`

Each run writes artifacts to `<temporary directory>/purity-profiles/<framework>-<scenario>-<timestamp>-<id>/`:

- `cpu.cpuprofile` — Chrome CPU profile. Drag into DevTools "Performance" tab
  to view a flame chart.
- `heap-before.heapsnapshot`, `heap-after.heapsnapshot` — heap snapshots taken
  before and after the captured operation. Drag into DevTools "Memory" tab.
- `metrics.json` — `Performance.getMetrics` deltas (DOM nodes, layout count,
  script duration), network bytes, and timeline metadata.

`analyze.mjs` prints CPU buckets (jsUser / domOps / GC / program), memory and
DOM deltas, and the top-N hot functions by self time.

## Cross-framework comparison

Use one Node 24 patch and a single root `npm ci` for both clients.
[SV2-001 and SV2-015](../../docs/solid-v2-gap-analysis.md) share the
[workspace target](../solid-v2/target.json). Each benchmark build verifies
the runtime, compiler and plugin against the installed packages and root
lock. Rebuild after changing the lock.

From the repository root, with the three Playwright engines installed, run

```bash
npm run build:packages
node benchmark/tools/solid-payload.ts
npm run test:browser:binding -w purity-benchmark
npm run test:browser:parity -w purity-benchmark
node --experimental-vm-modules --test benchmark/solid-v2/workloads.test.ts
node benchmark/tools/bench-solid.ts
```

Standalone comparisons use the same production [settings](../bundle-size/production.ts)
for both framework plugins and the same page shell per workload. The check
requires one self-contained client script per app, checks the included modules
and verifies the interaction traces before reporting raw, gzip and Brotli
bytes. It excludes CSS, HTML, server rendering and build tools.

The Chromium timing runner uses both pages from the same multi-page benchmark
build. Its `benchmark/dist/sv2-015-rows-binding-report.json` report counts each
requested script once across rows and binding. Code shared with other pages
can affect that measurement. Keep it separate from standalone production
payloads. Archived reports retain their original versions.

For a single scenario, start the preview and run the following command from
the benchmark directory. It profiles five frameworks in sequence and reads
the exact capture directory returned by each child. Set `PROFILE_OUT_DIR` to
choose the parent directory. If any capture fails, comparison stops before
printing the Markdown table.

```bash
node tools/compare.ts <scenario>
```

## Five-framework measurements (SV2-001 and SV2-015)

Build once from a clean checkout with the root lock and Node 24. Run these
commands at repository root after `npm ci` and `npx playwright install chromium`.

```bash
npm run build:packages
npm run build -w benchmark
node benchmark/run-bench.ts --check
PAGES=filter,ticker WARMUP=1 ITERATIONS=3 MEM_ITERATIONS=1 node benchmark/run-bench.ts --preview
```

`--check` uses the production preview for one correctness pass, including
teardown. Its numbers are ineligible for publication. `--preview` starts and
closes a local server for a sampled run. Without either option, start the
preview yourself and pass its `PORT` (default 4173). `FRAMEWORKS` and `PAGES`
accept comma-separated subsets for investigation. Invalid names, non-integer
settings, missing actions, page errors, stale results and missing samples fail
the run. The preview stamp covers the lock, production settings and fixture
sources. Rebuild after editing packages or fixtures.

The default [inventory](./scenarios.ts) includes 80 timed operations and five
heap scenarios across Purity, Solid, Svelte, Vue and React. The
[checks](./workload-contracts.ts) cover all sizes, including 10,000 items.

| Scenario              | What is checked                                                                                                                                                             |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rows and lifecycle    | Counts, ordered IDs and labels, including fresh IDs on replacement, swaps, updates and teardown                                                                             |
| Filtering and sorting | The same seeded labels, search preparation, query and order. Both ID sorts start from a shuffled list. Clearing a query restores the list. Clearing data removes every row. |
| Binding and selection | Creation starts empty. Updates and clears check every field. Clearing starts with populated values. Selection checks each checkbox and the summary.                         |
| Stock ticker          | Identical seeded batches of synchronous state writes, final status and all 50 stocks. Frameworks may batch DOM commits. No frame-rate claim.                                |

The remaining 31 operations run only on explicit request. `computed-chain`
and `diamond` use different graph models. `cart`, `conditional`, `tree` and
`master-detail` lack complete outcome checks. These are diagnostic workloads.
A successful diagnostic trace does not qualify for the public report.

### Cold navigation and responsive filtering (SV2-001 and SV2-015)

Measure the filter journey separately from the scripted operations. Start
each sample in an empty browser context, populate 10,000 rows, type `e` to
leave 9,048 matches and clear the query to restore the original 10,000.
Compare the same production pages on desktop and a constrained touch profile.
Verify actual layout widths, input delivery and the visible result before
using a sample. Keep browser timings local and separate from the public table.

After the production builds above, run from the repository root

```bash
node benchmark/tools/bench-experience.ts --check
node benchmark/tools/bench-experience.ts --explore
node benchmark/tools/bench-experience.ts --measure
```

Choose one mode. CI runs `--check` for ten journeys and reports no performance
numbers. On a clean checkout, `--explore` measures five rounds for medians.
`--measure` measures twenty rounds for medians and nearest-rank p95. Frameworks
rotate through the five positions and the two profiles alternate which goes
first in each round. All rounds count, including the first. Each sampled run
writes a unique `benchmark/dist/experience-runs/*.json` with raw events, order,
summaries, environment, profiles, source revision and production build stamp.
The existing public report cannot consume this schema.

| Profile           | CSS viewport | Input              | CPU slowdown | Network                                         |
| ----------------- | ------------ | ------------------ | ------------ | ----------------------------------------------- |
| Desktop           | 1280 × 800   | Mouse and keyboard | 1×           | Local preview                                   |
| Constrained touch | 390 × 844    | Tap and keyboard   | 4×           | 150 ms latency, 200,000 B/s down, 93,750 B/s up |

- **Cold navigation** uses a fresh Chromium context per journey, disables HTTP
  cache and blocks service workers. It checks document and script transfers and
  the restricted profile's network rule on each request. [First contentful
  paint](https://www.w3.org/TR/paint-timing/) measures navigation to initial
  content on the multi-page production build. The browser process and local
  server stay running. Control readiness is checked separately.
- **Input delay** is the elapsed time from the browser event timestamp to
  processing start. **Duration** is the browser's rounded [Event Timing](https://www.w3.org/TR/event-timing/)
  estimate through the next paint. Both use milliseconds. Buttons use the
  trusted `click` event after a mouse click or tap. Filtering uses the `e`
  keydown after focus. This excludes focus time and any delay before the
  named event, including touch-down to click. The input delay is already
  included in duration. Missing entries, including events below the 16 ms
  observation threshold, invalidate the run. No fallback or sample retries.
- **Visible change** checks the query and ninth row ID (9 → 10 → 9) in
  the first animation callback after each event. This is a DOM check before
  paint. Once the browser delivers timing, the runner checks the row is in
  view and verifies every ID and label. The callback does not measure screen
  presentation. Event Timing has 8 ms granularity for durations and may use
  a fallback when presentation feedback is unavailable.

These are automated lab inputs on one host. The constrained profile emulates
CPU, network, touch and viewport only. It cannot establish physical device
performance, software keyboard behavior, field INP or a framework ranking.

### How to read a run

Each operation and framework gets a fresh page. Order rotates by operation
within each phase. After checking the setup, the timer includes scripted
dispatch, one microtask flush and forced layout. The DOM is checked immediately
after the timer stops in the same task, before deferred work could make an
incomplete sample look correct. Setup, validation, paint, input delay, cold
startup and network costs are outside this interval. The report describes
one Chromium run on one host. Repeat on the same hardware before drawing
conclusions. It does not establish statistical significance or rank frameworks.

Use the median for typical cost and nearest-rank p95 over **all** samples for
the observed tail. The median drops one value from each end. Local defaults
are three warmups and seven measurements, so local p95 is the maximum.
Heap measurements use three forced-GC rounds by default. Both creation and
post-teardown used-heap deltas are relative to the empty baseline, in KiB.
Negative deltas are valid. These observations alone cannot measure allocations
or prove a leak. Profile separately.

### Publication and reproduction

`node benchmark/run-bench.ts --publishable` requires a clean checkout,
all five frameworks and every checked operation, at least five warmups,
20 measurements and three heap rounds. The manual Benchmark workflow runs
this on main. It copies the generated `benchmark/dist/benchmark-results.json`
to the benchmark workspace root for `node benchmark/generate-pages.ts`.
The generator checks the revision, lock, inventory and statistics against raw
samples. It joins cells by scenario, operation and framework. A bad report
stops generation. Without a report the page links only historical Markdown.
An ordinary main deployment does not carry a previous revision's results
forward. Download a verified run from the report or the workflow artifact.

Raw JSON under `benchmark/dist/benchmark-runs/` includes execution order,
environment, source revision and dirty flag, lock and target hashes, locked
package versions, errors and partial samples. A change to HEAD, the lock, the
target or the dirty flag during a run invalidates the evidence. Copy it before rebuilding since
the build replaces `dist`. Reproduce at the named commit using its root lock
and recorded settings. Use the dedicated comparison above for cross-engine
DOM parity and standalone or shared JavaScript size. Neither suite measures
full application startup, hydration, paint or real-user interaction latency.

## Accessibility fixtures

Run the benchmark development server, then scan the form fixtures in all
three Playwright browser engines:

```bash
npm run dev
npm run a11y -- http://localhost:5173/Purity/a11y/form.html all
npm run a11y -- http://localhost:5173/Purity/a11y/ssr-form.html all
npm run a11y -- http://localhost:5173/Purity/a11y/complex.html all
npm run a11y:form -- http://localhost:5173/Purity/
npm run a11y:matrix -- http://localhost:5173/Purity/
```

Install missing browser engines with `npx playwright install firefox webkit`.
The scanner reports axe-core findings, including incomplete rules. The
matrix prints per-scenario metrics as JSON and fails when an assertion fails.
It uses a 320 CSS pixel viewport for reflow, 200% root font size as a text
resize proxy, and browser-emulated forced colors. These do not verify actual
browser zoom, operating-system high contrast, NVDA, or VoiceOver. See the
[accessibility audit](../../docs/accessibility.md) for results and the
screen-reader acceptance criteria that remain unverified.

## Functional sanity check

`npm run test:browser:binding -w purity-benchmark` builds the production
benchmark and checks both Purity and Solid in Chromium, Firefox and WebKit.
It verifies that Clear All clears user-entered values after creation, a bulk
update, a previous clear and recreation with the same numeric IDs. All 100
inputs must have explicit associated labels; clicking a label must focus its
input.

These JS benchmarks use browser defaults and inline styles. The runner rejects
external stylesheet links before sampling to keep layout inputs consistent.
After building, `npm run test:browser:parity -w purity-benchmark` compares the
row and binding fixtures' semantic DOM under `#main` after create, append, update, selection,
removal, swap, clear, recreation and reload actions. Elements, attributes,
input values and text must match. Framework comments, split text nodes,
formatting whitespace and CSS serialization are normalized; semantic wrappers
and accessibility attributes are not excluded. Selection links retain their visible row
text as the accessible name; removal links use `Remove row`. Gzipped raw JSON snapshots are
saved under `benchmark/dist/fixture-parity` and uploaded by CI.

The row fixtures generate the same LCG data inside the original actions. The
seed starts at 1 and IDs start at 1 on page load; neither resets on create or
clear. A fixed first-label sequence and reload check guard this contract. The
field fixture keeps object identity keys and both pages retain all original
selectors, including `#result-container` (now present in Solid too).

Both checks default to all three engines. For an explicitly scoped local run,
use `node benchmark/tools/binding-browser-check.ts chromium` and
`node benchmark/tools/fixture-parity-browser-check.ts chromium` after building.
Browser checks select engines through `browser-engines.ts` (enforced by
`browser-engines.test.ts`), so the same trailing engine name works for
`virtual-browser-check.ts`, `packages/ssr/tests/browser-security.ts`,
`packages/ssr/tests/browser-retention.ts`, `examples/islands-blog/browser-check.ts`
(which also honours `PURITY_BROWSER`), `packages/vite-plugin/tests/devtools-browser.ts`
and, through npm, for `npm run test:browser:app-actions -- chromium` and
`npm run test:published-cli -- chromium`. The a11y scanners take a page URL
instead and keep their own engine handling.
CI rejects a single-engine selection; a local Chromium result never implies
Firefox or WebKit passed.

This is fixture correctness evidence, not a runtime optimization or a new
performance ranking. Both row fixtures update independent label signals; label-only updates retain
the array and row objects. Structural actions still publish arrays. A regression
loads the real Purity fixture and wraps the real `each` only to inspect those
identities while checking its rendered output. Versions, timing
boundaries, operation sizes and size budgets stay unchanged. Old measurements
remain attached to their source SHA. Continuing comparison work is tracked in
[#276](https://github.com/KoalaFacts/Purity/issues/276).

```bash
npm run sanity
# or: node --conditions=development tools/sanity.ts
```

Loads each Purity bench app, exercises the typical interactions (create /
append / replace / update / select / remove / two-way bind / conditional
toggle / cart increment) and asserts the **rendered output is correct** —
not just that the node counts are right. Catches regressions that a
benchmark can't see: a template where every row renders `undefined` still
counts the right number of `<tr>`s. Run after any change that touches
the reactivity, codegen, or `each()` paths.

## Memory retention check

`npm run test:browser:memory` builds a Purity-only production fixture and runs
it in Chromium. CI repeats keyed-list updates and virtual-list scrolling across
mount/unmount cycles, forces garbage collection between batches, and reports
heap size, DOM nodes, and weakly referenced detached hosts, rows, and state
accessors. It fails if retained objects exceed a small allowance or if heap
growth after warmup exceeds 1.5 MB over 75 cycles. The heap limit is a
regression guard, not proof that every
possible resource is leak-free; other browser engines do not expose the same
heap controls. A positive control deliberately retains 10 mounts to verify
that the probe detects them. The result appears in the CI job summary.

## Caveats

- CDP profiling and heap snapshots perturb runtime. Use these diagnostics to
  investigate bottlenecks separately from the benchmark samples.
- Function names in production builds are minified. To get readable names,
  rebuild with `--mode development` (or pass `build.minify: false` in
  `vite.config.ts`).
- The synthetic frame `(program)` covers everything V8 attributes outside a JS
  function — typically layout, paint, parsing, and some DOM internals.
- Native DOM ops (`cloneNode`, `appendChild`, `replaceWith`, etc.) appear as
  separate self-time entries because V8 surfaces them.
