# Exploratory Purity 0.6.0 vs Solid 2.0.4 snapshot — 2026-12-03

**Status: exploratory against `benchmarkWorkspaceComparator` (stable Solid `2.0.4`), not an `SV2-001` frozen `rc.18` baseline.** It updates the exploratory benchmark record after the `0.6.0` release preparation (`668e62a`) and the upgrade of the benchmark comparator from `2.0.0-rc.20` to stable `2.0.4` (`#430`), following `fixture-parity-browser-check` and `binding-browser-check` passing on Chromium.

## Inputs

| Item                   | Value                                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| Purity source          | `668e62af998b` (`main`, `0.6.0`), `sourceDirty: false`                                                    |
| Lockfile               | `package-lock.json` sha256 `5698cd3def9538949900f1d836574d9a705ef078790cc6df0fe56d3463492f50`             |
| `solid-js`             | `2.0.4` `sha512-RaBVDtzYGgQEAcMa9QgyT8UdzOayFgXJ1w1/f8vz7aoeF5tQDZwrHLfM1PDTIuprb8RdMWFGZwwyKCXtXEUX0w==` |
| `@solidjs/web`         | `2.0.4` `sha512-E7bEnI/+z5Lj8fthibMbud8zXbdn5fc0/QJpC4kruxmVIwj/FyrkgiMVqfBmILjaYtKXD3QNEZCKyTV3agbH5A==` |
| `@solidjs/signals`     | `2.0.4` `sha512-U/Z0DOsoJO18Wsw/5piSrJhtj85nMOOD/ldn8ZP+CCA5RVcu4GDheNTOECOZwxCS+l7BVIzIakToJC91Q6lMXQ==` |
| `@solidjs/vite-plugin` | `3.0.1` `sha512-dyRU4LJXhzEEgtF32AtUdjqaUuMVYTVLQvhYlT6HcYBvf10yIVmKgW9cg42b5YDxkl6BgAJ9o0OjUnAy3qKb9A==` |
| `playwright`           | `1.65.1` (`chromium-1255`, Chromium `159.0.8154.6`, headless)                                             |
| Runtime                | Node `v24.22.1` (`V8 13.6.233.17-node.58`), npm `12.0.2`, `win32 x64`                                     |
| Machine                | AMD Ryzen AI 9 HX PRO 370 w/ Radeon 890M, 24 logical CPUs, 87.6 GiB RAM (94,108,303,360 B)                |

Pre-run Chromium parity gates passed cleanly (`fixture-parity-browser-check.ts chromium`, `binding-browser-check.ts chromium`).

## Invocation

```powershell
npm run build:packages
npm run build -w purity-benchmark
node --conditions=development --experimental-strip-types benchmark/tools/fixture-parity-browser-check.ts chromium
node --conditions=development --experimental-strip-types benchmark/tools/binding-browser-check.ts chromium
npm run preview -w purity-benchmark -- --port 4173 --strictPort
$env:FRAMEWORKS="purity,solid"; $env:WARMUP="3"; $env:ITERATIONS="5"; $env:MEM_ITERATIONS="3"; $env:PORT="4173"
node --conditions=development --experimental-strip-types benchmark/run-bench.ts
```

## File

| File                                                                              | What                                                   |
| --------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `2026-12-03T02-04-47-708Z-668e62af998b-ac14011c-9519-4b57-936d-8fe750b7d146.json` | Complete 13-page / 111-op timing + 5-op memory raw run |

Pre-format runner-output sha256: `f093fadfcb4f2aa2eb2da2b89b5a3c50ef9490ef9ed225a7148d2d3b4431c0a4`.

## Summary medians (trimmed, drop 1 fastest + 1 slowest of 5)

Across all 111 operations: Purity `0.6.0` was faster on 69 operations, Solid `2.0.4` was faster on 36, and 6 were exact ties at 0.1 ms rounding.

### Selected timing highlights (both wins and where Solid leads)

| Scenario / Operation           | Purity 0.6.0 | Solid 2.0.4 | Faster |
| ------------------------------ | -----------: | ----------: | ------ |
| Create 10,000 rows             |      701.8ms |     751.1ms | Purity |
| Append 10,000 rows             |      570.7ms |     692.4ms | Purity |
| Replace 10,000 rows            |      622.6ms |     971.4ms | Purity |
| Swap rows (1k)                 |        7.1ms |       8.5ms | Purity |
| Swap rows (10k)                |      109.8ms |      96.4ms | Solid  |
| Clear 10,000 rows              |      132.2ms |     112.5ms | Solid  |
| Filter 10k (type "e")          |       65.3ms |      46.1ms | Solid  |
| Clear filter (10k)             |      606.9ms |     404.5ms | Solid  |
| Sort 10k by ID ↓               |      474.4ms |     614.4ms | Purity |
| Sort 10k by label              |      507.2ms |     379.1ms | Solid  |
| Computed chain (10,000 levels) |        0.1ms |       2.7ms | Purity |
| Diamond (10,000) update all    |        9.4ms |      18.2ms | Purity |
| Increment all (10k)            |      325.6ms |     432.7ms | Purity |
| Create 10k components          |      210.5ms |     227.2ms | Purity |
| Destroy 10k components         |       36.9ms |      30.0ms | Solid  |
| Create 1,000 bound inputs      |       48.8ms |      37.1ms | Solid  |
| Update all (10k bound inputs)  |      322.8ms |     366.5ms | Purity |
| Select all (10k)               |       61.4ms |     190.5ms | Purity |
| Deselect all (10k)             |       42.1ms |     175.8ms | Purity |
| Toggle all (10k)               |       65.2ms |     241.1ms | Purity |
| Stock ticker (10,000 frames)   |        0.2ms |      15.6ms | Purity |

### Memory results (`usedJSHeapSize` deltas after forced GC)

| Operation             | Purity used | Solid used | Purity retained | Solid retained |
| --------------------- | ----------: | ---------: | --------------: | -------------: |
| Create 1k rows        |       1.3MB |      1.3MB |           0.0MB |          0.1MB |
| Create 10k rows       |      12.3MB |     11.9MB |           0.1MB |          0.0MB |
| Create 1k components  |       0.7MB |      0.7MB |           0.0MB |          0.0MB |
| Create 10k components |       6.3MB |      7.2MB |           0.1MB |          0.1MB |
| Populate 10k filtered |       0.7MB |      0.4MB |           0.7MB |          0.4MB |
