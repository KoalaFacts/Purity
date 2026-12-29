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

- The Vite plugin enables `windowedEach` for the marked table body. Rows have
  a fixed 60 px stride. Only a window of rows is mounted, so use the search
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

#### Adaptive search index

Parcelroom keeps the default incremental filter. Try [adaptive indexing](../../packages/vite-plugin/README.md#index-on-demand)
on the same 10,000 orders when search activity varies by session.
After building the workspace packages and installing the browser engines,
run these commands from the repository root.

```bash
npx cross-env DEMO_INDEXED_SEARCH=adaptive npm run check:orders -w examples/dashboard
npm run bench:orders -w examples/dashboard -- 9
```

SV2-008 and SV2-015, local production builds in Chromium 159 at 1280 × 800.
The benchmark rotates three builds, with a warm-up for each before nine
measured rounds. Each workload starts on a fresh page with 15 mounted
rows and the feed paused. Values are medians across pages. Mount measures
entry execution through synchronous layout. Each input includes dispatch,
the reactive flush and layout, excluding paint and waits between frames.

| Workload or cost                         |     Default |    Adaptive |     Indexed |
| ---------------------------------------- | ----------: | ----------: | ----------: |
| Type `darwin` and erase it, 12 inputs    |     37.3 ms |     37.7 ms |     36.1 ms |
| Mount on lookup pages                    |    111.6 ms |     96.2 ms |    100.6 ms |
| First lookup                             |      5.3 ms |      5.8 ms |      5.9 ms |
| First 12 lookups                         |     47.6 ms |     53.2 ms |     38.7 ms |
| All 108 lookups                          |    337.7 ms |    255.7 ms |    262.7 ms |
| Per-page p95 across 108 lookups          |      4.4 ms |      4.2 ms |      3.2 ms |
| Mount and 108 lookups, summed per page   |    452.0 ms |    347.7 ms |    356.0 ms |
| JS heap before input, after forced GC    | 3,384,824 B | 3,385,208 B | 3,389,552 B |
| Backing storage before input             |    36,397 B |    37,249 B |    83,351 B |
| Backing storage after typing and erasing |    36,557 B |    37,409 B |    83,511 B |
| Backing storage after 108 lookups        |    37,311 B |    84,487 B |    84,265 B |
| Initial scripts, gzip level 9 per file   |    12,692 B |    13,105 B |    12,998 B |

The lookup sequence below alternates two order numbers and a missing
term. Adaptive indexing cut the total lookup time by 24% here, with a
5.6 ms cost over the first 12 lookups and 413 extra compressed bytes.
Mount timings varied between runs. The adaptive build keeps the original
generator and allocates no bitmap at mount or during this typing sequence.
Once promoted, it reserves all 46,324 bytes and fills at most 512 rows per
qualifying input. Backing storage is a separate browser measurement after
forced GC and includes other allocations. The default entry is byte-for-byte
unchanged. These results cover this workload only.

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
