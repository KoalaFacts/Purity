// ---------------------------------------------------------------------------
// mountIslands(views) — client-side island hydrator. ADR 0038 Phases 2 + 3.
//
// Walks the document for `<purity-island data-pi-id="N">` wrappers emitted
// by `island()` during SSR, looks up each by 1-based ID against the
// supplied view array, and schedules `hydrate(root, view)` on the wrapper
// once the per-island trigger fires.
//
// Phase 3 (this file) adds lazy view support: an entry may be either
//   * an eager view function — `Counter`
//   * a thunk returning a Promise — `() => import('./counter.ts').then(m => m.Counter)`
//   * a thunk returning a module-namespace-like value — `() => import('./counter.ts')`
//     (we look for `.default` or for a single function export when the
//     thunk returns an object). When the thunk returns a function
//     directly, we use it as-is.
// Lazy entries let users opt into Rollup's standard dynamic-import chunk
// splitting: each island's view + its transitive deps land in their own
// chunk, the shell ships only `mountIslands` + the import thunks, and the
// trigger semantics decide *when* the chunk loads. Content pages with
// trigger='visible' islands pay nothing for the island's code until the
// user scrolls.
//
// Triggers (all shipped after Phase 4):
//   * 'load'      — resolves on the next microtask (default).
//   * 'idle'      — resolves inside requestIdleCallback; falls back to
//                   setTimeout when the host lacks the API (Safari).
//   * 'visible'   — resolves when the wrapper enters the viewport, via
//                   IntersectionObserver. Falls back to 'load' when the
//                   platform lacks IntersectionObserver.
//   * 'interact'  — starts on first pointerdown / focusin / keydown.
//                   A click or form submit arriving before hydration
//                   finishes is held and activated once afterward.
//   * media:(…)   — resolves when the media query matches. If already
//                   matched at mount time, hydrates immediately; else
//                   listens for change.
//
// Cross-island state is NOT addressed by this runtime — each island gets
// its own signal graph. Use the URL, `persist()`-style storage, or
// server round-trips for shared state. See ADR 0038.
// ---------------------------------------------------------------------------

import { FAILED_HYDRATION, hydrate, islandResourceScripts } from '@purityjs/core/hydration-bridge';
import { getIslandBrand, ISLAND_TRIGGERS, type IslandTrigger } from './island.ts';

const WRAPPER_SELECTOR = 'purity-island[data-pi-id]';
const warn = (msg: string, ...args: unknown[]): void =>
  console.warn('[Purity] mountIslands: ' + msg, ...args);
const logErr = (msg: string, ...args: unknown[]): void =>
  console.error('[Purity] mountIslands: ' + msg, ...args);

/** A view function — what `island(...)` wraps. */
type View = (...args: never[]) => unknown;

/**
 * A lazy view: a thunk that resolves to a view (or to a module
 * namespace containing one). Use this to dynamic-import an island's
 * code so its bytes don't ship with the shell.
 *
 * @example
 * ```ts
 * mountIslands([
 *   () => import('./counter.ts').then((m) => m.Counter),
 *   () => import('./like.ts'),
 *   Greeting,
 * ]);
 * ```
 */
export type LazyView = () => View | Promise<View | ModuleLike>;

/** Module-namespace-like value we can unwrap into a view. */
interface ModuleLike {
  default?: unknown;
  [name: string]: unknown;
}

/** Either form accepted by {@link mountIslands}. */
export type IslandEntry = View | LazyView;

/** Positional island array or named island record accepted by {@link mountIslands}. */
export type IslandManifest = ReadonlyArray<IslandEntry> | Readonly<Record<string, IslandEntry>>;

/** Per-render options accepted by {@link mountIslands}. */
export interface MountIslandsOptions {
  /**
   * Root element to scan for `<purity-island>` wrappers. Defaults to
   * `document.documentElement`. Useful for tests and for multi-island
   * shells where only a subset of the DOM should be considered.
   */
  root?: ParentNode;
  /**
   * Called once per island after the trigger fires and the resolution +
   * hydration attempt completes. Fires for both successful and
   * skipped/errored islands (a thrown hydrate() is caught + logged
   * before this fires). Receives the island ID (1-based, matching the
   * `data-pi-id` attribute) and the wrapper element. Useful for
   * instrumentation in tests.
   */
  onMount?: (id: number, root: Element) => void;
}

