# Islands

Opt-in per-subtree hydration. Mark a region of your page with
`island(view)` and Purity will render the rest of the document as static
HTML with zero client JavaScript. Only the islanded regions ship a
client chunk, and each one hydrates on its own configured trigger.

ADR [0038](./decisions/0038-islands.md) is the design rationale; this
page is the practical guide.

## When to reach for an island

Use islands when your page is **mostly static** and only a few regions
need to react to anything:

- marketing landing pages with a CTA button or signup form,
- blog posts with a like button, comment counter, or share widget,
- documentation pages with a sidebar TOC or search,
- product listings where only the filter / cart count are interactive.

Use the default (whole-page hydration) when your page is **mostly
interactive** — dashboards, editors, mail clients, anything where most
of the document responds to state.

The opt-in shape preserves the default: apps that don't call `island()`
see no change in build output, bundle size, or runtime behaviour.

## The API

```ts
import { island, mountIslands, observeIslands } from '@purityjs/platform/islands';
```

### `island(view, options?)`

Brands a view function as an island. On the server, the rendered output
is wrapped in `<purity-island data-pi-id="N" data-pi-name="…" data-pi-trigger="…"
style="display:contents">…</purity-island>` (`data-pi-name` is omitted when
`name` is not set). On the client, the brand is a no-op when called directly —
`mountIslands()` or `observeIslands()` is what makes the trigger fire.

```ts
import { island } from '@purityjs/platform/islands'; import { component, state } from '@purityjs/core'; import { html } from '@purityjs/core/jit';

const Counter = component('my-counter', () => {
  const n = state(0);
  return html`<button onclick=${() => n.update((v) => v + 1)}>${n}</button>`;
});

export const Interactive = island(Counter, { hydrate: 'visible', name: 'counter' });
```

| Option    | Type                                                                 | Default  | Effect                                                                                  |
| --------- | -------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------- |
| `hydrate` | `'load' \| 'idle' \| 'visible' \| 'interact' \| \`media:${string}\`` | `'load'` | When the island's chunk hydrates. See the trigger matrix below.                         |
| `name`    | `string`                                                             | _none_   | Emits `data-pi-name` during SSR for named `mountIslands()` / `observeIslands()` lookup. |

### `mountIslands(views, options?)`

Client-side runtime that finds every `<purity-island>` wrapper in the
document and schedules its hydration. `views` can be either a positional
array (matching 1-based `data-pi-id`, where the first SSR-rendered island
is `views[0]`) or a named manifest object (`Record<string, IslandEntry>`
matching each wrapper's `data-pi-name` so conditionally omitted islands
never shift subsequent lookups). Lazy thunks are deduplicated in a
module-level `WeakMap` across repeated instances and evicted on failure
so retries can re-import. When an island lives inside a streamed
`suspense()` boundary, its client root reads document-level
`#__purity_resources*` keyed caches alongside island-local scripts
without removing shared document scripts before sibling islands hydrate.

Each entry can be either:

- an **eager** branded view: `mountIslands([Counter])` — ships with the
  shell;
- a **lazy** dynamic-import thunk: `mountIslands([() =>
  import('./counter.ts').then((m) => m.Counter)])` — each island lands
  in its own Rollup-split chunk, requested only when the trigger fires.

The lazy form is what delivers the headline byte savings. Use it
unless an island is small enough that splitting it into its own chunk
costs more (HTTP overhead) than inlining it would save.

```ts
// entry.client.ts
import { mountIslands } from '@purityjs/platform/islands';

mountIslands([
  () => import('./islands/counter.ts').then((m) => m.Counter),
  () => import('./islands/like.ts').then((m) => m.Like),
]);
```

| Option    | Type                                  | Default                    | Effect                                                             |
| --------- | ------------------------------------- | -------------------------- | ------------------------------------------------------------------ |
| `root`    | `ParentNode`                          | `document.documentElement` | Scope the wrapper scan to a subtree. Useful for tests.             |
| `onMount` | `(id: number, root: Element) => void` | _none_                     | Called once per island after `hydrate()` returns. Instrumentation. |

### `observeIslands(views, options?)`

Stream-aware wrapper around `mountIslands()`. Scans `root` immediately,
then installs a `MutationObserver` so `<purity-island>` subtrees swapped in
by progressive SSR chunks (`renderToStream`) hydrate as soon as their
chunk arrives while slower boundaries remain pending. Requires a named
manifest (`Record<string, IslandEntry>`) and throws on positional arrays
so out-of-order chunks never misalign by SSR index. Returns a cleanup
function and also accepts `signal?: AbortSignal`.

```ts
import { observeIslands } from '@purityjs/platform/islands';

const stop = observeIslands(
  { like: () => import('./islands/like.ts') },
  { signal: navigationController.signal },
);
```

## The trigger matrix

