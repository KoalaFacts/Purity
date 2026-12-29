# @purityjs/vite-plugin

AOT template compilation for Purity. Transforms `html` tagged templates at build time. Optionally exposes a file-system route manifest.

## What It Does

- **Template AOT compile** — use the OXC module AST and `@purityjs/compiler` to replace tagged templates with client factories or SSR string builders. Link only the declared helpers. Strict AOT is the default.
- **Server-module strip (ADR 0018)** — replaces `*.server.{ts,js,tsx,jsx}` files with `export {};` in client builds (`opts.ssr !== true`); SSR builds pass through unchanged. Default-on, opt out with `purity({ stripServerModules: false })`. Handler bodies + transitive imports (DB driver, secrets, API tokens) stop shipping to the browser.
- **Smart serverAction strip (ADR 0043)** — for non-server-convention files: parses each user file with `oxc-parser`, finds `serverAction(url, handler)` calls (import-bound — direct, aliased, or namespace member), and replaces just the inline arrow/function-expression handler with a stub thrower. `.url` and `.invoke()` survive on the client; the handler body and its server-only imports are dropped via tree-shaking. Defense-in-depth on top of ADR 0018. Default-on, opt out with `purity({ stripServerActions: false })`. Cheap precheck: skip files that don't textually mention both `@purityjs/core` and `serverAction` so the parser cost is paid only on hits.
- **File-system routing (ADR 0019)** — opt-in `routes: { dir }` (or `routes: true` for `pages/`). Scans the directory and exposes a virtual `purity:routes` module exporting a sorted `RouteEntry[]`. Convention: `index.ts` → `/`, `[id].ts` → `:id`, `[...slug].ts` → `*` splat, `_*` reserved (skipped). HMR-aware via `handleHotUpdate`.
- **Layouts (ADR 0020)** — `_layout.{ts,tsx,js,jsx}` per directory inside the routes dir. Each `RouteEntry` gets a `layouts: LayoutEntry[]` field with the inherited chain (root → leaf). Composer is user-land (`reduceRight` over the array). No new plugin option — convention-discovered.
- **Error boundaries + 404 (ADR 0021)** — `_error.{ts,tsx,js,jsx}` per directory under the routes dir; `_404.{ts,tsx,js,jsx}` at the root only (Phase 1). Each `RouteEntry` gets an optional `errorBoundary?: LayoutEntry` (nearest in chain, single entry — no chained composition). The manifest gains a top-level `notFound?: LayoutEntry`. Both are emitted only when the corresponding files exist; consumers reading just `routes` keep working.
- **Data loaders (ADR 0022)** — any route or layout module exporting a named `loader` gets a `hasLoader: true` flag in the manifest. Detection reads the static export table from `oxc-parser` (any export named `loader`, including same-line, multi-declarator and `export { x as loader } from …` forms; type-only exports ignored); a file that does not parse falls back to a line-anchored regex scan. Plugin reads each route + layout file once per build (cached via `attachLoaderInfo`'s internal map). Component-data plumbing stays user-land for Phase 1.
- **Sibling routes.d.ts (ADR 0044)** — when `emitTo` is set, the plugin also writes a `.d.ts` next to the `.ts` (path swap: `.ts` → `.d.ts`, append for any other extension). The `.d.ts` declares the virtual `'purity:routes'` module with literal tuple types whose `importFn` is `() => Promise<typeof import('<abs>')>` per-entry, so apps that import from `'purity:routes'` get the same per-route typing surface as apps that import from the on-disk `.ts`. `LoaderDataOf<'/users/:id', typeof routes>` (ADR 0034) works against either import. Same content-equality skip as the `.ts` emit so dev-mode filesystem-watch loops stay quiet.
- Skips framework internals (only compiles user code)
- Emits a hand-rolled v3 source map (line-anchored — each output line maps back to the original line) so stack traces land in user source
- Reports compile failures as `[purity] file:line:col — ...` warnings via the Vite plugin context (or `console.warn` outside Vite); failed templates are left as-is so the rest of the file still builds

## File Layout

```
src/
  index.ts                — plugin export, template extraction, compilation, routes wiring
  static-bindings.ts      — fold literal client bindings and map remaining slots back to source
  execution.ts            — opt-in client binding partitions from the parsed module and template
  module-bindings.ts      — shared scope, import and primitive accessor analysis for lists and text
  keyed-class.ts          — match keyed row expressions and selected state before lowering
  incremental-filter.ts   — prove stable snapshots, compile numeric and string position keys, specialize shared substring plans
  equality-filter.ts      — generate ordered range lookup and bounded grouping for strict key equality
  numeric-kernel.ts       — lazy Wasm f64 arithmetic and equivalent JS fallback from one program
  routes.ts               — pure helpers: filename → pattern, sort, manifest codegen (ADR 0019)
  server-action-strip.ts  — oxc-parser-backed `serverAction()` body strip (ADR 0043)
```

## Key Functions

- `purity(options?)` — Vite plugin factory, checked with `satisfies Plugin` (type-only import from the `vite` peer); hooks keep their concrete types for direct calls in tests. Hooks take `this: unknown` and read the context only through `hookContext()` / `hookWarn()` (`PurityHookContext`), because tests and non-Vite hosts call them without one
- `createRoutesWiring(routes)` — per-instance file-system routing state and hooks (`configResolved` / `buildStart` / `resolveId` / `load` / `handleHotUpdate`); inert without the `routes` option
- `transformModule(ctx, code, id, ssr, settings)` — the `transform` hook body: server-module strip, asset checks, serverAction strip, then the template AOT pass
- `compileTemplates(source, id)` — collects `Edit[]` for each html``, hoist insert, and `html`import strip; defers all writes to`applyEdits`
- `collectHtmlTemplates(program)`, `renderTemplate` and `renderSpan` keep nested templates and source offsets aligned
- `planBindings` uses `execution: 'js' | 'wasm'` for client creation and adoption. SSR and the default shared watcher stay independent of this option.
- `keyedSelections` proves row identity and lexical bindings for client `each`, `virtualEach` and `list` calls. `keyedSelection: false` disables this default optimization. Check the template target before emitting writes and keep SSR out of the pass.
- `findHtmlImportEdits(code)` — emits edits to drop `html` from `@purityjs/core` imports
- `applyEdits(source, edits, lineStarts, id)` — applies sorted edits and emits the v3 sourcemap (`vlqEncode` for VLQ, `buildLineStarts` / `offsetToLineCol` for position math)

## Testing

```bash
npx vitest run
```

## Code Patterns

- Plugin runs in `enforce: 'pre'` phase
- Skips files containing `@purityjs/` or `packages/core/` paths
- Generated code uses `__purity_w__` as watch import alias
- `typescript/no-explicit-any` is an error under `src/` (CQ-09e): read oxc AST nodes structurally through `astObject()` / `astList()` / `someAstNode()` instead of `any`
