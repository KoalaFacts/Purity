// ---------------------------------------------------------------------------
// @purityjs/platform/streaming — opt-in incremental SSR streaming hydration
// (ADR 0063, SV2-010).
//
// Lives in @purityjs/platform rather than @purityjs/core so apps not using
// streaming SSR never pay for it in core's core-install budget. Uses
// @purityjs/core/hydration-bridge so streamed chunks adopt settled and
// out-of-order `suspense()` boundaries incrementally without blocking shell
// interactivity.
// ---------------------------------------------------------------------------

import {
  attachToOwner,
  ComponentContext,
  getCurrentContext,
  popContext,
  pushContext,
  type Scope,
} from '@purityjs/signals';
import { onDispose } from '@purityjs/core';
import {
  checkpointHydrationCache,
  type ComponentFn,
  getSuspenseHydrationHook,
  hydrate,
  hydratePendingCustomElements,
  mergeHydrationCacheKeyed,
  type MountResult,
  scheduleMountCallbacks,
  setSuspenseHydrationHook,
  unmountContext,
} from '@purityjs/core/hydration-bridge';
import {
  type DeferredTemplate,
  enterHydration,
  exitHydration,
  type HydrateFactory,
  inflateDeferred,
  isDeferred,
} from '@purityjs/core/runtime';

type SwapHook = {
  p?: Set<number>;
  l?: (id: number) => void;
};

const swapListeners = new WeakMap<SwapHook, Map<number, () => void>>();

function getListeners(swap: SwapHook): Map<number, () => void> {
  let map = swapListeners.get(swap);
  if (!map) {
    map = new Map<number, () => void>();
    swapListeners.set(swap, map);
    const prev = swap.l;
    swap.l = (id: number) => {
      prev?.(id);
      const fn = map!.get(id);
      if (fn) {
        map!.delete(id);
        fn();
      }
    };
  }
  return map;
}

function hasIsland(nodes: Node[]): boolean {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (
      n instanceof Element &&
      (n.tagName === 'PURITY-ISLAND' || n.querySelector('purity-island') !== null)
    ) {
      return true;
    }
  }
  return false;
}

function detachNodes(nodes: Node[]): void {
  for (let i = 0; i < nodes.length; i++) nodes[i]!.parentNode?.removeChild(nodes[i]!);
}

function nodesBetween(open: Node, close: Node): Node[] {
  const out: Node[] = [];
  for (let n = open.nextSibling; n && n !== close; n = n.nextSibling) out.push(n);
  return out;
}

function findSuspenseMarkers(
  start: Node | null,
): { id: number; open: Comment; close: Comment } | null {
  let open: Comment | null = null;
  let id = -1;
  let depth = 0;
  for (let n = start; n; n = n.nextSibling) {
    if (n.nodeType !== 8) continue;
    const d = (n as Comment).data;
    if (!open) {
      const m = /^s:(\d+)$/.exec(d);
      if (m) {
        open = n as Comment;
        id = Number(m[1]);
        depth = 1;
      }
    } else if (/^s:\d+$/.test(d)) {
      depth++;
    } else if (/^\/s:\d+$/.test(d) && --depth === 0) {
      return d === `/s:${id}` ? { id, open, close: n as Comment } : null;
    }
  }
  return null;
}

function parseBoundaryKeyed(script: Element | null): Record<string, unknown> | null {
  if (
    !script ||
    script.tagName !== 'SCRIPT' ||
    script.getAttribute('type') !== 'application/json' ||
    !script.textContent
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(script.textContent);
    if (parsed && typeof parsed === 'object') {
      const keyed = (parsed as { keyed?: unknown }).keyed;
      if (keyed && typeof keyed === 'object') return keyed as Record<string, unknown>;
    }
  } catch (err) {
    console.error('[Purity] Failed to parse per-boundary hydration cache:', err);
  }
  return null;
}

function primeBoundaryCache(doc: Document, id: number): Element | null {
  const script = doc.getElementById(`__purity_resources_${id}__`);
  const keyed = parseBoundaryKeyed(script);
  if (keyed) mergeHydrationCacheKeyed(keyed);
  return script;
}

type InflateDeferredControl = (deferred: unknown, contNodes: Node[], closeMarker: Node) => void;

