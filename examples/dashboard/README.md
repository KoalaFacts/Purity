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
- Search scans the local dataset. A scan updates one shipment's status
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

Local evidence for SV2-008 and SV2-015 compares two production builds of
this example. Both use the same row-local `isSelected()` and explicit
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