/** Options accepted by {@link observeIslands}. */
export interface ObserveIslandsOptions extends MountIslandsOptions {
  /** Optional abort signal that disconnects the MutationObserver watcher. */
  signal?: AbortSignal;
}

/**
 * Hydrate every `<purity-island>` wrapper in the document, scheduling
 * each on the trigger that was recorded in its `data-pi-trigger`
 * attribute. The `views` array must be in the same order the islands
 * were rendered on the server (the first SSR-encountered island is
 * `views[0]`, the second is `views[1]`, etc).
 *
 * @example
 * ```ts
 * // entry.client.ts
 * import { mountIslands } from '@purityjs/platform/islands';
 *
 * // Eager: views ship with the shell.
 * import { Counter } from './counter.ts';
 * mountIslands([Counter]);
 *
 * // Lazy: each island ships in its own dynamic-import chunk.
 * mountIslands([
 *   () => import('./counter.ts').then((m) => m.Counter),
 *   () => import('./like.ts'),
 * ]);
 * ```
 *
 * @remarks
 * Wrappers whose `data-pi-id` is out of range for `views` are skipped
 * with a `console.warn`. This is the symptom of a mismatched manifest
 * between the SSR render and the client entry — usually a re-ordered
 * import.
 */
// Track which wrappers we've already scheduled hydration for. WeakSet
// so wrappers removed from the DOM are auto-cleaned. Per-call guards
// (e.g. mountIslands called twice during HMR or by user error) would
// otherwise stack listeners on `interact` islands, double-observe
// `visible` islands, and run `done()`/`onMount` twice each.
const hydrated = new WeakSet<Element>();
const resolvedEntries = new WeakMap<IslandEntry, Promise<View | null>>();

export function mountIslands(views: IslandManifest, options: MountIslandsOptions = {}): void {
  const root = options.root ?? globalThis.document?.documentElement;
  if (!root) return;
  const onMount = options.onMount;
  const byPosition = Array.isArray(views);

  const visit = (el: HTMLElement): void => {
    if (hydrated.has(el)) return;
    const id = Number(el.getAttribute('data-pi-id'));
    if (!Number.isInteger(id) || id < 1) {
      warn('invalid data-pi-id');
      return;
    }
    const name = byPosition ? null : el.getAttribute('data-pi-name');
    const entry = byPosition
      ? (views as ReadonlyArray<IslandEntry>)[id - 1]
      : name && Object.hasOwn(views, name)
        ? (views as Readonly<Record<string, IslandEntry>>)[name]
        : undefined;
    if (typeof entry !== 'function') {
      warn(
        `no view ${byPosition ? `at index ${id - 1}` : `named ${JSON.stringify(name)}`} for <purity-island data-pi-id="${id}">`,
      );
      return;
    }
    hydrated.add(el);
    scheduleHydration(el, entry, readTrigger(el), id, () => onMount?.(id, el));
  };

  if (root instanceof Element && root.matches(WRAPPER_SELECTOR)) visit(root as HTMLElement);
  const wrappers = root.querySelectorAll(WRAPPER_SELECTOR);
  for (let i = 0; i < wrappers.length; i++) visit(wrappers[i] as HTMLElement);
}

/**
 * Hydrate matching `<purity-island>` roots inside `root` now and keep watching
 * for newly inserted SSR islands streamed in later chunks. Requires a named
 * manifest (`{ name: view }`) so out-of-order chunks never misalign by index.
 */
function bindBoundary(el: Element): void {
  const doc = el.ownerDocument;
  let list = islandResourceScripts.get(el);
  for (let cur: Element | null = el; cur && cur !== doc.body; cur = cur.parentElement) {
    for (let depth = 0, p = cur.previousSibling; p; p = p.previousSibling) {
      if (p.nodeType !== 8) continue;
      const d = (p as Comment).data;
      if (d.startsWith('/s:')) depth++;
      else if (d.startsWith('s:')) {
        if (depth) depth--;
        else {
          const s = doc.getElementById(`__purity_resources_${d.slice(2)}__`);
          if (s) {
            if (!list) islandResourceScripts.set(el, (list = []));
            if (!list.includes(s)) list.unshift(s);
          }
        }
      }
    }
  }
}

