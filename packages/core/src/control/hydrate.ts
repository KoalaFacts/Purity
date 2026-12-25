// ---------------------------------------------------------------------------
// Control-Flow Hydration Adoption (each / virtualEach / match / when)
//
// Loaded only when DOM hydration is active (via `hydrate()` or `./runtime`),
// keeping CSR bundles 100% free of SSR marker parsers (`parseSSRRows`,
// `parseSSRMatchBoundary`) and keeping non-control hydration bundles 100%
// free of `control.ts` (`lis`, `reconcileEach`, `list`).
// ---------------------------------------------------------------------------

import {
  getCurrentContext,
  itemSignalInternal,
  popContext,
  pushContext,
  untracked,
} from '@purityjs/signals';
import { captureHydrationCache } from '../ssr/hydration-cache.ts';
import type {
  EachEntry,
  EachHydrationAdapter,
  EachMapFn,
  EachState,
  MatchCases,
  MatchHydrationAdapter,
  MatchState,
  MatchView,
} from '../control.ts';
import { setEachHydrationHook, setMatchHydrationHook } from '../hooks.ts';
import { rowPosition } from './position.ts';
import { detachNodes, extractNodes } from './nodes.ts';
import {
  inflateControl,
  inflateDeferred,
  isDeferred,
  HydrationRangeMismatch,
  withHydration,
} from '../runtime/hydrate-runtime.ts';

// Control renderers can return another control without a template slot.
function isControl(value: unknown): boolean {
  const inflate = (value as { inflate?: unknown } | null)?.inflate;
  return inflate === inflateDeferredMatch || inflate === inflateDeferredEach;
}

function decodeRowKey(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// Keep only the last server range for a serialized key. An earlier duplicate
// must be discarded along with the outer markers, even if the client adopts
// the later range. Inner lists keep their own row boundaries for their walker.
function parseSSRRows(nodes: Node[]): Map<string, Node[]> {
  const rows = new Map<string, Node[]>();
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i] as ChildNode;
    node.remove();
    if (node.nodeType !== 8 || !(node as Comment).data.startsWith('er:')) continue;
    const key = decodeRowKey((node as Comment).data.slice(3));
    const start = i + 1;
    let depth = 1;
    while (++i < nodes.length) {
      if (nodes[i].nodeType !== 8) continue;
      const marker = (nodes[i] as Comment).data;
      if (marker.startsWith('er:')) depth++;
      else if (marker === '/er' && !--depth) break;
    }
    const row = nodes.slice(start, i);
    if (depth) detachNodes(row);
    else {
      (nodes[i] as ChildNode).remove();
      const previous = rows.get(key);
      if (previous) detachNodes(previous);
      rows.set(key, row);
    }
  }
  return rows;
}

export interface CapturedDeferredEach<T = unknown> {
  __purity_deferred_each__: true;
  listAccessor: (() => T[]) | T[];
  mapFn: EachMapFn<T>;
  keyFn?: (item: T, index: number) => unknown;
  adapter: EachHydrationAdapter<T>;
}

export function inflateDeferredEach<T>(
  deferred: CapturedDeferredEach<T>,
  contNodes: Node[],
  closeMarker: Node,
): void {
  const parent = closeMarker.parentNode;
  /* v8 ignore next */
  if (!parent) return;

  const { listAccessor, mapFn, keyFn, adapter } = deferred;
  const getList =
    typeof listAccessor === 'function' ? (listAccessor as () => T[]) : () => listAccessor;
  const getKey = keyFn ?? ((item: T, _i: number) => item as unknown);

  const endMarker = parent.insertBefore(document.createComment('e'), closeMarker);

  const ssrByKey = parseSSRRows(contNodes);

  const ownerCtx = getCurrentContext();
  const items = getList() || [];
  const eachState: EachState<T> = { keyToEntry: new Map(), keys: [], entries: [] };

  try {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const key = getKey(item, i);
      if (eachState.keyToEntry.has(key)) {
        adapter.warnDuplicateKey(key, i);
        continue;
      }

      const serialized = String(key);
      const ssrRow = ssrByKey.get(serialized);
      if (ssrRow) ssrByKey.delete(serialized);
      const data = itemSignalInternal(item);
      const entry: EachEntry<T> = {
        nodes: [],
        data,
        disposers: null,
        i,
        _o: eachState.entries.length + 1,
      };
      eachState.entries.push(entry);
      eachState.keyToEntry.set(key, entry);
      eachState.keys.push(key);
      pushContext(entry);
      try {
        // Rows added during loading have no server nodes to adopt. Render
        // their controls live instead of capturing handles for a walker.
        const content = withHydration(() => mapFn(data, i, rowPosition(entry)), !!ssrRow?.length);
        const template = isDeferred(content);
        let nodes: Node[];
        if (template || isControl(content)) {
          const frag = document.createDocumentFragment();
          if (ssrRow) for (const node of ssrRow) frag.appendChild(node);
          if (template) inflateDeferred(content, frag, false, !ssrRow);
          else {
            const close = frag.appendChild(document.createComment(''));
            inflateControl(content, ssrRow ?? [], close);
            close.remove();
          }
          nodes = Array.from(frag.childNodes);
          parent.insertBefore(frag, endMarker);
        } else {
          if (ssrRow) detachNodes(ssrRow);
          nodes = extractNodes(content as Node | DocumentFragment | string);
          parent.insertBefore(content instanceof Node ? content : nodes[0], endMarker);
        }

        entry.nodes = nodes;
        adapter.track(entry);
      } finally {
        popContext();
      }
    }

    ssrByKey.forEach(detachNodes);

    adapter.finish(ownerCtx, eachState, getList, mapFn, getKey, parent, endMarker);
  } catch (error) {
    for (const entry of eachState.entries) adapter.release(entry);
    eachState.entries.length = 0;
    eachState.keyToEntry.clear();
    eachState.keys = [];
    throw error;
  }
}

