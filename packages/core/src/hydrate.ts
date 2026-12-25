// Root hydration is an explicit implementation boundary. CSR lifecycle does
// not import this module. Preparation reads serialization; success commits it.
import {
  enterHydration,
  exitHydration,
  inflateControl,
  inflateDeferred,
  isDeferred,
} from './runtime/hydrate-runtime.ts';
import { hydratePendingCustomElements } from './runtime/hydrate-elements.ts';
import {
  mount,
  scheduleMountCallbacks,
  unmountContext,
  type ComponentFn,
  type MountResult,
} from './component.ts';
import { ComponentContext, attachToOwner, pushContext, popContext } from '@purityjs/signals';
import { checkpointHydrationCache, primeHydrationCache } from './ssr/hydration-cache.ts';
import { islandResourceScripts } from './hooks.ts';

// Per-root checkpointing / independent-root isolation (ADR 0006, ADR 0063).
let hydrationRevision = 0;

const RESOURCE_PREFIX = '__purity_resources_';
const SHELL_RESOURCE_ID = '__purity_resources__';

function isResourceScript(el: Element | null): el is Element {
  return (
    el?.tagName === 'SCRIPT' &&
    el.id.startsWith(RESOURCE_PREFIX) &&
    el.getAttribute('type') === 'application/json'
  );
}

/** @internal A handled render failed without adopting SSR DOM. */
export const FAILED_HYDRATION: MountResult = { unmount: () => {} };

export function hydrate(container: Element, component: ComponentFn): MountResult {
  // Empty container — nothing to hydrate. Fall back to a fresh mount so
  // hydrate() works as a drop-in for mount() in dev/test setups that
  // skipped the SSR step. Checked before priming the resource cache: with
  // no SSR DOM there's nothing to adopt, and priming here would leak the
  // shell's cached values into a fresh render (and clobber another root's
  // module-level cache) as a side effect.
  if (!container.firstChild) {
    return mountHydrated(component, container);
  }

  // Resource values must be primed before the component creates subscriptions.
  // Preparation leaves serialization in place. A failure restores only the
  // resource read state; successful newer roots retain their own cache.
  const revision = hydrationRevision;
  const restoreCache = checkpointHydrationCache();
  const scripts = prepareResourceHydrationCache(container);
  const rollbackCache = (): void => {
    if (hydrationRevision === revision) restoreCache();
  };

  const ctx = new ComponentContext();
  ctx._rootContainer = container;
  attachToOwner(ctx, unmountContext);

  pushContext(ctx);
  enterHydration();

  let view: unknown;
  try {
    view = component();
  } catch (err) {
    exitHydration();
    popContext();
    // Report while error handlers and the parent are still available, then
    // release everything the abandoned render created, even on rethrow.
    // An error handler can unmount the parent while this child is attached.
    // Suppress the failed render's destroy lifecycle before dispatching it.
    ctx.destroyed = null;
    // A recovery handler may synchronously hydrate this same root. Release the
    // failed attempt's cache/scripts first and never attach recovery work to
    // the context that is about to be destroyed.
    try {
      rollbackCache();
      // _handleError normally binds recovery to the failing owner. Mark
      // it unavailable only during dispatch, so a nested hydrate can
      // outlive this failed render and its cleanup.
      ctx._isDestroyed = true;
      ctx._handleError(err);
    } finally {
      ctx._isDestroyed = false;
      unmountContext(ctx);
    }
    return FAILED_HYDRATION;
  }
  exitHydration();
  popContext();

  const deferred = isDeferred(view);
  const match =
    (view as { __purity_deferred_match__?: boolean } | null)?.__purity_deferred_match__ === true;
  if (deferred || match) {
    // Inflate in place. Moving SSR nodes through a fragment disconnects and
    // reconnects nested custom elements, tearing down their hydrated shadow
    // trees and rendering them a second time.
    try {
      // Bindings and deferred controls belong to this root even when the
      // caller is another component. Hydration capture has already ended.
      pushContext(ctx);
      try {
        if (match) inflateControl(view, Array.from(container.childNodes), null);
        else inflateDeferred(view as Parameters<typeof inflateDeferred>[0], container);
      } finally {
        popContext();
      }
    } catch (err) {
      // The walker hit a structural mismatch (cursor went off the rails on
      // null sibling / wrong nodeType). The opt-in mismatch warnings would
      // already have logged the divergence; here we recover by dropping the
      // SSR DOM and re-rendering fresh so the page keeps working.
      console.error('[Purity] Hydration walk failed; falling back to fresh mount:', err);
      // Tear down the abandoned context before re-rendering. The failed
      // render may have registered disposers (live watch/resource
      // subscriptions), onDestroy/onError handlers, and child contexts; left
      // orphaned they keep running and leak. unmountContext drains them and
      // removes ctx from parent.children itself. ctx.nodes is still null
      // (set only on the success path below), so no DOM is touched here.
      unmountContext(ctx);
      while (container.firstChild) container.removeChild(container.firstChild);
      return mountHydrated(component, container);
    }
  }

  // Existing direct children (including hydrated Custom Elements) and deferred
  // control-flow handles can reuse server DOM. Detached client-only AOT roots
  // cannot. Handle this rejection and a failing Custom Element hydration hook
  // with the same rollback, so neither can consume SSR scripts or leak owners.
  try {
    if (!deferred && !match && !(view instanceof Node && view.parentNode === container)) {
      throw new Error('[Purity] hydrate() requires purity({ hydratable: true })');
    }
    hydratePendingCustomElements(container);
  } catch (err) {
    ctx.destroyed = null;
    try {
      rollbackCache();
    } finally {
      unmountContext(ctx);
    }
    throw err;
  }
  // Commit only after every adoption hook succeeded. Preparation never
  // removed these nodes, so rejection needs no DOM journal or reinsertion.
  for (const s of scripts) s.remove();
  ctx.nodes = Array.from(container.childNodes);
  hydrationRevision++;
  ctx._isMounted = true;

  scheduleMountCallbacks(ctx);

  return { unmount: () => unmountContext(ctx) };
}

