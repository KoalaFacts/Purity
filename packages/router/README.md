# @purityjs/router

Routing and navigation primitives, loader data, document head, and request
helpers for Purity applications.

## Install

```bash
npm install @purityjs/router
```

## Usage

```ts
import { matchRoute, navigate } from '@purityjs/router';

const match = matchRoute('/items/:id', '/items/42');
console.log(match?.params.id); // 42

// In the browser, navigate without a full page reload.
navigate('/items/42');
```

For browser navigation, the package also exports `interceptLinks` and helpers
for scroll, focus, announcements, and transitions. `asyncRoute`, `routeData`,
and `loaderData` support route data.

See the [entry point and migration guide](https://github.com/KoalaFacts/Purity/blob/main/docs/core-entry-points.md) for the full package map.

## Rendering multiple outlets

During SSR, `asyncRoute` loads different route parameters independently.
For example, two outlets for `/items/:id` can render `42` and `84` together.
Within the same boundary, matching manifest entries, parameters and prefixes
reuse the same work across render passes. Parameter order does not matter.

Use a distinct `keyPrefix` for each outlet that needs its own load. Custom
`request` factories get separate slots by occurrence within each matching
group. If those outlets can reorder, appear or disappear between passes,
give each a stable prefix such as `'main:'` or `'sidebar:'`.

Route identity does not inspect request credentials. Client loaders run
again during hydration. Purity does not automatically transfer page or
layout loader results to the browser. Keep private data out of rendered HTML.

## License

Apache-2.0. Earlier Purity releases through 0.4.0 were MIT; see the
[license and notices](https://github.com/KoalaFacts/Purity/blob/main/LICENSE).