| Trigger      | Hydrates when…                                                                       | Falls back to                       |
| ------------ | ------------------------------------------------------------------------------------ | ----------------------------------- |
| `'load'`     | the next microtask after `mountIslands()` runs.                                      | —                                   |
| `'idle'`     | the browser is idle (`requestIdleCallback`, timeout 2 s).                            | `setTimeout(…, 1)` on Safari pre-17 |
| `'visible'`  | the wrapper or a rendered child of a `display: contents` wrapper intersects.         | `'load'` without an API or target   |
| `'interact'` | first `pointerdown` / `focusin` / `keydown` / `click` / `submit` inside the wrapper. | —                                   |
| `media:(…)`  | the CSS media query matches (`matchMedia`).                                          | `'load'` when `matchMedia` missing  |

Use a lazy import in the client manifest to defer the view chunk. Visible
siblings share observers per parent and register their targets independently.
An offscreen island using `purity({ hydratable: true, execution: 'wasm' })`
can defer both its view request and numeric kernel initialization until the
first intersection. The [browser check](../benchmark/tools/targeted-bindings.ts)
counts view requests and verifies that the original SSR nodes survive.

Triggers are mutually exclusive in this release — one per island.
Composite triggers (e.g. "whichever of `visible` or `interact` fires
first") can be added later without breaking the API.

### First interaction during lazy loading

If a click or form submit reaches an `'interact'` island before its
client chunk hydrates, Purity holds the first activation and replays it
once after hydration. Repeated activations during the wait are ignored,
so a submit button does not submit twice. Native keyboard activation
flows through the same click/submit path; Enter or Space on a custom
control with an activation ARIA role replays its `keydown`. Form submits
inside open Declarative Shadow DOM roots are captured too. Focus and
text input are not intercepted while the chunk loads.

The replayed event is synthetic and cannot restore browser-granted user
activation. File and color pickers, modified clicks, new-tab links, and
download links keep their native action instead of waiting for replay.
For controls that need a trusted event or a transient user gesture, use
`'load'` or `'visible'` hydration so their handler is ready beforehand.

## Cross-island state

Each island has its own signal graph. Two islands on the same page do
not share `state()` unless you set it up explicitly. Three documented
patterns cover the realistic cases:

1. **URL state** via `currentSearch()` / `currentHash()` (router
   primitives). Works without any new primitive.
2. **Storage-backed signals** — wrap a `state()` in a `localStorage` /
   `sessionStorage` / `cookie` adapter. (A first-class `persist()`
   helper is on the backlog.)
3. **Server round-trip** via `serverAction()` for state that must be
   authoritative.

The most common footgun: closing over a module-scope `state()` in your
island. When the island is split into its own chunk, the closure is
duplicated, not shared. Two `<my-counter />` instances on the same page
would each have their own module-scope counter.

## What works in this release

- `island()` brand and SSR `<purity-island>` wrapper.
- `mountIslands()` client runtime, all five trigger kinds.
- Per-island chunk split via dynamic-import thunks.
- Custom-element-rooted islands (auto-upgrade via DSD, then in-place
  hydration after host props are bound).
- html-rooted islands (single-element root).

## How the shipped design differs from ADR 0038

ADR [0038](./decisions/0038-islands.md) proposed per-island inline `<script type="module">` bootstraps and chunk splitting by the Vite plugin. What shipped (phases P1 `e23e00b`, P2 `dbd92a4`, P3/P4 `c154ec2`, P5 `6490a74`) is one `mountIslands(views)` runtime that walks `<purity-island data-pi-id="N">` wrappers and dispatches each to its trigger waiter, with chunk splitting through user-written `() => import('./island.ts').then((m) => m.View)` thunks (one Rollup dynamic import each). Per-island bootstraps stay a possible optimisation for zero-JS shells; plugin auto-detection would only rewrite `mountIslands([X, Y])` into the lazy form.

## Known limitations

- **Multi-rooted islands** (a view that returns a fragment with multiple
  sibling elements) hydrate through the single hydrate-walker path. If
  you hit issues, wrap the island content in a single element.
- **Trusted event replay** is impossible after an asynchronous import.
  The first ordinary activation is replayed synthetically, but browser
  APIs requiring a trusted event or transient user activation still
  need an already hydrated island.
- **`island()` detection by the Vite plugin** is not automated yet. The
  user wires `mountIslands(…)` with explicit dynamic-import thunks. A
  future Vite plugin pass can transform `mountIslands([X, Y])` into the
  lazy form automatically.
- **Cross-page island state** is bounded by your storage / URL choices.
  An SPA navigation re-mounts islands on the destination page.
- **No per-island Suspense boundaries** (ADR 0006) and no `client:only`
  shortcut: gate client-only content inside the island with
  `when(typeof window !== 'undefined', …)`.

## Example

See [`examples/islands-blog/`](../examples/islands-blog) for a runnable
demo: a content-heavy blog page with a `'load'` counter and a
`'visible'` like button. Build it with `npm install && npm run build`
from the example directory; the production output ships the shell as
plain HTML and serves each island as its own chunk.