function insertFreshResult(
  res: unknown,
  parent: Node,
  close: Node | null,
  inflateEach?: InflateDeferredControl,
  inflateMatch?: InflateDeferredControl,
  seen: WeakSet<object> | null = null,
): void {
  if (Array.isArray(res)) {
    const visited = seen ?? new WeakSet<object>();
    if (visited.has(res)) return;
    visited.add(res);
    for (let i = 0; i < res.length; i++) {
      insertFreshResult(res[i], parent, close, inflateEach, inflateMatch, visited);
    }
    return;
  }
  if (res == null || res === false) return;
  if (isDeferred(res)) {
    const frag = document.createDocumentFragment();
    inflateDeferred(res, frag, false, true);
    parent.insertBefore(frag, close);
    return;
  }
  if (typeof res === 'object') {
    const obj = res as {
      __purity_deferred_each__?: unknown;
      __purity_deferred_match__?: unknown;
    };
    if (
      (obj.__purity_deferred_each__ === true && inflateEach) ||
      (obj.__purity_deferred_match__ === true && inflateMatch)
    ) {
      const marker = document.createComment('');
      parent.insertBefore(marker, close);
      if (obj.__purity_deferred_each__ === true) {
        inflateEach!(res, [], marker);
      } else {
        inflateMatch!(res, [], marker);
      }
      return;
    }
  }
  if (res instanceof Node) {
    parent.insertBefore(res, close);
    return;
  }
  parent.insertBefore(document.createTextNode(String(res)), close);
}

function inflateBoundaryContent(
  res: unknown,
  parent: Node,
  inner: Node[],
  close: Node,
  inflateEach: InflateDeferredControl,
  inflateMatch: InflateDeferredControl,
): void {
  if (Array.isArray(res)) {
    detachNodes(inner);
    insertFreshResult(res, parent, close, inflateEach, inflateMatch);
    return;
  }
  if (res != null && typeof res === 'object') {
    const obj = res as Partial<DeferredTemplate> & {
      __purity_deferred_each__?: unknown;
      __purity_deferred_match__?: unknown;
    };
    if (obj.__purity_deferred__ === true) {
      if (inner.length === 0) {
        const frag = document.createDocumentFragment();
        inflateDeferred(obj as DeferredTemplate, frag, false, true);
        parent.insertBefore(frag, close);
      } else {
        inflateDeferred(obj as DeferredTemplate, parent, false, false, inner[0]);
      }
      return;
    }
    if (obj.__purity_deferred_each__ === true) {
      inflateEach(res, inner, close);
      return;
    }
    if (obj.__purity_deferred_match__ === true) {
      inflateMatch(res, inner, close);
      return;
    }
  }
  if (res instanceof Node) {
    if (res instanceof DocumentFragment || !inner.includes(res)) {
      detachNodes(inner);
      parent.insertBefore(res, close);
    } else {
      for (let i = 0; i < inner.length; i++) {
        if (inner[i] !== res) inner[i]!.parentNode?.removeChild(inner[i]!);
      }
    }
    return;
  }
  const text = res != null && res !== false ? String(res) : '';
  if (text && inner.length === 1 && inner[0]!.nodeType === 3) {
    if ((inner[0] as Text).data !== text) (inner[0] as Text).data = text;
    return;
  }
  detachNodes(inner);
  if (text) parent.insertBefore(document.createTextNode(text), close);
}

function runOwned(owner: Scope | null, fn: () => void): void {
  if (owner) pushContext(owner);
  try {
    fn();
  } finally {
    if (owner) popContext();
  }
}

function failContext(ctx: ComponentContext, err: unknown): void {
  ctx.destroyed = null;
  try {
    ctx._isDestroyed = true;
    ctx._handleError(err);
  } finally {
    ctx._isDestroyed = false;
    unmountContext(ctx);
  }
}