function parseSSRMatchBoundary(nodes: Node[]) {
  let start = 0;
  let depth = 0;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.nodeType !== 8) continue;
    const data = (node as Comment).data;
    if (data === 'm' || data.startsWith('m:')) {
      if (depth++ === 0) start = i;
    } else if (data === '/m' && depth > 0 && --depth === 0) {
      const open = nodes[start] as Comment;
      return {
        open,
        close: node,
        key: decodeRowKey(open.data.slice(2)),
        inner: nodes.slice(start + 1, i),
      };
    }
  }
  return { inner: nodes };
}

export interface CapturedDeferredMatch<
  T extends string | number | boolean = string | number | boolean,
> {
  __purity_deferred_match__: true;
  sourceFn: () => T;
  cases: MatchCases<T>;
  fallback?: MatchView;
  adapter: MatchHydrationAdapter<T>;
  /** A client route can still be importing the already rendered branch. */
  pending?: () => boolean;
}

export function inflateDeferredMatch<T extends string | number | boolean>(
  deferred: CapturedDeferredMatch<T>,
  contNodes: Node[],
  closeMarker: Node | null,
): void {
  const parent = closeMarker ? closeMarker.parentNode : contNodes[0]?.parentNode;
  /* v8 ignore next */
  if (!parent) return;

  const { sourceFn, cases, fallback, adapter } = deferred;
  const { open, close, key: serverKey, inner } = parseSSRMatchBoundary(contNodes);
  // The root may also contain resource scripts and streamed chunks outside
  // the match. Keep its original closing marker as the live anchor.
  const endMarker = close ?? parent.insertBefore(document.createComment('m'), closeMarker);
  const resume = deferred.pending && serverKey === 'true' ? captureHydrationCache() : null;
  // An enclosing row snapshots the opening comment too while we wait.
  const matchState: MatchState = {
    nodes: resume && open ? [open, ...inner] : inner,
    prevKey: null,
    branch: null,
  };
  const adopt = (key: `${T}`): boolean => {
    if (resume && deferred.pending!()) return false;
    // The enclosing row may have moved from a fragment to the live DOM.
    const host = endMarker.parentNode;
    if (!host || (open && open.parentNode !== host)) return false;
    const view = cases[key] ?? fallback;
    if (open && serverKey === key && inner.length && (view || !closeMarker)) {
      matchState.prevKey = key;
      if (view) {
        const bind = () =>
          adapter.renderBranch(matchState, () => {
            const content = withHydration(view);
            if (!matchState.branch || endMarker.parentNode !== host) return;
            // A route can return a control directly, without a template slot
            // to dispatch its captured handle. Keep it under this branch.
            if (isDeferred(content)) {
              // A fragment round trip loses focus and reconnects custom elements.
              inflateDeferred(content, host, false, false, open.nextSibling, endMarker);
            } else if (isControl(content)) {
              inflateControl(content, inner, endMarker);
            } else {
              detachNodes(inner);
              adapter.insertMatchView(matchState, host, endMarker, content);
              return;
            }
            const nodes: Node[] = [];
            for (let n = open.nextSibling; n && n !== endMarker; n = n.nextSibling) nodes.push(n);
            adapter.setMatchNodes(matchState, nodes, endMarker);
          });
        try {
          untracked(() => (resume ? resume(bind) : bind()));
        } catch (error) {
          // renderBranch released the partial owner. Reconcile only this range.
          if (!(error instanceof HydrationRangeMismatch)) throw error;
        }
      }
    }
    open?.remove();
    return true;
  };
  adapter.finish(getCurrentContext(), matchState, endMarker, sourceFn, cases, fallback, adopt);
}

/** @internal Install control-flow hydration hooks (`each` / `virtualEach` / `match` / `when`). */
export function installControlHydration(): void {
  setMatchHydrationHook(
    <T extends string | number | boolean>(
      sourceFn: () => T,
      cases: MatchCases<T>,
      fallback?: MatchView,
      adapter?: unknown,
    ) => {
      return {
        __purity_deferred_match__: true,
        inflate: inflateDeferredMatch,
        renderFresh: (view: MatchView) => withHydration(view, false),
        sourceFn,
        cases,
        fallback,
        adapter: adapter as MatchHydrationAdapter<T>,
      };
    },
  );
  setEachHydrationHook(
    <T>(
      listAccessor: (() => T[]) | T[],
      mapFn: EachMapFn<T>,
      keyFn?: (item: T, index: number) => unknown,
      adapter?: unknown,
    ) => {
      return {
        __purity_deferred_each__: true,
        inflate: inflateDeferredEach,
        listAccessor,
        mapFn,
        keyFn,
        adapter: adapter as EachHydrationAdapter<T>,
      };
    },
  );
}
