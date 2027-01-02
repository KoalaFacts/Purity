# Purity

[![npm version](https://img.shields.io/npm/v/@purityjs/core.svg?label=%40purityjs%2Fcore)](https://www.npmjs.com/package/@purityjs/core)
[![bundle size](https://img.shields.io/bundlephobia/minzip/@purityjs/core?label=gzipped)](https://bundlephobia.com/package/@purityjs/core)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/KoalaFacts/Purity?style=social)](https://github.com/KoalaFacts/Purity)

A minimal web framework with TC39-Signals-inspired reactivity and templates that compile to direct DOM operations.

Our goal is to make Purity a strong Solid v2 competitor through direct DOM updates,
Web Components, and modular AOT compilation. The
[Solid v2 gap comparison](./docs/solid-v2-gap-analysis.md) records the exact target,
current differences, priorities, and acceptance scenarios. The [competitive roadmap](./docs/solid-competitor-roadmap.md)
turns those gaps into implementation and published-consumer milestones.

- **A tiny API** — that's the whole thing
- **No virtual DOM** — signals drive DOM updates directly
- **CSP-safe** — no `eval`, no `new Function` (with the Vite plugin)
- **Modular packages** — core uses Purity's signals and compiler packages
- **Web Components by design** — `component()` registers a Custom Element with Shadow DOM (see tradeoffs in the package README)
- **Race-safe async** — first-class `resource()` with built-in cancellation, retry, polling, debouncing, and SWR by default
- **Server-side rendering** — `renderToString` + `hydrate()` ship with Declarative Shadow DOM and resource-aware SSR via the `@purityjs/ssr` package

> The signals implementation is a custom push-pull graph inspired by the [TC39 Signals proposal](https://github.com/tc39/proposal-signals) (Stage 1). It is _not_ a polyfill or a binding to a native engine API — no engine ships TC39 Signals yet.

## Quick Start

```bash
npx @purityjs/cli my-app          # client-only
npx @purityjs/cli my-app --ssr    # SSR + hydration
cd my-app
npm install
npm run dev
```

## Packages

This branch builds ES modules only. Use `import` in application code and Vite
configs. A CommonJS application can load Purity with `await import('@purityjs/core')`
inside an async function. The [changelog](./CHANGELOG.md) covers migration.

| Package                                           | Description                                                   | Docs                                       |
| ------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------ |
| [`@purityjs/core`](./packages/core)               | The framework                                                 | [README](./packages/core/README.md)        |
| [`@purityjs/signals`](./packages/signals)         | Reactive primitives and ownership                             | Package source                             |
| [`@purityjs/compiler`](./packages/compiler)       | Template parsing and code generation                          | Package source                             |
| [`@purityjs/router`](./packages/router)           | Routing and navigation                                        | Package source                             |
| [`@purityjs/platform`](./packages/platform)       | Browser signals, actions, queries and islands                 | Package source                             |
| [`@purityjs/ssr`](./packages/ssr)                 | `renderToString` + `renderToStream` + DSD + resource awaiting | [README](./packages/ssr/README.md)         |
| [`@purityjs/vite-plugin`](./packages/vite-plugin) | AOT template compilation (client + SSR)                       | [README](./packages/vite-plugin/README.md) |
| [`@purityjs/cli`](./packages/cli)                 | Project scaffolding (`--ssr` flag available)                  | [README](./packages/cli/README.md)         |

## At a Glance

```ts
import { state, compute, css, component, mount } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

component('p-counter', () => {
  const count = state(0);
  const doubled = compute(() => count() * 2);

  css`
    button {
      padding: 0.5rem 1rem;
    }
  `;

  return html`
    <p>${() => count()} (x2: ${() => doubled()})</p>
    <button @click=${() => count((v) => v + 1)}>+1</button>
  `;
});

mount(() => html`<p-counter></p-counter>`, document.getElementById('app')!);
```

### Async data, race-safe by default

```ts
import { state, resource, lazyResource, debounced } from '@purityjs/core';

const id = state(1);

// Reactive resource with retry and polling baked in
const user = resource(
  () => id(),
  (id, { signal }) => fetch(`/u/${id}`, { signal }).then((r) => r.json()),
  { retry: 3, pollInterval: 30_000 },
);

user(); // current data (tracked) — preserved across refetches (SWR)
user.loading(); // boolean (tracked)
user.error(); // unknown (tracked)
user.refresh(); // re-fetch with the same deps
user.mutate(v); // optimistic update
user.dispose(); // tear down (or auto-cleans on component unmount)

// Imperative form for mutations / button-triggered fetches
const save = lazyResource((data: SaveArgs, { signal }) =>
  fetch('/save', { method: 'POST', body: JSON.stringify(data), signal }),
);
save.fetch({ name: 'x' });

// Debounce a signal before driving a resource
const search = state('');
const query = debounced(search, 300);
const results = resource(
  () => query() || null,
  (q, { signal }) => fetch(`/search?q=${q}`, { signal }).then((r) => r.json()),
);
```

Stale requests are aborted automatically when `id` changes or the component
unmounts. Out-of-order resolutions are dropped via a monotonic run counter.
Retries honor the abort signal — a dep change cancels mid-backoff.

### Server-side rendering

```ts
// entry.server.ts
import { renderToString } from '@purityjs/ssr';
import { App } from './app.ts';

export const render = (_url: string) => renderToString(App);

// entry.client.ts
import { hydrate } from '@purityjs/core';
import { App } from './app.ts';

hydrate(document.getElementById('app')!, App);
```

The same component code runs on Node and in the browser. Custom elements
ship as **Declarative Shadow DOM** (`<template shadowrootmode="open">`)
so the browser parses a real shadow tree before any JS loads. Resources
created during render are awaited; the resolved values are embedded as a
JSON payload that `hydrate()` reads to skip the first refetch.
Call `hydrate()` on the containing app root: it binds component properties
before hydrating nested shadow trees, so typed props retain their values.

Scaffold with `npx @purityjs/cli my-app --ssr` or see
[`examples/ssr`](./examples/ssr) for a working setup.

See each package README for full API documentation.

## Benchmarks

Framework comparisons require current versions and equivalent, framework-native
workloads. See the [measurement guide](./benchmark/tools/README.md#five-framework-measurements-sv2-001-and-sv2-015)
for workload checks, reproduction steps and the limits of the [public report](https://koalafacts.github.io/Purity/).
The separate [filter journey](./benchmark/tools/README.md#cold-navigation-and-responsive-filtering-sv2-001-and-sv2-015)
measures cold navigation and input latency on desktop and emulated touch profiles.

**Live demo** — a polling dashboard built end-to-end on Purity (state,
compute, resource with retry+pollInterval, lazyResource, debounced,
each, mount): [koalafacts.github.io/Purity/dashboard](https://koalafacts.github.io/Purity/dashboard/)
([source](./examples/dashboard))

Try [Parcelroom](./examples/dashboard/README.md#parcelroom) locally to search
10,000 orders, watch shipment updates and edit notes while scrolling.

## Status

**Pre-1.0.** Purity uses Apache-2.0 from 0.5.0; see the
[licensing scope](./docs/licensing.md). The API may break between minor versions until 1.0.
For the 0.3.4 → 0.4.0 upgrade, read the [changelog](./CHANGELOG.md#upgrade-notes)
and [entry-point migration guide](./docs/core-entry-points.md) before upgrading.
For 0.4.0 → 0.5.0, use the [0.5.0 import mapping](./docs/core-entry-points.md#upgrading-from-040).
There is no public versioning policy yet, and we don't know of any production
users. If you ship Purity to users, please open an issue so we can keep your
use case in mind for the breaking-change discussions.

## What this framework does NOT do

Knowing what's missing matters more than what's there. Current limitations:

- **DevTools has limited scope.** The opt-in development panel shows the
  reactive graph, without source locations, a component hierarchy or time
  travel; see the [debugging guide](./docs/debugging.md).
- **No production track record.** Pre-1.0; we know of zero production
  deployments. Treat as a serious side-project, not a battle-tested tool.
- **Accessibility needs application-level verification.** Browser fixtures
  cover form and Shadow DOM patterns, but NVDA and VoiceOver behavior has
  not been verified. See [the accessibility guide](./docs/accessibility.md).

## Docs

Long-form guides live in [`/docs`](./docs/README.md):

- [Public documentation site](https://koalafacts.github.io/Purity/docs/) — searchable guides and architecture decisions, built with Purity

- [TypeScript guide](./docs/typescript.md)
- [Islands — opt-in per-subtree hydration](./docs/islands.md)
- [Why Shadow DOM by default](./docs/shadow-dom-rationale.md)
- [Accessibility under Shadow DOM](./docs/accessibility.md)
- [Migration cheatsheet](./docs/migration.md) (React / SolidJS / Vue / Svelte → Purity)

## Development

```bash
npm test                # all workspace test scripts
npm run test:published-cli # fresh npm scaffold, build, preview, and browser smoke
npm run check           # format check + lint (oxfmt + oxlint)
npm run check:fix       # auto-fix
```

## License

[Apache-2.0](./LICENSE) starting with 0.5.0. Releases through 0.4.0 remain MIT.
The original MIT copyright and permission notice is retained in
[LICENSES/Purity-MIT.txt](./LICENSES/Purity-MIT.txt); third-party terms remain
separate. See [licensing scope and package notices](./docs/licensing.md).