export function observeIslands(
  views: Readonly<Record<string, IslandEntry>>,
  options: ObserveIslandsOptions = {},
): () => void {
  if (Array.isArray(views)) {
    throw new Error('[Purity] observeIslands() requires a named manifest');
  }
  if (options.signal?.aborted) return () => {};
  const root = options.root ?? globalThis.document?.documentElement;
  if (!root) return () => {};
  const scan = (target: ParentNode): void => {
    if (target instanceof Element && target.matches(WRAPPER_SELECTOR)) bindBoundary(target);
    for (const el of target.querySelectorAll(WRAPPER_SELECTOR)) bindBoundary(el);
    mountIslands(views, { root: target, onMount: options.onMount });
  };
  scan(root);
  const MO = (globalThis as { MutationObserver?: typeof MutationObserver }).MutationObserver;
  if (typeof MO !== 'function') return () => {};
  const mo = new MO((records) => {
    for (const r of records) {
      for (const node of r.addedNodes) {
        if (node instanceof Element) scan(node);
      }
    }
  });
  mo.observe(root, { childList: true, subtree: true });
  const dispose = (): void => {
    mo.disconnect();
    options.signal?.removeEventListener('abort', dispose);
  };
  options.signal?.addEventListener('abort', dispose, { once: true });
  return dispose;
}

function readTrigger(el: Element): IslandTrigger {
  const raw = el.getAttribute('data-pi-trigger');
  if (!raw) return 'load';
  // Bug #14: reference the SAME allow-list `island.ts` uses for SSR
  // normalisation. Pre-fix, both sides duplicated the literal list — a
  // change on one side silently moved the security boundary. Importing
  // ISLAND_TRIGGERS makes drift impossible: a new trigger added to the
  // server allow-list is automatically honoured on the client.
  if (ISLAND_TRIGGERS.has(raw)) return raw as IslandTrigger;
  // Require a non-empty media query suffix — mirrors `normalizeTrigger`
  // in island.ts, so a tampered `data-pi-trigger="media:"` (empty
  // query) can't reach `matchMedia('')` via this client path.
  if (raw.startsWith('media:') && raw.length > 'media:'.length) {
    return raw as `media:${string}`;
  }
  warn(`unknown data-pi-trigger=${raw}`);
  return 'load';
}

function scheduleHydration(
  el: HTMLElement,
  entry: IslandEntry,
  trigger: IslandTrigger,
  id: number,
  done: () => void,
): void {
  // Keep both user instrumentation and replay cleanup isolated from the
  // promise chain. Only a committed hydration may replay an intercepted
  // activation; a rejected chunk must not click an unhydrated SSR control.
  const run = (onSettled?: (ready: boolean) => void): void => {
    const finish = (ready: boolean): void => {
      // Failed resolution or adoption must not strand the SSR wrapper.
      if (!ready) hydrated.delete(el);
      try {
        onSettled?.(ready);
      } catch (err) {
        logErr('replay:', err);
      }
      try {
        done();
      } catch (err) {
        logErr(`onMount threw for island ${id}:`, err);
      }
    };
    resolveEntry(entry, id)
      .then((view) => {
        if (!view || !el.isConnected) {
          // An unresolved view or detached wrapper has no DOM to adopt.
          finish(false);
          return;
        }
        // A registered custom element may already have rendered itself on
        // upgrade. Purity elements with DSD instead wait for their parent
        // to bind typed props, so they still need hydrate(el, view). That
        // path inflates in place and then hydrates the shadow tree.
        // Check after import/upgrade. Query the CE's existing SSR state
        // instead of maintaining a second pending-hydration boolean.
        const first = el.firstElementChild;
        const tag = first?.tagName.toLowerCase();
        if (
          tag &&
          tag.includes('-') &&
          typeof customElements !== 'undefined' &&
          customElements.get(tag) &&
          (first as Element & { _isSSRRoot?: () => boolean })._isSSRRoot?.() !== true
        ) {
          finish(true);
          return;
        }
        try {
          const result = hydrate(el, view as Parameters<typeof hydrate>[1]);
          finish(result !== FAILED_HYDRATION);
        } catch (err) {
          // A rejected adoption leaves the original SSR wrapper intact.
          // Release the scheduling claim so a corrected view can retry.
          logErr('hydrate() threw', el, err);
          finish(false);
        }
      })
      .catch((err) => {
        logErr('resolve:', err);
        finish(false);
      });
  };
  switch (trigger) {
    case 'visible':
      waitForVisible(el, run);
      return;
    case 'idle':
      waitForIdle(run);
      return;
    case 'interact':
      waitForInteract(el, run);
      return;
    case 'load':
      waitForLoad(run);
      return;
    default: {
      // media:(query) — `IslandTrigger` is string-only and the literal
      // values are exhausted above, so the remaining shape is the
      // template-literal `media:${string}`.
      if (trigger.startsWith('media:')) {
        waitForMedia(trigger.slice('media:'.length), run);
        return;
      }
      waitForLoad(run);
      return;
    }
  }
}

