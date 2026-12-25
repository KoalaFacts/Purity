# @purityjs/platform

Optional platform integrations for Purity. Import the feature subpath you
need; this package does not provide a root entry.

## Install

```bash
npm install @purityjs/platform
```

## Entry points

| Import                       | Features                                                       |
| ---------------------------- | -------------------------------------------------------------- |
| `@purityjs/platform/signals` | Browser storage, environment, observers, and live-data signals |
| `@purityjs/platform/actions` | Server actions, enhanced forms, and optimistic updates         |
| `@purityjs/platform/query`   | Query and invalidation helpers                                 |
| `@purityjs/platform/islands` | Island registration and client mounting                        |

```ts
import { onlineSignal } from '@purityjs/platform/signals';

const online = onlineSignal();
console.log(online());
```

Browser-specific integrations require their corresponding browser APIs.

## Activate islands on demand

On the server, wrap a view with `island(Counter, { name: 'counter', hydrate: 'visible' })`.
Use the same name in the client manifest and supply a lazy import.

```ts
import { mountIslands } from '@purityjs/platform/islands';

mountIslands({
  counter: () => import('./counter.ts').then((module) => module.Counter),
});
```

Visible siblings share one intersection observer and one parent removal
watcher. Each wrapper hydrates independently when one of its rendered
elements intersects. Removing a dormant wrapper releases its targets.
Without `IntersectionObserver` or an observable element, hydration starts
on the next microtask. For streamed HTML, `observeIslands` accepts the same
named manifest and returns a function to stop watching for new wrappers.

See the [entry point and migration guide](https://github.com/KoalaFacts/Purity/blob/main/docs/core-entry-points.md) for the full package map.

## License

Apache-2.0. Earlier Purity releases through 0.4.0 were MIT; see the
[license and notices](https://github.com/KoalaFacts/Purity/blob/main/LICENSE).
