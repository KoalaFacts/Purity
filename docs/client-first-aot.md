# Client-first AOT: breaking migration

Purity's default Vite build is now strict client-only AOT. The compiler generates create/update factories directly; it does not generate template hydration walkers or call the runtime hydration selector for these templates. No runtime parser or code generator is permitted in a strict production build.

## Choose by application behavior

- Pure client application or widget: use `purity()`.
- SSR client, hydrated island or a component library whose views must adopt server DOM: use `purity({ hydratable: true })` in the client compilation. Server transforms still produce SSR output.
- Deliberate runtime-template fallback: opt into `strictAot: false`; this does not remove the requirement to opt into hydration separately.

This intentionally breaks the previous implicit hydration and permissive-AOT defaults. There is no automatic compatibility fallback. Calling `hydrate()` on an existing SSR root with a client-only compiled view throws an actionable error instead of replacing the server DOM and losing pre-hydration edits. The attempted reactive owner is disposed. An already-connected direct child returned by a component is adopted without rebuilding it, preserving its Custom Element shadow DOM and lifecycle callbacks. A root-level `when()`/`match()` control handle (including `asyncRoute()`) is kept as a deferred control-flow token rather than mistaken for new client-only DOM; its existing SSR nodes are preserved. This does not by itself guarantee reactive adoption of top-level control-flow branches, which needs a separate complete boundary test. An empty root still uses `mount()`. Rebuild precompiled component libraries with the correct mode; do not use client-only compiled views as hydration views.

The existing hydration runtime remains for applications that use it, not as a shim in every generated template. Shared control-flow, component and lifecycle modules may still contain hydration coordination. This change is not a claim that every hydration-related byte is absent from every client application. It changes generated program dependencies rather than renaming npm packages. URL validation, ownership, forms, custom elements and SSR features are not removed.

## Reproducible acceptance

The original 14 package entries and 12 full-hydration/JIT application profiles remain measured. Schema 5 adds five same-source client-only AOT profiles (counter, client-JIT-import counter, keyed controls, form and resource), each with explicit compilation identity and every emitted JS chunk. The SSR/hydration workload never opts out of hydration. Original v3/v4 schemas and budgets remain frozen. Three-browser verification runs every profile, including CSP for all AOT profiles.

Compare client-only and hydratable builds only for workloads that do not require hydration. Do not relabel that mode choice as a reduction in the all-feature core, and do not add independent application payloads together as one download. The frozen core-all 40,679 B baseline, <=34,577 B goal and original hard caps are unchanged. This work alone does not establish Solid v2 parity, speed, allocation or retained-heap improvements.

Decision and rejected approaches (from the original plan): the owner authorised major breaking changes and waived backward compatibility for this work on 2026-10-28. Adding another JIT alias saved only tens of bytes and was rejected as the primary approach; splitting npm package names without removing implementation dependencies could not demonstrate savings. The intended failure was observed on unchanged source under Node 24 first (run 40591881426, job 122497938596: default output contained hydration walkers).

Implementation receipt (from the original plan): compiler implementation `d7615346` passed pinned Node24 format/lint/types/workspace tests/builds and all original full-app/chunk non-growth checks in preflight 40594390437. The CLI generated SSR/app configuration required an additional explicit hydration migration, with its own observed failing test before the fix. Formal exact-head CI and independent review remain mandatory; no merge or Solid ranking follows from preflight.

## SSR resource cache ownership

Hydration resource JSON scripts must be **inside their SSR root** or **consecutive adjacent script siblings immediately after that root**. Document-wide script ID lookup is not supported, because separate SSR roots can use the same shell and boundary IDs and must never consume one another's cache. A root without cache scripts starts with an empty cache rather than borrowing stale global values left by a previous hydration; failures still restore the prior cache/script nodes before invoking recovery handlers. This preserves the normal append-whole and in-root streaming layouts without crossing a different root's boundary.

## Hydration commit boundary

Root hydration is implemented separately from client mounting/lifecycle. Resource scripts are read during preparation and remain connected while the root and its Custom Elements adopt DOM. They are removed only after adoption succeeds. A rejected build mode or failed adoption no longer removes and reinserts serialization nodes. Existing cache rollback and successful nested-root ordering remain required. This does not make all hydration work transactional: the existing structural-walk fallback still rebuilds a mismatched view, and shared control flow/Custom Element implementations may still contain hydration support.

## Installed lazy-route, island and CSP acceptance (`SV2-012`)

Beyond static fixture bundles, [packages/vite-plugin/tests/strict-aot-csp-smoke.ts](../packages/vite-plugin/tests/strict-aot-csp-smoke.ts) (`npm run test:browser:strict-aot-csp`) installs candidate `@purityjs/*` tarballs into an isolated application outside the monorepo and verifies:

- **Default `strictAot` builds across lazy splits:** builds file-system routes (`purity:routes`, `/`, `/about`, `/items/:id`), `'interact'` and `'load'` lazy islands, and SSR (`@purityjs/ssr` + `renderToStream`), deploys production assets with `npm ci --omit=dev` (without Vite or `@purityjs/vite-plugin`), and verifies actionable failures for retained lazy-chunk JIT imports (including Rolldown-minified static template-literal specifiers) and invalid template syntax while keeping server compilation intact.
- **Complete emitted client chunk audit:** parses every emitted `.js` chunk in `dist/client` via `oxc-parser` and verifies zero `Function()` calls, zero `eval()` calls, and zero retained references to `@purityjs/compiler`, `@purityjs/core/jit`, `@purityjs/core/jit-client`, or `@purityjs/ssr` (the Chromium run archived 7 split client chunks totaling `56,325` raw / `20,334` gzip / `18,208` Brotli B in [benchmark/solid-v2/sv2-012-strict-aot-csp-report.json](../benchmark/solid-v2/sv2-012-strict-aot-csp-report.json)).
- **Restrictive CSP enforcement:** exercises buffered SSR hydration and lazy SPA navigation under `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'` (verifying pre-hydration `<input>` node identity and edited value preservation, deferred lazy chunk fetching, `'interact'` replay, and a positive inline-script + string-timer CSP block probe), and progressive `/stream` hydration + streamed lazy island adoption under `script-src 'self' 'nonce-<per-request>'`.
- **Explicit non-claims:** `style-src` currently permits `'unsafe-inline'` for `<purity-island style="display:contents">` inline attributes until stylesheet/class rules replace inline styles, and Purity's `strictAot` verification does not audit or whitelist arbitrary third-party runtime dependencies added by application code.