function resolveEntry(entry: IslandEntry, id: number): Promise<View | null> {
  // Eager branded view (`island(component(...))`): use the brand's inner view
  // directly with zero extra microtask hop.
  const brand = getIslandBrand(entry as View);
  if (brand) return Promise.resolve(brand.view as View);
  let pending = resolvedEntries.get(entry);
  if (!pending) {
    let failed = false;
    pending = resolveLazyEntry(entry as LazyView, id, () => {
      failed = true;
      resolvedEntries.delete(entry);
    });
    if (!failed) resolvedEntries.set(entry, pending);
  }
  return pending;
}

async function resolveLazyEntry(
  entry: LazyView,
  id: number,
  onFail: () => void,
): Promise<View | null> {
  let produced: unknown;
  try {
    produced = entry();
  } catch (err) {
    onFail();
    logErr(`island ${id} thunk threw:`, err);
    return null;
  }
  if (produced != null && typeof (produced as { then?: unknown }).then === 'function') {
    try {
      produced = await (produced as Promise<unknown>);
    } catch (err) {
      onFail();
      logErr(`island ${id} import rejected:`, err);
      return null;
    }
  }
  const view = unwrapModule(produced, id);
  if (!view) onFail();
  return view;
}

function unwrapModule(value: unknown, id: number): View | null {
  if (typeof value === 'function') return value as View;
  if (value && typeof value === 'object') {
    const mod = value as ModuleLike;
    // Use hasOwnProperty so a prototype-polluted
    // `Object.prototype.default = badFn` can't hijack module resolution
    // for plain-object thunk returns (real ES module namespaces are
    // null-proto, but synchronous test fixtures and user-supplied
    // factories often return plain objects).
    if (Object.hasOwn(mod, 'default') && typeof mod.default === 'function') {
      return mod.default as View;
    }
    // Look for a single function own-export — covers `export const X = …`.
    // `Object.keys` skips inherited + non-enumerable keys, which keeps a
    // patched prototype from contributing a phantom function export and
    // making the count appear to be 1.
    let candidate: View | null = null;
    let count = 0;
    for (const k of Object.keys(mod)) {
      if (k !== 'default' && typeof mod[k] === 'function') {
        candidate = mod[k] as View;
        count++;
      }
    }
    if (count === 1) return candidate;
    warn(`island ${id} has ${count} function exports`);
    return null;
  }
  warn(`island ${id} expected a function or module`);
  return null;
}

function waitForLoad(run: () => void): void {
  // Defer to the next microtask so user code that calls mountIslands()
  // synchronously during module init still sees the document settle
  // before hydration begins. Mirrors how `mount()` posts mounted-hooks.
  queueMicrotask(run);
}

