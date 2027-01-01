# Purity dashboard examples

## Parcelroom

[Parcelroom](./src/orders/desk.ts) is a dispatch desk with 10,000 sample orders.
Open `/Purity/dashboard/orders.html` on the [local server](#run-locally).
Choose **#49999**, type a dispatch note and leave it unsaved. Scroll to the
last order, open it, then search for **49999** and select it again. The
draft follows the order even when its row leaves the DOM.

Orders and simulated scans are local. The simulation runs once every 2.5
seconds while the tab is visible and there are matches. Pause it to inspect
a shipment. Saving updates the order in memory. Reloading resets everything.

- The Vite plugin enables `windowedEach` for the marked table body. CSS sets
  a 60 px row height. Only a window of rows is mounted, so use the search
  field to find offscreen orders. Ordinary lists keep their default behavior.
- Search uses [incremental filtering](../../packages/vite-plugin/README.md#search-and-filter-a-stable-snapshot)
  on a frozen snapshot. Try typing `darwin`, pressing Backspace and switching
  delivery services. The first query scans all orders. Refinements reuse
  earlier matches. Service groups are built only when a service filter needs
  the full list. A scan updates one shipment's status
  without recomputing the filter. The editor stays outside the window, so
  removing a row keeps the text selection and focus intact while typing.
- [The order model](./src/orders/orders.ts) creates a status signal on first
  access. As more orders are visited or scanned, more signals are retained.

## Live dashboard

End-to-end demo: polling stats, retry on transient failures, debounced
search, optimistic event submission, dark mode. ~250 lines of `src/main.ts`
plus a client-side mock backend.

Live at: <https://koalafacts.github.io/Purity/dashboard/>

### What it exercises

| Primitive        | Where                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| `state`          | `paused`, `simulateFailure`, `dark`, `searchTerm`, `levelFilter`, `latencyHistory`                           |
| `compute`        | `filteredEvents`, `status` pill                                                                              |
| `debounced`      | search input → events filter (200 ms quiet)                                                                  |
| `resource`       | polling stats with `pollInterval: 2_000` and `retry: 3`; falsy source on `paused()` to stop without teardown |
| `lazyResource`   | "Send test event" button (imperative trigger via `.fetch(args)`)                                             |
| `each`           | events list keyed by `evt.id`                                                                                |
| `match` / `when` | status pill (ok / error / paused) and empty-state text                                                       |
| `mount`          | renders the app into `#app` (no Shadow DOM — light-DOM render)                                               |
| `onDispose`      | cleans up the latency-history watcher                                                                        |

## Run locally

```bash
# From the repository root, build workspace dependencies first.
npm run build:packages

npm run dev -w examples/dashboard           # /Purity/dashboard/ on the printed port
npm run build -w examples/dashboard         # static dist/ for hosting
npm run check:orders -w examples/dashboard  # build and check the dispatch desk
```

### Dispatch desk checks

With the repository's browser engines installed, `check:orders` checks row
geometry, filtering, focus, draft recovery, saving and simulated scans in
Chromium, Firefox and WebKit. It prints the initial row count, compressed
script bytes and p50/p95 times for 100 order switches after five warm-ups.
Each frame starts a synthetic click and checks the highlighted row and
details. Timing includes the reactive flush and layout, excludes paint and
has no pass threshold.

#### Inferring the window from data and CSS

The desk imports [desk.css](src/orders/desk.css) directly. Strict client
AOT reads the scrollport constraints, media queries and table header size
at build time. At 1280 × 800 the 455 px viewport has 414 px left below
the header. Seven visible rows plus eight buffered rows give the measured
window immediately. The compiler takes the 60 px stride from `tbody td`
and proves that each frozen subset contains distinct order references.
There is no row-height attribute. Shipment progress and notes remain live.

The inferred window observes mounted rows. A uniform CSS override at the
top of the list can update the stride without allocating a height index.
For SV2-008 and SV2-015, the 10,000-row fixture exercises a taller row,
restoration and three offsetting changes that preserve the scroll extent.
Each uneven case activates a fresh index. The explicit fixed renderer
omits that code and requires a guaranteed stride.

In the 10,000-row Chromium fixture, five stationary scroll events and ten
32 px steps across the middle of the list previously read 90 and 650 row
rectangles respectively (`d1761cf`). Both counts fell to zero with observed
row sizes (`4bcc385`). Run `node benchmark/tools/windowed-rows.ts` after
building the packages to check all 26 mounted records at every step.

| Chromium 159, 10,000 rows                      | Inferred at `4bcc385` | Inferred now | Explicit fixed now |
| ---------------------------------------------- | --------------------: | -----------: | -----------------: |
| Spacer rectangle reads, five stationary events |                    10 |            5 |                  5 |
| Spacer rectangle reads, ten steps              |                    40 |           20 |                 20 |
| Row additions to observation sets, ten steps   |                   260 |            0 |                  0 |
| Row observe / unobserve calls, ten steps       |               10 / 10 |      10 / 10 |              0 / 0 |

The inferred window still observes each entering row and checks the
trailing spacer against the scroll offset. The counts exclude scrollport
reads and do not measure elapsed time. Production sizes sum the two
individually gzipped scripts at level 9. Sharing repeated ordinary AOT
attribute writes alone took the inferred build to 13,442 B. The window
changes took it to 13,424 B at `78e1a28`, then 13,402 B at `0e1152b`.
The first single-row update took it to 13,645 B at `8059cea` and the ring
buffer brought it to 13,525 B at `7dd4fc2`. Direct record reads and shared
watch code brought it to 13,357 B at `24d8bc9`. The explicit control
adds `data-purity-row-height="60"` to the table body.

When three filters replaced all 18 rows before one animation frame,
observation calls dropped from 54 to 18 and removals from 54 to 18
against `78e1a28`. Only the final rows needed new subscriptions. Moving
height between three of those rows kept the total at 310,400 px. The
window correctly shrank to 17 rows and returned to 18 after restoration.

For SV2-008 and SV2-015, ten one-row moves across the middle of the
10,000-row fixture read 10 keys, down from 260 at `0e1152b`. Each step kept
25 of 26 DOM nodes. The focused `virtual-position.test.ts` check also
counts retained row updates, down from 25 to zero per step. Across 55
forward and reverse steps, each array now receives one indexed write per
step, down from 26 at `8059cea`. One row adapter serves all 55 updates.
The ring index preserves logical order through measurement. Scoped rows
restore physical order once before a general diff or disposal.

Run `node benchmark/tools/window-allocations.ts` to count work in the
generated 10,000-row fixture. Its display rows read only frozen IDs.
The explicit fixed window exercises the same counters as a positive control.

| Chromium 159, inferred window | Row scopes at `24d8bc9` | Row scopes now | Scope releases at `24d8bc9` | Scope releases now |
| ----------------------------- | ----------------------: | -------------: | --------------------------: | -----------------: |
| Mount 18 rows                 |                      18 |              0 |                           0 |                  0 |
| Jump to the middle            |                      26 |              0 |                          18 |                  0 |
| Ten one-row moves             |                      10 |              0 |                          10 |                  0 |
| Unmount                       |                       0 |              0 |                          26 |                  0 |

At `e26461c`, each display row still used a wrapper and a single-node array.
The compiler now stores each DOM element directly. The fixture creates
18 rows at mount, 18 after a clear, 26 on a jump, 10 while sliding and
two each on filter and restore. Across those 76 committed rows, wrappers
and single-node arrays both fell from 76 to zero. The fixed control still
creates 76 of each. A slide retains 25 of 26 elements and each filter
change retains 24. These counts exclude temporary window-level storage.

| Production JavaScript against `e26461c` | gzip before | gzip now | Brotli before | Brotli now |
| --------------------------------------- | ----------: | -------: | ------------: | ---------: |
| Frozen ID fixture                       |     7,579 B |  5,887 B |       6,933 B |    5,365 B |
| Orders and shared runtime               |    13,350 B | 13,450 B |      12,025 B |   12,124 B |

Orders keeps row scopes for the reactive position in `aria-rowindex` and
the nested shipment stage signal. Its two scripts grew by 100 B gzip.
Only the display fixture can omit the general row reconciler.

Run `node benchmark/tools/window-scroll.ts --before e26461c` separately.
Each mode warms up for ten steps before each of six rotating rounds of 24
steps. In one Chromium 159 run the median native event to DOM update was
0.255 ms before, 0.250 ms inferred and 0.330 ms fixed. From the scroll
position write all three took about 17 ms before paint. Median task time
per step including the harness was 2.010 ms before and 2.180 ms inferred.
These timings do not establish an overall scrolling speedup.

The following Chromium 159 production comparison at `bef18d3` kept the same
desk and search code and swapped only the generated window renderer. At
1280 × 800, measuring from scratch created 40 rows and kept 15. Inference
created 15 and kept all 15. Over 11 alternating pairs after one warm-up,
the median layout count through two animation frames was two for both.
Median layout time went from 6.4 to 3.3 ms in that run. Timings vary with
machine load. The isolated 320 px list went from two layouts to one.

| Generated renderer                            | Desk and shared runtime, gzip level 9 |
| --------------------------------------------- | ------------------------------------: |
| Full key scan and row measurement             |                              13,519 B |
| Inferred stride and visible-row measurement   |                              13,528 B |
| Explicit fixed stride with no row measurement |                              12,750 B |

The responsive expression shrank from 195 to 172 minified bytes compared
with `c6194e0` (158 to 145 bytes gzipped separately). The complete desk
loads 702 more compressed JS bytes than that manual build because it now
corrects variable heights. All ten viewport sizes kept the initial 13–22
rows, column widths, 600,041 px scroll extent and both endpoint IDs.

#### Earlier fixed window with a compiled viewport

Compared with `106be84` on the same Vite+ build, the desk reads the root
style zero times at startup, down from once. The two scripts went from
12,796 to 12,826 bytes gzip and CSS from 2,546 to 2,441 bytes gzip
(level 9). All ten Chromium sizes retained all 13–22 initial rows and
the same column widths and scroll extent (SV2-008, SV2-015).

At 1280 × 800, after one warm-up and 11 alternating pairs in Chromium 159,
median CDP `RecalcStyleCount` went from two to one. Median `LayoutCount`
stayed at one. Three baseline and five candidate runs needed two layouts.
Sample from the entry request through two animation frames without a
forced layout. Page startup varies, so these counts are observations.

The compiled estimate rounds the viewport height to whole CSS pixels before
subtracting the header, matching `clientHeight`. At 390 × 656 that keeps
the renderer from creating and immediately discarding a fourteenth row.
If the entry runs before the linked stylesheet is ready, the desk waits
for page load so it can identify the scrollport. The browser check delays
the stylesheet by 500 ms and verifies scrolling to the final order.

Run `node benchmark/tools/windowed-rows.ts` from the repository root after
building the packages. The isolated 320 px scrollport checks one layout for
both inline and imported CSS, stable row identity, overrides, scroll
restoration and resizing.

#### Earlier manual height estimate

Compared with `f479f72`, the initial desk rendered 15 rows instead of 22
and retained all 15. In Chromium 159 the median layout count fell from three
to two through two animation frames. Measure the delta in CDP `LayoutCount`
from the entry request, without the forced height read in the search
benchmark. After one warm-up and 11 alternating pairs, five candidate
runs recorded one layout and six recorded two. The absolute count varies
with page startup. Initial JS grew from 12,618 to 12,796
bytes gzip. Across eight sizes from 360 × 640 to 1440 × 1200, the
measured windows retained all 13–22 initial rows. Scroll extent remained
600,041 px and the order stride stayed at 60 px (SV2-008, SV2-015).

#### Earlier fixed-height startup measurements

The dispatch desk has 10,000 orders with a 60 px row stride. Before the
scrollport was measured, the earlier renderer created 22 row views instead of 40.
Both builds settled at 15 rows in a 1280 × 800 Chromium viewport. This saves
18 row initializations without changing the search results or total count
(SV2-008, SV2-015).

Compare `72a92d4` and `489ed82` with the same Vite+ Core 8.4.5000 build.
Count `tr[data-order]` after forcing layout at the end of the entry script,
then again before typing, once the scrollport has been measured. Initial
scripts measured 12,629 and 12,630 bytes gzip respectively.

After one warm-up pair, 11 alternating pairs of fresh pages per workload
gave median times through first layout of 182.9 and 166.6 ms on pages used
for typing `darwin` and 168.4 and 153.9 ms on separate pages used for
`40001`. Both measurements precede any input. Typing and erasing `darwin`
took 50.4 and 50.8 ms for 12 inputs. Concurrent work reversed the layout
timing trend in a separate run. Use the row counts for regression tests.

#### Earlier DOM work during first mount

With the same toolchain, compare `0a33d20` with the compiled list changes
(SV2-008, SV2-015). In Chromium at 1280 × 800 the default desk still created
22 provisional rows and settled at 15, with a scroll height of 600,041 px.
The compiler now inserts known list fragments directly, shares DOM paths
and creates table spacers in their final form.

| Operation on the 10,000-order page   | Before |  After |
| ------------------------------------ | -----: | -----: |
| `appendChild` calls for order rows   |     44 |     22 |
| `firstChild` and `nextSibling` reads |    526 |    435 |
| Spacer replacements                  |      2 |      0 |
| Computed height and max-height reads |      6 |      1 |
| Initial scripts, gzip bytes          | 12,630 | 12,618 |

Count row appends and navigation during entry execution, then count spacer
replacements and computed dimensions through the first measured window.
Use separate, uninstrumented runs for timing. With one warm-up and 11
alternating pairs per workload, the median time through forced first layout
was 188.6 → 159.3 ms before typing and 174.5 → 164.1 ms before a numeric
lookup. The 12 inputs for typing and erasing `darwin` took 51.1 → 55.8 ms.
Without the forced read, the median remained two layouts through the second
animation frame. Layout duration varied across runs. These counts establish
less DOM work, with no consistent change in browser layout time.

#### Adaptive search index

Parcelroom keeps the default incremental filter. Try [adaptive indexing](../../packages/vite-plugin/README.md#index-on-demand)
on the same 10,000 orders when search activity varies by session.
After building the workspace packages and installing the browser engines,
run these commands from the repository root.

```bash
npx cross-env DEMO_INDEXED_SEARCH=adaptive npm run check:orders -w examples/dashboard
npm run bench:orders -w examples/dashboard -- 11
```

The command compares current default, adaptive and generation-time builds.

##### Search loops for counts and field projections

For SV2-008 and SV2-015 we compared the adaptive plugin at `7f87d04`
with a loop specialized for private filter results. The standard orders
page returns whole rows. Its compiled search code was unchanged.

For the browser measurement we kept the same page and 10,000 orders
and used a benchmark-only projection in both builds. The fixture
wrapped each order in a frozen record with `item`, `service` and a
string `search` field, then used `.filter(...).map(row => row.item)`.
It returned the original orders when both filters were empty. Using the
Chromium protocol below, 11 alternating pairs gave these medians.

| Projected order search                 | `7f87d04` | Specialized loop |
| -------------------------------------- | --------: | ---------------: |
| First letter of `darwin`               |   10.3 ms |           9.4 ms |
| Type and erase, 12 inputs              |   44.5 ms |          42.9 ms |
| Mount through layout                   |  131.4 ms |         141.2 ms |
| Initial scripts, gzip level 9 per file |  13,316 B |         13,371 B |

Mount took longer in this run. The input improvement does not establish
a speedup for the whole page. A nonempty first query can still visit
every row, even when all rows match and no filtered array is needed.

##### Compiled query plans

For SV2-008 and SV2-015, compare the adaptive build at `33763e0` with
the compiler that specializes shared filters. The order search uses
`includes` on a combined field. The compiler knows the 10,000-row
snapshot and the field names, but the first search still scans the rows.
We used the same Chromium protocol described below.

| Order search, 11 alternating pairs     | `33763e0` | Compiled plan |
| -------------------------------------- | --------: | ------------: |
| Initial scripts, gzip level 9 per file |  13,302 B |      13,259 B |
| First letter of `darwin`               |    7.2 ms |        8.0 ms |
| Type `darwin` and erase it, 12 inputs  |   36.0 ms |       35.3 ms |
| First numeric lookup                   |    7.3 ms |        7.2 ms |
| All 108 numeric lookups                |  298.0 ms |      313.0 ms |
| First mixed lookup                     |    7.7 ms |        7.7 ms |
| All 108 mixed lookups                  |  352.2 ms |      358.9 ms |

The adaptive scripts saved 43 B. First-input times showed no consistent
improvement. Both 108-input sequences took longer in this run. The
default orders entry stayed byte-for-byte identical.

The strict equality case can skip that scan. In a separate fixture,
each frozen record had an `id` of `` `sku-${50000 - i}` ``. The compiler
checked at most one candidate and allocated no index. Using the Node
protocol below, the median first query fell from 0.673 to 0.022 ms,
and 108 queries from 1.654 to 0.145 ms. The minified fixture including
its query helper fell from 605 to 250 B at gzip level 9. These timings
exclude data generation and DOM work.

##### Automatic layout selection

For SV2-008 and SV2-015 we also ran the same workloads alternating the
adaptive plugins at `f258bc1` and `33763e0`. Local production
builds in Chromium 159 at 1280 × 800, one warm-up pair then 11 measured
pairs. Each workload starts on a fresh page with 15 mounted rows and the
feed paused. Values are medians across pages. Input includes dispatch, the
reactive flush and layout, excluding paint and waits between frames.

| Workload or cost                       | Previous adaptive | Automatic layout |
| -------------------------------------- | ----------------: | ---------------: |
| Type `darwin` and erase it, 12 inputs  |           27.4 ms |          30.2 ms |
| First numeric lookup                   |            4.9 ms |           6.0 ms |
| All 108 numeric lookups                |          256.9 ms |         251.5 ms |
| Numeric bitmap                         |          46,324 B |         13,772 B |
| Numeric workload memory growth         |         175,934 B |        152,398 B |
| First mixed lookup                     |            4.5 ms |           4.4 ms |
| All 108 mixed lookups                  |          194.6 ms |         192.7 ms |
| Mixed bitmap                           |          46,324 B |         33,804 B |
| Mixed workload memory growth           |         155,086 B |        151,718 B |
| Initial scripts, gzip level 9 per file |          13,105 B |         13,302 B |

Numeric lookups use `40001 + (9041 * i) % 10000` for `i` from 0 to 107.
Mixed lookups use the sequence below. Both search a combined text field
with `includes`. Neither builds a bitmap at mount or during the typing
sequence. Both start indexing on the fourth independent lookup. Memory
growth sums changes in JS heap and backing storage after forced GC on
each page. It includes the rest of the application and compiled code.
The smaller buffer saved more than the overall reduction in memory.
Timings varied between runs. These measurements show no consistent speedup
for the first text input. The default entry remains byte-for-byte unchanged.

Strict key equality follows a separate path. A Node 24.22.1 check on
10,000 frozen records compared the same adaptive versions. The table
shows the median of 25 alternating runs after four warm-ups, excluding
data generation and DOM work. Each run made 108 queries for the record
at `(9041 * i + 9801) % 10000`. The string keys repeat in pairs.

| Field and predicate                       | First, previous | First, new | 108, previous | 108, new |
| ----------------------------------------- | --------------: | ---------: | ------------: | -------: |
| Generated `50000 - i`, equality           |        0.513 ms |   0.004 ms |      56.37 ms |  0.03 ms |
| Supplied descending numbers, equality     |        0.518 ms |   0.126 ms |      60.16 ms |  0.25 ms |
| Supplied sorted strings, equality         |        0.138 ms |   0.236 ms |      12.33 ms |  0.42 ms |
| Supplied `parcel-` plus number, substring |        0.776 ms |   0.260 ms |       5.91 ms |  5.00 ms |

Direct positions require at most one record check. Supplied keys require
an initial scan to prove ordering. That costs extra on the sorted strings
here. Subsequent binary searches found both ends of a duplicate run in at
most 28 key reads. Neither strategy allocates a key index.

#### Generated search index

Parcelroom uses the default incremental filter. To exercise automatic
indexing on exactly the same order model, run this from the repository root.

```bash
npx cross-env DEMO_INDEXED_SEARCH=1 npm run check:orders -w examples/dashboard
```

This enables [indexed filtering](../../packages/vite-plugin/README.md#index-generated-search-data)
for the demo build. The compiler writes the index in the mapper loop.
For 10,000 orders the buffer uses 46,324 bytes (313 blocks × 37 words ×
4 bytes). There is no copy of the search strings.

SV2-008 and SV2-015, local production builds in Chromium at 1280 × 800.
Both builds mounted 15 rows. The default entry matched the `31d6a84`
script byte for byte. The following values are medians from 11 alternating
pairs after one warm-up pair.

| Repeated order lookup                        |     Default |     Indexed |
| -------------------------------------------- | ----------: | ----------: |
| Mount through synchronous layout             |     57.6 ms |     65.8 ms |
| First full order number                      |      7.4 ms |      8.1 ms |
| First 12 lookups                             |     62.5 ms |     51.7 ms |
| 108 lookups                                  |    471.7 ms |    408.5 ms |
| Mount and 108 lookups, summed per page       |    531.5 ms |    474.2 ms |
| Initial JS heap after forced GC              | 3,826,616 B | 3,831,188 B |
| Initial backing storage, measured separately |    36,403 B |    83,357 B |
| Initial scripts, gzip level 9 per file       |    12,692 B |    12,998 B |

With scans paused, for `i` from 0 to 35, enter the order number
`49999 - 127 * i`, the missing term `miss-` plus `i`, then `#` plus
`44800 - 31 * i`. Each query replaces the previous text. Check all counts
and matching IDs. Measurements include dispatch, a microtask and synchronous
layout on separate frames, excluding paint and waits between inputs.

A separate 15-pair run used the 18 edits below followed by `#499`, `50000`,
`darwin` and `xxx`. The first `d` improved from 11.3 to 9.9 ms, but the
22 edits together took 151.8 ms by default and 155.5 ms with the index.
The default avoids the startup and storage costs. Consider indexing when
users repeatedly jump between unrelated queries on one long-lived page.

#### First search

SV2-008 and SV2-015, local Chromium at 1280 × 800. Both production builds
use the same order model and mount the same 15 rows. Only the plugin
changed. The new build skips the per-row string guard for the search
template and defers category grouping.

| Metric                                        | `e709a2d` |  Updated |
| --------------------------------------------- | --------: | -------: |
| First input `d`                               |   10.6 ms |   9.0 ms |
| First service change after clearing text      |    7.4 ms |   9.1 ms |
| All 18 inputs                                 |   92.8 ms |  92.4 ms |
| Initial JS, gzip level 9 per file             |  12,716 B | 12,692 B |
| First action on a fresh page, select Priority |   12.8 ms |  11.6 ms |
| First action on a fresh page, paste `darwin`  |   14.4 ms |  12.5 ms |
| Fresh page, search `#499` then choose Express |   20.0 ms |  17.1 ms |

One warm-up pair, then 13 alternating pairs of the 18-input sequence below
and 11 pairs per independent fresh-page scenario. Medians include event
dispatch, a microtask and synchronous layout, excluding paint. Result counts
were checked after every input. Compare within each row. The full sequence
was roughly flat. Choosing a service after clearing text now pays for grouping,
while choosing it with a narrower cached result only checks those matches.
The first search still costs O(n). These are local results, with no timing
threshold in CI.

#### Incremental search at `e709a2d`

SV2-008 and SV2-015 local Chromium results at 1280 × 800. All three
production builds initially mounted 15 rows. The middle column isolates
the data-model change by disabling `incrementalFilter` on the same frozen
snapshot as the last column.

| Metric                                       | Original desk at `47d1a63` | Frozen, off | Frozen, on |
| -------------------------------------------- | -------------------------: | ----------: | ---------: |
| First query through layout                   |                     9.5 ms |      9.9 ms |    11.1 ms |
| Ten refinements and deletions through layout |                    36.1 ms |     47.1 ms |    28.4 ms |
| Five service changes through layout          |                    46.5 ms |     48.0 ms |    38.0 ms |
| All 18 inputs through layout                 |                   108.7 ms |    113.2 ms |    89.4 ms |
| JS heap after the sequence and forced GC     |                    3.75 MB |     3.92 MB |    3.99 MB |
| Initial JS, gzip level 9 per file            |                   12,361 B |    12,365 B |   12,716 B |

One warm-up and seven rounds in alternating order, with scans paused.
Each page started cold. Type `darwin` one letter at a time, delete back to
empty, then select Priority, Express, Standard, Priority, Express and all
services. Each synthetic input ran on a new frame. Each measurement includes
dispatch, a microtask and a synchronous layout read, excluding paint.
The table reports medians of per-page sums. At `e709a2d` the first query
built the groups. A new unrelated query may still scan every order.

The [compiler regression](../../packages/vite-plugin/tests/incremental-filter.test.ts)
also counts predicate calls on a separate 10,000-row fixture, including
edits to returned arrays. Run it with
`npm run test -w @purityjs/vite-plugin -- tests/incremental-filter.test.ts`.

#### Indexed selection

The original SV2-008 and SV2-015 measurements below used the version
of the example at `47d1a63`, before incremental filtering. Both builds
used the same row-local `isSelected()` and explicit
window settings. The plugin at `697ddec` fell back to full rendering
when the comparison moved into a local function. The updated plugin
preserves windowing and indexed selection.

| At 1280 × 800                              |        697ddec |      Updated |
| ------------------------------------------ | -------------: | -----------: |
| Initially mounted order rows               |         10,000 |           15 |
| Entry execution through synchronous layout |     1,752.6 ms |      23.8 ms |
| Initial JS heap after forced GC            |       23.36 MB |      3.67 MB |
| Order switch p50 / p95                     | 22.1 / 41.6 ms | 1.2 / 2.0 ms |
| Initial JavaScript, gzip level 9 per file  |       10,408 B |     12,361 B |

These are local Chromium results, with one warm-up pair and seven measured
pairs in alternating order. Initial times and heap sizes are medians. Entry
timing ends after reading `document.body.offsetHeight` and excludes fetching,
dependency initialization, later work and paint. Heap figures exclude native
DOM memory. The paired run used ten timed selections per page after one
warm-up, with scans paused. The standalone check above uses a longer sample.

## Deployment

The [Pages workflow](../../.github/workflows/pages.yml) builds both entries
and copies the dashboard output to `gh-pages/dashboard/`.
