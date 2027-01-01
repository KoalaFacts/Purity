# Production bundle size evidence

From the repository root:

```bash
npm run check:bundle
npm run check:bundle -- --verify
```

The first command rebuilds the workspaces, measures each
published package entry against its [budget](./budgets.json), and builds six
fixture apps with and without AOT. Both CSR AOT counters, controls AOT and
hydration AOT have size budgets. The second command verifies all 17
production profiles in Chromium, Firefox and WebKit. Every
AOT page uses a Content Security Policy without `unsafe-eval`.
Install engines with `npx playwright install chromium firefox webkit` if needed.

CI runs measurement after building the shipped packages. The browser job also
runs the interaction checks. Both write a job summary and upload `report.json`
and `report.md` as workflow artifacts, including on budget or browser failures.

The `gzipProgress` table tracks goals of 8 KiB for core, 2 KiB for signals,
6 KiB for compiler, 3.5 KiB for virtual and 35 KiB for runtime-all.
Each KiB is 1,024 bytes. These goals use the same bytes as the enforced
gzip budgets. Both gzip and Brotli limits remain mandatory.

Each single package entry keeps other Purity packages external. The
[runtime-all entry](./core-all.ts) bundles selected exports across packages
including SSR and compiler. It excludes optional entries such as virtual.
Do not add these figures together. For browser delivery, use the
[matched standalone applications](../tools/README.md#cross-framework-comparison).
The [npm archive budget](./core-install-budget.json) separately counts
the compressed core, compiler and signals tarballs.

The `@purityjs/core/forms/lifecycle` entry has a separate CI budget check:
`node benchmark/bundle-size/verify-form-lifecycle-budget.mjs`. It bundles all
entry exports with their dependencies and caps gzip at 3,072 B and Brotli at
2,688 B. The entry is also included in the package inventory, where other
Purity packages are external.

## Focused AOT comparison

After building the packages, run `node benchmark/bundle-size/measure-aot-pruning.ts`
to print the SV2-015 measurements. The three `doubled-counter` fixtures mount
the same clickable button and display 0, 2, 4 as the count increases.
Both the inline getter `() => count() * 2` and the named `const read` allow a
direct text update. The `let read` control keeps general slot handling because
the binding can change.

`importsSwapSlot` records whether the transformed entry imports the general
slot helper before minification. Compare raw, gzip and Brotli totals for the
complete production chunks. Add `--verify` to load all three doubled counter
chunks under strict CSP in Chromium, Firefox and WebKit and click each
button three times. Use `--out <file>` to save the JSON report. For a
before-and-after comparison across revisions, match each fixture by source
hash and keep the toolchain and settings fixed.

## Dashboard and benchmark applications

After building the packages, run `node benchmark/bundle-size/measure-apps.ts`
from the repository root. Redirect stdout to save the JSON array. Each entry
uses the default Purity plugin in an independent Vite production build.
Compare raw, gzip and Brotli bytes for the single JavaScript chunk per app.
`sourceHash` covers the entry file only. `hash` covers the emitted JavaScript.

## What is measured

- **Package entries (budgeted):** the published runtime entries of core,
  signals, compiler, router, platform and SSR. Each is built as
  `export * from <entry>`, keeping every export, then minified from the built
  dist into one payload. Other Purity packages and Node built-ins are external.
  The separate `runtime-all` measurement includes the runtime packages together;
  its scope differs from the historical pre-split `core-all` fixture. The Vite
  plugin and CLI are build-time Node tools and are not budgeted.
- **Fixture apps (reported):** production ES2022, minified ESM JavaScript from
  built package exports. Controls and hydration AOT also reject retained
  virtual-list spacer code.
- Every emitted JavaScript chunk, including fixture application code.
- Raw UTF-8 bytes, gzip at level 9, and Brotli at quality 11. Each file is
  compressed separately before adding its size, matching separate responses.
- No HTML, source maps, HTTP headers, server bundle, or other framework.

The runner checks that AOT actually compiled the fixture and that the runtime
fixture kept its template. It rejects missing entries, source-only package
resolution, external imports, hidden dynamic chunks, and unexpected assets.
The root and AOT runtime entries must contain no Function constructors.
The ESM check verifies that a core watcher observes updates from
`@purityjs/platform/signals` and stops receiving them after disposal.
Each package measurement also records a hash of its complete bundled payload.

Report schema version 7 records the package entry sizes and the Git revision and dirty state, package
versions, Node and compression-library versions, normalized hashes for all
fixture sources, built entry hashes, settings, per-chunk sizes, budgets, and
optional browser verification with exact engine versions. A verified SSR
body has its own hash. Verification failures retain the size report and exit
nonzero; their diagnostics go to the job log.
Machine names and absolute filesystem paths are excluded.

Schema 4 adds the client-only JIT package entry and the matched client-only counter runtime/AOT profiles. The comparison utility still accepts complete historical schema-3 reports using the frozen `budgets-v3.json` contract. Schema-3 and schema-4 reports are not directly comparable as a complete inventory; retain the historical report unmodified and compare only genuinely identical schema/toolchain/input scopes.

## Feature profiles

| Profile     | Included functionality                                                              | Browser acceptance                                                                 |
| ----------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `counter`   | [Counter](./counter.ts), signal, template, click handler, mounting.                 | Count advances from 0 to 3.                                                        |
| `controls`  | [Shared view](./controls-view.ts), keyed each, match, nested templates, mounting.   | Reverse keeps row identity; labels update; a toggled-back branch renders fresh.    |
| `form`      | [Enhanced form](./form.ts), two-way input, enhanceForms, response/error handling.   | Empty submission focuses the error field; retry succeeds, keeps the input and URL. |
| `hydration` | [Hydration entry](./hydration.ts), the same controls view and server-rendered HTML. | Preserve SSR row identity, then perform the same controls interactions.            |
| `resource`  | [Resource entry](./resource.ts), eager/lazy asynchronous loading and mounting.      | Initial load resolves, refresh replaces data, and a button triggers the lazy load. |

Each profile's runtime/AOT pair uses the same entry and template source.
Hydration HTML is generated from that shared view by an actual SSR build
and `renderToString`, with shared built package imports. Before releasing the
client script, the browser verifier records the existing SSR nodes; this
verification instrumentation is outside the measured application payload.

The form endpoint is a local verification transport returning action-result
JSON, not a production Server Actions adapter or a deployment check. No
framework-runtime helper or other framework is added to the measured bundles.
These profiles do not certify every application, native submissions without
JavaScript, assistive technology, network-failure paths, or rendering speed.

### Expanded reference

Main `bf3b241` with these fixtures, core/SSR/plugin `0.2.4`, Vite `1.0.0`,
and Node `24.17.0` measured:

| Profile       | Runtime gzip | AOT gzip | Runtime Brotli | AOT Brotli |
| ------------- | -----------: | -------: | -------------: | ---------: |
| Counter       |        7,305 |    3,505 |          6,531 |      3,129 |
| Controls      |       14,899 |   16,755 |         13,333 |     14,796 |
| Enhanced form |       10,127 |    6,602 |          9,077 |      5,860 |
| Hydration     |       15,508 |   17,365 |         13,836 |     15,335 |

All 24 browser/profile combinations passed with Chromium `148.0.7778.96`,
Firefox `150.0.2`, and WebKit `26.4`. At that historical revision, the controls AOT payload is about 12.5%
larger than runtime; hydration AOT is about 12.0% larger. Counter and form
AOT are smaller. Applying the counter's earlier savings to all applications
would therefore be incorrect.

The report also counts direct global `Function` call/constructor sites in
emitted JavaScript using the installed parser. Controls/hydration AOT retain
two such JIT fallback sites; counter/form AOT retain none. CSP verification
shows these fallbacks were not executed by the recorded AOT interactions.
This inventory is not a security audit or a count of compiler bytes: aliases,
other dynamic-code mechanisms, and broader user paths are outside its scope.
The 0.4.0 entry split removes these direct Function sites from all five AOT
fixtures, including controls and hydration. The current runner enforces zero
sites and verifies each AOT fixture without `unsafe-eval`; use its generated
report for current sizes rather than the historical table above.

## Initial reference

The first local run used core/plugin `0.2.4`, Vite `1.0.0`, Node `24.17.0`, and
built framework artifacts from main after PR #174. It measured:

| Counter build       | Raw bytes | gzip bytes | Brotli bytes |
| ------------------- | --------: | ---------: | -----------: |
| Runtime compilation |    44,886 |     13,986 |       12,544 |
| AOT compilation     |    47,003 |     14,557 |       13,041 |

For this fixture AOT is slightly larger. These are complete application
payloads, not a universal framework size, runtime-speed comparison, or claim
about every application's AOT savings. Follow the current CI report for new
revisions rather than reusing this table as a permanent baseline.

## Hydration registration optimization

Moving each/match hydration callback registration from module initialization to
handle creation allows applications that do not use those controls to discard
their adoption logic and its runtime compiler dependencies. Each callback is
registered before its deferred handle reaches a template's hydration walker.
The JIT fallback and control hydration remain available when used.

The same fixture and toolchain above, compared with main at `fc6661c`, measured:

| Counter build       | Raw bytes | gzip bytes | Brotli bytes | gzip reduction |
| ------------------- | --------: | ---------: | -----------: | -------------: |
| Runtime compilation |    24,101 |      7,305 |        6,531 |          47.8% |
| AOT compilation     |     9,518 |      3,449 |        3,080 |          76.3% |

Both production counters passed Chromium interaction verification. This is
unused-code removal for this fixture, not a measured rendering-speed gain or
a promise that applications using each/match remove those dependencies.

## Budget changes

The 0.5.0 runtime refactor preserves the default form bridge and changes shared
code retained by several entries. For the resulting production build, the
core, list-runtime, jit-client and csr-runtime budgets were recalibrated from
their measured gzip and Brotli sizes with at least 5% headroom, rounded up to
256 bytes. These per-entry limits are separate from the installation target.

The accepted 0.5.0 target compares the combined compressed core installation
archives against published 0.4.0. The [core pack audit](./evidence/2026-11-02-core-pack-50/README.md)
counts core and its required compiler and signals packages, verifies the
actual archives and installed dependency closure, and checks the target:

```bash
node benchmark/bundle-size/verify-core-pack-budget.mjs
```

That audit requires the freshly packed archives, isolated installation and
browser smoke report described in its reproduction instructions. It does not
publish a release or establish complete behavior parity.

The separate complete-API browser comparison can enforce a stricter 50% gzip
threshold for that different metric:

```bash
node --experimental-strip-types benchmark/bundle-size/compare-public-api-040.ts --require-50
```

It exits nonzero when the current 28-export bundle exceeds half of the published
baseline. Install the pinned baseline as described in the
[release comparison evidence](./evidence/2026-10-31-release-040-comparison/README.md)
before running it. This opt-in size gate is separate from the entry budgets and
does not establish behavior parity; add `--verify` for its limited browser smoke
check and run relevant feature tests separately.

To verify that the local baseline files match the published 0.4.0 archive,
run `node benchmark/bundle-size/verify-published-baseline.mjs`. This downloads
the archive recorded in the baseline lockfile, verifies its integrity, and
compares its file list and contents to the installed core package. It requires
network access and `tar`; it does not verify dependencies or application behavior.

Budgets are per published package entry: gzip and Brotli must stay within the
limit, which allows roughly 5% growth over the measurement and is rounded up to
a 256-byte boundary. The controls/hydration AOT fixtures also have size budgets; other fixture
app sizes are reported only. Each fixture's direct
`Function` call-site count stays enforced, because AOT output must keep
working under a Content Security Policy without `unsafe-eval`. A failure exits
nonzero and records the measured value and limit; it never updates budgets
automatically. Review the current report and the code/toolchain change before
editing a budget.

The [2026-10-24 reactive-error recovery review](./evidence/2026-10-24-reactive-errors/README.md)
preserves the original failing reports and records why the proposed allowance
was withdrawn. Its final candidate passes all original limits after reducing
implementation overhead, with the full report and source fingerprints retained.

For an investigation that deliberately exceeds a budget, use:

```bash
npm run check:bundle -- --measure-only
```

This records violations and explicitly marks the budget as unenforced. It
does not suppress browser failures when combined with `--verify`. CI
uses the enforcing mode. Sizes may change with the toolchain or compression
library, so a budget failure requires investigation rather than automatically
proving a framework regression.