function waitForVisible(el: HTMLElement, run: () => void): void {
  const Ctor = (globalThis as { IntersectionObserver?: typeof IntersectionObserver })
    .IntersectionObserver;
  if (typeof Ctor !== 'function') {
    // No platform support — degrade to immediate. Real fallback for older
    // platforms is out of scope; targeting evergreen.
    waitForLoad(run);
    return;
  }
  // Re-entrancy guard shared by the IO callback and the parent-detach
  // watcher below: whichever wins races to fire still runs disposal once.
  let fired = false;
  let mo: MutationObserver | null = null;
  // SSR wrappers use display:contents and have no intersection box. Observe
  // their rendered children so scrolling to a visible island starts loading.
  const targets = el.style.display === 'contents' ? [...el.children] : [el];
  if (!targets.length) {
    waitForLoad(run);
    return;
  }
  const obs = new Ctor((entries, observer) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        if (fired) return;
        fired = true;
        observer.disconnect();
        mo?.disconnect();
        run();
        return;
      }
    }
  });
  for (const target of targets) obs.observe(target);

  // Bug #5: without parent-detach detection, a `<purity-island>` removed
  // from the DOM before it intersects leaks the IntersectionObserver
  // target — the observer stays armed and the wrapper can't be GC'd.
  // Watch the parent's childList; when our wrapper goes missing, tear
  // the IO down. Use the parent (not the element itself) because once an
  // element is detached its own MutationObserver fires nothing useful.
  // If there is no parent (mount-before-attach), skip the watcher — the
  // GC pressure isn't there until the element has lived in a tree.
  const MO = (globalThis as { MutationObserver?: typeof MutationObserver }).MutationObserver;
  const parent = el.parentNode;
  if (typeof MO === 'function' && parent) {
    mo = new MO(() => {
      // Cheap identity check on every mutation batch beats walking the
      // records — we only care that the wrapper is still parented here.
      if (el.parentNode !== parent) {
        if (fired) return;
        fired = true;
        // disconnect() releases every target; per-target unobserve is redundant.
        obs.disconnect();
        mo?.disconnect();
        // A detached, unhydrated SSR wrapper can be reattached and scheduled again.
        hydrated.delete(el);
      }
    });
    mo.observe(parent, { childList: true });
  }
}

function waitForIdle(run: () => void): void {
  const g = globalThis as { requestIdleCallback?: (cb: () => void, opts?: object) => number };
  const ric = g.requestIdleCallback;
  if (typeof ric === 'function') {
    // Invoke via `.call(g, ...)` so real browsers' `requestIdleCallback`
    // (which requires `this === window`) doesn't throw
    // "Illegal invocation" when we cached the function reference.
    ric.call(g, run, { timeout: 2000 });
    return;
  }
  // Safari pre-17 lacks rIC. setTimeout(…, 1) is a close-enough proxy:
  // gives the parser/painter a beat before running.
  setTimeout(run, 1);
}

function interactionTarget(event: Event, island: Element): Element | null {
  for (const node of event.composedPath()) {
    if (node === island) break;
    if (node instanceof Element) return node;
  }
  return null;
}

function remainsInIsland(target: Node, island: Element): boolean {
  let node: Node | null = target;
  while (node) {
    if (node === island) return true;
    node = node.parentNode ?? (node instanceof ShadowRoot ? node.host : null);
  }
  return false;
}

interface InteractionPathStep {
  ordinal: number;
  tagName: string;
  shadow: boolean;
}

// Hydration may replace an SSR node (including a DSD custom element). Keep
// its element-only path so the first activation can reach the matching live
// control after hydration. Abort when a matching tag/ordinal is missing.
function interactionPath(target: Element, island: Element): InteractionPathStep[] | null {
  const steps: InteractionPathStep[] = [];
  let node: Element = target;
  while (node !== island) {
    const parent = node.parentNode;
    if (!(parent instanceof Element) && !(parent instanceof ShadowRoot)) return null;
    let ordinal = 0;
    for (
      let sibling = node.previousElementSibling;
      sibling;
      sibling = sibling.previousElementSibling
    ) {
      if (sibling.tagName === node.tagName) ordinal++;
    }
    steps.push({ ordinal, tagName: node.tagName, shadow: parent instanceof ShadowRoot });
    node = parent instanceof ShadowRoot ? parent.host : parent;
  }
  return steps.reverse();
}