function prepareResourceHydrationCache(container: Element): Element[] {
  // Collect only this root's serialization. In-root streamed chunks precede
  // its consecutive adjacent scripts; unrelated roots are never searched.
  const ownerIsland = container.closest('purity-island');
  const scripts: Element[] = [];
  for (const script of container.querySelectorAll(
    `script[type="application/json"][id^="${RESOURCE_PREFIX}"]`,
  )) {
    if (script.closest('purity-island') === ownerIsland) scripts.push(script);
  }
  const docScripts: Element[] = [];
  if (ownerIsland === container) {
    const doc = container.ownerDocument;
    const add = (el: Element | null): void => {
      if (isResourceScript(el) && !el.closest('purity-island') && !docScripts.includes(el)) {
        if (el.id === SHELL_RESOURCE_ID) docScripts.unshift(el);
        else docScripts.push(el);
      }
    };
    for (let cur: Element | null = container; cur && cur !== doc.body; cur = cur.parentElement) {
      for (let c = cur.firstElementChild; c; c = c.nextElementSibling) add(c);
      for (let s = cur.nextElementSibling; isResourceScript(s); s = s.nextElementSibling) add(s);
    }
    islandResourceScripts.get(container)?.forEach(add);
  } else {
    // An unrelated script ends this root's streaming chunk sequence; scanning
    // past it would adopt and delete serialization owned by another source.
    for (let s = container.nextElementSibling; isResourceScript(s); s = s.nextElementSibling) {
      scripts.push(s);
    }
  }
  const ownShell = scripts.find((s) => s.id === SHELL_RESOURCE_ID);
  if (ownShell) docScripts.push(ownShell);
  for (const s of scripts) if (s !== ownShell) docScripts.push(s);
  if (!docScripts.length) {
    primeHydrationCache([]);
    return scripts;
  }
  const merged = {
    ordered: [] as unknown[],
    keyed: Object.create(null) as Record<string, unknown>,
  };
  for (const script of docScripts) {
    if (script.textContent == null) continue;
    const allowOrdered = script === ownShell;
    try {
      const parsed: unknown = JSON.parse(script.textContent);
      if (allowOrdered && Array.isArray(parsed)) {
        merged.ordered = parsed;
      } else if (parsed && typeof parsed === 'object') {
        const data = parsed as { ordered?: unknown; keyed?: unknown };
        if (allowOrdered && Array.isArray(data.ordered)) merged.ordered = data.ordered;
        if (data.keyed && typeof data.keyed === 'object') {
          Object.assign(merged.keyed, data.keyed);
        }
      }
    } catch (err) {
      console.error(
        `[Purity] Failed to parse ${allowOrdered ? '' : 'per-boundary '}hydration cache:`,
        err,
      );
    }
  }
  primeHydrationCache(merged);
  return scripts;
}

function mountHydrated(component: ComponentFn, container: Element): MountResult {
  // Keep handled-render failure detection in hydration, not the CSR mount path.
  // A successful render may return an empty DocumentFragment, so DOM child
  // count cannot distinguish completion from a swallowed render exception.
  let rendered = false;
  const result = mount(() => {
    const view = component();
    rendered = true;
    return view;
  }, container);
  if (!rendered) return FAILED_HYDRATION;
  hydrationRevision++;
  return result;
}

// Internal hydration bridge exports consumed by @purityjs/platform/streaming so
// streaming adoption stays out of @purityjs/core's core-install tarball budget.
export { hydratePendingCustomElements } from './runtime/hydrate-elements.ts';
export {
  scheduleMountCallbacks,
  unmountContext,
  type ComponentFn,
  type MountResult,
} from './component.ts';
export { checkpointHydrationCache, mergeHydrationCacheKeyed } from './ssr/hydration-cache.ts';
export {
  getSuspenseHydrationHook,
  islandResourceScripts,
  notifySlotNodesReplaced,
  setSuspenseHydrationHook,
  type CaptureSuspenseHydrationFn,
} from './hooks.ts';