function captureSuspenseHydration<T>(view: () => T): unknown {
  const owner = getCurrentContext();
  const hydrateBoundary: HydrateFactory = (
    _values,
    _watch,
    target,
    _inflate,
    _check,
    inflateEach,
    inflateMatch,
    firstNode,
  ) => {
    const markers = findSuspenseMarkers(firstNode ?? target.firstChild);
    const swap = (globalThis as { __purity_swap?: SwapHook }).__purity_swap;
    if (markers && swap?.p?.has(markers.id)) {
      const { id, open, close } = markers;
      const listeners = getListeners(swap);
      let disposed = false;
      runOwned(owner, () => {
        onDispose(() => {
          disposed = true;
          listeners.delete(id);
        });
      });
      listeners.set(id, () => {
        if (disposed || !open.isConnected || !close.isConnected) return;
        const parent = close.parentNode;
        if (!parent || open.parentNode !== parent) return;

        const restoreCache = checkpointHydrationCache();
        const script = primeBoundaryCache(open.ownerDocument, id);

        const childCtx = new ComponentContext();
        runOwned(owner, () => attachToOwner(childCtx, unmountContext));
        const inner = nodesBetween(open, close);
        const prevHook = getSuspenseHydrationHook();
        setSuspenseHydrationHook(captureSuspenseHydration);
        let hydrated = false;
        try {
          let viewRes: unknown;
          pushContext(childCtx);
          enterHydration();
          try {
            viewRes = view();
            hydrated = true;
            inflateBoundaryContent(viewRes, parent, inner, close, inflateEach, inflateMatch);
            hydratePendingCustomElements(parent as ParentNode);
          } finally {
            exitHydration();
            popContext();
          }
          childCtx.nodes = nodesBetween(open, close);
          open.parentNode?.removeChild(open);
          close.parentNode?.removeChild(close);
          if (!hasIsland(childCtx.nodes)) script?.remove();
          childCtx._isMounted = true;
          scheduleMountCallbacks(childCtx);
        } catch (err) {
          restoreCache();
          if (!hydrated) {
            detachNodes(nodesBetween(open, close));
            open.parentNode?.removeChild(open);
            close.parentNode?.removeChild(close);
            script?.remove();
            failContext(childCtx, err);
            return;
          }
          console.error('[Purity] Hydration walk failed; falling back to fresh mount:', err);
          unmountContext(childCtx);
          detachNodes(nodesBetween(open, close));
          const freshCtx = new ComponentContext();
          runOwned(owner, () => attachToOwner(freshCtx, unmountContext));
          try {
            pushContext(freshCtx);
            try {
              insertFreshResult(view(), parent, close, inflateEach, inflateMatch);
            } finally {
              popContext();
            }
            freshCtx.nodes = nodesBetween(open, close);
            open.parentNode?.removeChild(open);
            close.parentNode?.removeChild(close);
            if (!hasIsland(freshCtx.nodes)) script?.remove();
            freshCtx._isMounted = true;
            scheduleMountCallbacks(freshCtx);
          } catch (freshErr) {
            detachNodes(nodesBetween(open, close));
            open.parentNode?.removeChild(open);
            close.parentNode?.removeChild(close);
            script?.remove();
            failContext(freshCtx, freshErr);
          }
        } finally {
          setSuspenseHydrationHook(prevHook);
        }
      });
      return close.nextSibling ?? target;
    }

    if (markers) {
      const restoreCache = checkpointHydrationCache();
      const script = primeBoundaryCache(markers.open.ownerDocument, markers.id);
      if (owner) pushContext(owner);
      enterHydration();
      try {
        const res = view();
        const { open, close } = markers;
        const parent = close.parentNode ?? target;
        inflateBoundaryContent(
          res,
          parent,
          nodesBetween(open, close),
          close,
          inflateEach,
          inflateMatch,
        );
        const nodes = nodesBetween(open, close);
        open.parentNode?.removeChild(open);
        close.parentNode?.removeChild(close);
        if (!hasIsland(nodes)) script?.remove();
        return target;
      } catch (err) {
        restoreCache();
        throw err;
      } finally {
        exitHydration();
        if (owner) popContext();
      }
    }

    if (owner) pushContext(owner);
    enterHydration();
    try {
      const res = view();
      if (isDeferred(res)) {
        inflateDeferred(res, target, false, false, firstNode);
      } else {
        insertFreshResult(res, target, null, inflateEach, inflateMatch);
      }
      return target;
    } finally {
      exitHydration();
      if (owner) popContext();
    }
  };

  return {
    __purity_deferred__: true,
    values: [],
    hydrate: hydrateBoundary,
    create: () => view(),
  };
}

/**
 * Install the incremental `suspense()` hydration hook so `hydrate()` adopts
 * settled streamed boundaries incrementally without blocking shell interactivity.
 */
export function enableStreamingHydration(enabled = true): void {
  setSuspenseHydrationHook(enabled ? captureSuspenseHydration : null);
}

/**
 * Opt-in streaming equivalent of {@link hydrate}: enables incremental
 * `suspense()` boundary hydration before adopting the already-painted shell.
 */
export function hydrateStream(container: Element, component: ComponentFn): MountResult {
  const prev = getSuspenseHydrationHook();
  setSuspenseHydrationHook(captureSuspenseHydration);
  try {
    return hydrate(container, component);
  } finally {
    setSuspenseHydrationHook(prev);
  }
}