function liveInteractionTarget(
  original: Element,
  island: Element,
  path: InteractionPathStep[] | null,
): Element | null {
  if (original.isConnected && remainsInIsland(original, island)) return original;
  if (!path || !island.isConnected) return null;
  let node = island;
  for (let i = 0; i < path.length; i++) {
    const step = path[i];
    const parent = step.shadow ? node.shadowRoot : node;
    if (!parent) return null;
    let next: Element | null = null;
    let ordinal = 0;
    for (let j = 0; j < parent.children.length; j++) {
      const candidate = parent.children.item(j);
      if (candidate?.tagName !== step.tagName) continue;
      if (ordinal++ === step.ordinal) {
        next = candidate;
        break;
      }
    }
    if (!next) return null;
    node = next;
  }
  return node;
}

// Keep ARIA activation roles as exact tokens; a prefix match would let
// unknown roles replay a key event after hydration.
const ACTIVATION_ROLE = /^(?:button|checkbox|radio|switch|menuitem(?:checkbox|radio)?|tab|option)$/;

function hasActivationRole(event: Event, island: Element, key: string): boolean {
  for (const node of event.composedPath()) {
    if (node === island) break;
    if (!(node instanceof Element)) continue;
    const role = node.getAttribute('role');
    if ((role === 'link' && key === 'Enter') || (role && ACTIVATION_ROLE.test(role))) return true;
  }
  return false;
}

