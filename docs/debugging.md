# Debugging Purity apps

> **Status:** the Vite plugin offers an opt-in development panel (see
> [ADR-0002](./decisions/0002-devtools.md)). The inspection hook below
> is available in development builds and omitted from production builds.

## Visual panel

Enable the panel in `vite.config.ts`:

```ts
export default defineConfig({
  plugins: [purity({ devtools: true })],
});
```

Start `vite dev` and click the floating **Purity** button. Search the current
state, computed and effect nodes by kind, status, owner path, source location
or value, then select a row to see its version, `Owner` component path, optional
`Source` creation frame, and source/observer connections. Node numbers belong to
the current snapshot, not permanent identities. Values, owners, and sources are
rendered strictly as text; objects are not expanded or evaluated. Use the header's
**Sources: Off / On** button (when exposed by the dev hook) to call
`captureSources(true/false)` for nodes created from that point onward.

The panel refreshes once a second while open. Refreshing pauses while a node
row has keyboard focus to preserve its focus and details; use **Refresh**
for an explicit new snapshot. **Close** or Escape returns focus to the
trigger, clears the rows and stops polling. HMR disposal and host removal
also clean up the panel. Snapshots are converted to text immediately so the
panel does not retain inspected object values.

The panel requires the version 1 inspection hook to be installed when the
page finishes loading. It supports Vite's `base` path, adds no application
runtime dependency, and is excluded from production builds and `vite preview`.
It shows the reactive graph (plus `owner` and opt-in `source` attribution)
without time travel. Use the console hook below for programmatic inspection.

## Predictable HMR (preserve-state vs reload)

Purity makes state preservation vs full reload explicit in Vite dev builds:

- **Mounted views (`mount()`):** Opt into HMR by calling
  `import.meta.hot.accept()` and `import.meta.hot.dispose(() => handle.unmount())`.
  The prior render scope's `onDispose` / `watch` cleanup runs once before the
  updated module mounts (aborting in-flight controllers and detaching listeners
  with no duplicate handlers).
- **Shared state modules (`state()`):** Preserve live reactive state across hot
  updates by stashing signal accessors on `import.meta.hot.data` inside
  `import.meta.hot.dispose(...)` alongside self-`accept()`. Without an accept
  boundary, Vite propagates invalidation up cleanly or reloads.
- **Custom Elements (`component()`):** Custom element tags register once per
  document (`customElements.define()`), so editing a custom-element module
  without an accept boundary triggers a clean full-page reload rather than
  re-defining tags in place.
- **File-system routes (`purity:routes`):** `configureServer` (file `add` and
  `unlink`) and `handleHotUpdate` (content edits under `routes.dir`) invalidate
  the `purity:routes` virtual module and refresh `emitTo` artifacts without
  restarting the dev server.

## Console inspection

When the UI doesn't behave the way the data says it should, you need
to see the reactive graph. Purity ships a small global hook on
`globalThis.__purity_inspect__` in development builds (`__DEV__`, omitted in
production builds) that exposes every live signal, computed, and effect with
their owner paths, opt-in sources, current values, statuses, and relationships.

## Quick tour

Open the browser devtools console on a page that runs Purity and try:

```js
__purity_inspect__.version;
// → 1

const all = __purity_inspect__.nodes();
all.length;
// → number of live state/computed/effect nodes

all.filter((n) => n.kind === 'state').map((s) => s.value);
// → all current state values

all.filter((n) => n.kind === 'computed' && n.status !== 'clean');
// → which computeds are dirty / waiting to recompute
```

The hook is on `globalThis`, so it works in any browsing context the
framework runs in — main pages, iframes, web workers (if you use
Purity there), jsdom in tests.

## The InspectorNode shape

Each call to `nodes()` returns a fresh tree of `InspectorNode`
objects:

```ts
interface InspectorNode {
  kind: 'state' | 'computed' | 'effect';
  version: number;
  status?: 'clean' | 'check' | 'dirty'; // present on computed and effect
  value: unknown;
  owner?: readonly string[]; // creating component path, e.g. ['app-shell', 'todo-item']
  source?: string; // creation stack frame, only while captureSources(true) is on
  sources: InspectorNode[]; // empty for state
  observers: InspectorNode[];
}
```

| Field       | What it tells you                                                                           |
| ----------- | ------------------------------------------------------------------------------------------- |
| `kind`      | Node type: `state` (writable signal), `computed` (derived), `effect` (watcher)              |
| `version`   | Bumps every time the value actually changed. Useful for "did this update?"                  |
| `status`    | `clean` = up to date, `check` = ancestor moved, may need re-eval, `dirty` = known stale     |
| `value`     | The current cached value (for state, the live value; for computed, the last computed value) |
| `owner`     | Component path that created the node, outermost first (`#root`/`#owner` for unnamed)        |
| `source`    | Creation stack frame outside Purity; recorded only while `captureSources(true)` is on       |
| `sources`   | Nodes this node reads from. Empty for `state`.                                              |
| `observers` | Nodes that read this one. Forms a cycle with `sources`.                                     |

Cycles are preserved by reference identity within a single
`nodes()` call: if A is a source of B and B is an observer of A,
walking `A.observers[0].sources[0]` returns the same object as `A`.