function waitForInteract(el: Element, run: (onSettled: (ready: boolean) => void) => void): void {
  let started = false;
  let pending: (() => void) | null = null;
  const submitRoots: ShadowRoot[] = [];

  const finish = (ready: boolean): void => {
    el.removeEventListener('click', onClick, true);
    el.removeEventListener('submit', onSubmit, true);
    el.removeEventListener('keydown', onKeydown, true);
    for (const r of submitRoots) r.removeEventListener('submit', onSubmit, true);
    const replay = pending;
    pending = null;
    // hydrate() schedules mounted hooks as microtasks. Let those complete
    // before delivering the first user action to its newly bound handler.
    if (replay && ready) {
      queueMicrotask(() => {
        try {
          replay();
        } catch (err) {
          logErr('replay failed:', err);
        }
      });
    }
  };
  const start = (): void => {
    if (started) return;
    started = true;
    el.removeEventListener('pointerdown', start, true);
    el.removeEventListener('focusin', start, true);
    run(finish);
  };
  const onClick = (event: Event): void => {
    const click = event as MouseEvent;
    // Modified clicks and picker controls need the browser's original
    // user activation. They still begin hydration, but are not replayed.
    if (
      !event.cancelable ||
      (click.button ?? 0) !== 0 ||
      click.altKey ||
      click.ctrlKey ||
      click.metaKey ||
      click.shiftKey
    ) {
      start();
      return;
    }
    const target = interactionTarget(event, el);
    const picker = target instanceof HTMLInputElement ? target : target?.closest('label')?.control;
    if (
      !target ||
      (picker instanceof HTMLInputElement && /^(file|color)$/.test(picker.type)) ||
      target.closest('a[target="_blank"], a[download]')
    ) {
      start();
      return;
    }
    const path = interactionPath(target, el);
    event.preventDefault();
    event.stopImmediatePropagation();
    // Keep only the first activation while a lazy chunk loads. This also
    // avoids submitting a form twice when the user clicks repeatedly.
    const replayInit: MouseEventInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      button: click.button,
      buttons: click.buttons,
      clientX: click.clientX,
      clientY: click.clientY,
      screenX: click.screenX,
      screenY: click.screenY,
      detail: click.detail,
      altKey: click.altKey,
      ctrlKey: click.ctrlKey,
      metaKey: click.metaKey,
      shiftKey: click.shiftKey,
    };
    pending ??= () => {
      const live = liveInteractionTarget(target, el, path);
      if (live && !live.closest(':disabled'))
        live.dispatchEvent(new MouseEvent('click', replayInit));
    };
    start();
  };
  const onSubmit = (event: Event): void => {
    if (!event.cancelable || !(event.target instanceof HTMLFormElement)) {
      start();
      return;
    }
    const form = event.target;
    const submitter = (event as SubmitEvent).submitter;
    const formPath = interactionPath(form, el);
    const submitterPath = submitter instanceof Element ? interactionPath(submitter, el) : null;
    event.preventDefault();
    event.stopImmediatePropagation();
    pending ??= () => {
      const liveForm = liveInteractionTarget(form, el, formPath);
      if (!(liveForm instanceof HTMLFormElement)) return;
      const liveSubmitter =
        submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement
          ? submitter.isConnected && submitter.form === liveForm
            ? submitter
            : liveInteractionTarget(submitter, el, submitterPath)
          : null;
      liveForm.requestSubmit(
        (liveSubmitter instanceof HTMLButtonElement || liveSubmitter instanceof HTMLInputElement) &&
          liveSubmitter.form === liveForm
          ? liveSubmitter
          : undefined,
      );
    };
    start();
  };
  const onKeydown = (event: Event): void => {
    const key = event as KeyboardEvent;
    const target = interactionTarget(event, el);
    const path = target ? interactionPath(target, el) : null;
    // Native controls turn Enter/Space into click or submit, captured
    // above. Only explicit ARIA controls need their own keydown replay;
    // ordinary focusable content retains its native keyboard behavior.
    if (
      event.cancelable &&
      (key.key === 'Enter' || key.key === ' ') &&
      !key.altKey &&
      !key.ctrlKey &&
      !key.metaKey &&
      target &&
      !(target instanceof HTMLElement && target.isContentEditable) &&
      !target.closest('button, a[href], input, select, textarea, summary') &&
      hasActivationRole(event, el, key.key)
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      pending ??= () => {
        const live = liveInteractionTarget(target, el, path);
        if (!live) return;
        live.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: key.key,
            code: key.code,
            bubbles: true,
            cancelable: true,
            composed: true,
            altKey: key.altKey,
            ctrlKey: key.ctrlKey,
            metaKey: key.metaKey,
            shiftKey: key.shiftKey,
          }),
        );
      };
    }
    start();
  };
  el.addEventListener('pointerdown', start, true);
  el.addEventListener('focusin', start, true);
  el.addEventListener('keydown', onKeydown, true);
  el.addEventListener('click', onClick, true);
  el.addEventListener('submit', onSubmit, true);
  // submit is not composed, so a wrapper cannot see a form inside DSD.
  // Capture it in each open shadow root already rendered in the island.
  const roots: ParentNode[] = [el];
  for (let i = 0; i < roots.length; i++) {
    for (const d of roots[i].querySelectorAll('*')) {
      const shadow = d.shadowRoot;
      if (!shadow) continue;
      shadow.addEventListener('submit', onSubmit, true);
      submitRoots.push(shadow);
      roots.push(shadow);
    }
  }
}

function waitForMedia(query: string, run: () => void): void {
  const g = globalThis as { matchMedia?: (q: string) => MediaQueryList };
  const mm = g.matchMedia;
  if (typeof mm !== 'function') {
    waitForLoad(run);
    return;
  }
  let mql: MediaQueryList;
  try {
    // `.call(g, ...)` so real-browser `matchMedia` (which requires
    // `this === window`) doesn't throw "Illegal invocation" when the
    // function reference is detached from the global.
    mql = mm.call(g, query);
  } catch (err) {
    warn(`invalid media query ${JSON.stringify(query)}:`, err);
    waitForLoad(run);
    return;
  }
  if (mql.matches) {
    run();
    return;
  }
  // Re-entrant guard: if `change` fires twice in the same tick (a
  // browser quirk we've seen on focus/orientation flips) the listener
  // body still only runs `run()` once. Without this, a slow
  // resolveEntry path could hand the same wrapper to `hydrate()` twice
  // before `removeEventListener` took effect.
  let fired = false;
  const handler = (e: MediaQueryListEvent): void => {
    if (fired || !e.matches) return;
    fired = true;
    mql.removeEventListener('change', handler);
    run();
  };
  mql.addEventListener('change', handler);
}