## Common debugging patterns

### "Why hasn't my UI updated?"

```js
// Find computeds that should have run but are still 'check' or 'dirty':
__purity_inspect__.nodes().filter((n) => n.kind === 'computed' && n.status !== 'clean');
```

If a computed is stuck at `check` it means an ancestor was marked
dirty but the comparison hasn't re-run. Forcing a read (call the
accessor) triggers the lazy update.

If it's stuck at `dirty`, the next read or the next flush will
rebuild it. If you're not seeing that, check whether something is
stalling the microtask queue (a long synchronous operation, or a
debugger pause).

### "Why did this fire?"

Check the `version` field. Every state write that changes the value
bumps `version`. If a computed has run but the upstream state's
version hasn't moved, the framework's CHECK→CLEAN fast path skipped
the re-run — that's correct behavior, the value is still the
previous one.

### "How many things observe this state?"

```js
const myState = __purity_inspect__.nodes().find((n) => n.value === 42);
myState.observers.length; // → number of computeds/effects watching this state
myState.observers.map((o) => o.kind); // → what kinds are watching
```

Useful when you suspect a leaked observer (a `watch` that should
have been disposed but wasn't).

### "Is anything leaking?"

```js
const before = __purity_inspect__.nodes().length;
// ... mount and unmount a component a few times ...
const after = __purity_inspect__.nodes().length;
console.log(after - before, 'extra nodes');
```

A small positive number is normal (`WeakRef`s of GC'd nodes
aren't immediately purged). A large or growing number across
mount/unmount cycles indicates a leak — usually a `watch()` whose
disposer wasn't called.

### Snapshot-then-act pattern

The inspector returns a snapshot — values reflect the moment of the
call. To diff before/after a user action:

```js
const snap = (label) =>
  console.log(
    label,
    __purity_inspect__
      .nodes()
      .filter((n) => n.kind === 'state')
      .map((n) => ({ v: n.value, ver: n.version })),
  );

snap('before');
document.querySelector('#save-button').click();
queueMicrotask(() => snap('after'));
```

## Things the hook doesn't expose

By design (see [ADR-0002](./decisions/0002-devtools.md)):

- **Variable names.** Each node is identified by its kind/value/version, not by the JS variable that holds the accessor. `state(0)` and `state(0)` look identical from the hook's view.
- **Source location by default.** Call `__purity_inspect__.captureSources(true)` before the code you want to trace; nodes created afterwards carry `source` (ADR [0061](./decisions/0061-inspector-attribution.md)). It is off by default because each creation then captures a stack.
- **Time travel.** Every snapshot is current. There is no replay log.
- **The component tree.** The hook only sees `state`/`compute`/`watch` nodes; each node's `owner` names the component path that created it, but there is no separate tree of components.

If your debugging case needs any of those, today the answer is
`console.log` in the relevant render functions or watchers. A real
devtools panel that adds these is post-1.0 (ADR-0002 trigger
conditions).

## What about `console.log` in framework code?

Purity logs with the prefix `[Purity]` for errors only — never on
the happy path. Searching `[Purity]` in the console surfaces:

- `[Purity] cleanup error:` — a `watch` cleanup function threw
- `[Purity] Error during disposal:` — an `onDispose` callback threw
- `[Purity] Error in onDestroy:` — an `onDestroy` callback threw
- `[Purity] Error in onError handler:` — an `onError` itself threw
  (rare; usually means the error boundary is broken)
- `[Purity] Maximum effect depth exceeded.` — a `watch` is feeding
  back into its own dep, infinite loop tripped at depth 100

If you see any of these and the cause isn't obvious, run
`__purity_inspect__.nodes()` and look for the node whose value or
status matches the failing operation.

## Bundle impact

`@purityjs/signals` ships separate development and production artifacts.
The production artifact omits the inspector and its tracking machinery.
The default Node entry selects that artifact even when `NODE_ENV` is set;
use `node --conditions=development` to select the inspector-enabled build.
Vite development resolves the development condition automatically.

## Inspector memory regression check

Run `npm run test:inspector:memory` to build core and exercise its ESM entry
with cleanup enabled and disabled in separate Node processes. Each process creates 600,000 transient signals
over 12 cycles and measures retained heap after forced GC and event-loop turns.
The inspector is never read: calling `nodes()` would prune dead entries and
could conceal a broken automatic finalizer.

After two warm-up cycles, the check compares later samples with the median of
three early samples and rejects growth above 8 MiB. The same check must reject
a test-only control with automatic cleanup disabled. An unexpected crash or
timeout is an error, not successful leak detection. CI runs both controls and
records the samples in its job summary.

This is a repeatable regression workload, not proof that all applications are
leak-free. Finalization timing and heap size vary by runtime. Without
`FinalizationRegistry`, the supported fallback prunes dead entries when
`nodes()` is read; automatic cleanup while the inspector is unopened requires
`FinalizationRegistry`. Deterministic unit tests cover both paths.

## Compatibility note

The hook's top-level `version` is `1`. Future framework releases
that change the `InspectorNode` shape will bump this number; any
external panel reading the hook should check `version === 1` first
and fall back to "unsupported" rather than crashing.
