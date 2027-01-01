import {
  addDisposer,
  disposeScope,
  getCurrentComponent,
  getCurrentContext,
  itemSignalInternal,
  popContext,
  pushContext,
  type Scope,
  type ComponentContext,
  type ItemSignal,
  watchEffectInternal,
} from '@purityjs/signals';
import { rowPosition } from './control/position.ts';
import { detachNodes, extractNodes, replaceRoots } from './control/nodes.ts';
import {
  createEachState,
  createRow,
  itemKey,
  listSource,
  resetRows,
  warnDuplicateKey,
} from './control/keys.ts';
import {
  captureHydratingEach,
  captureHydratingMatch,
  captureHydratingSuspense,
  ENABLE_SSR,
  isHydratingPassive,
  setSlotNodesReplaced,
  type SSRHtml,
} from './hooks.ts';
import { ssrControls } from './control/dispatch.ts';
import { getSSRRenderContext } from './ssr/state.ts';

// ---------------------------------------------------------------------------
// State-preserving DOM moves (ADR 0037)
// ---------------------------------------------------------------------------

const hasMoveBefore =
  typeof Element !== 'undefined' &&
  typeof (Element.prototype as { moveBefore?: unknown }).moveBefore === 'function';

type MovableParent = Node & { moveBefore: (node: Node, ref: Node | null) => void };

function moveOrInsert(parent: Node, node: Node, ref: Node | null): void {
  // Called only for existing rows when moveBefore is supported.
  if (node.parentNode === parent) {
    try {
      (parent as MovableParent).moveBefore(node, ref);
      return;
    } catch {
      /* fall through */
    }
  }
  parent.insertBefore(node, ref);
}

// The marker moves with its fragment and remains the live insertion point.
function controlFragment(marker: Comment): DocumentFragment {
  const fragment = document.createDocumentFragment();
  fragment.appendChild(marker);
  return fragment;
}

// ---------------------------------------------------------------------------
// match(sourceFn, cases, fallback?) — reactive pattern matching
// ---------------------------------------------------------------------------

export type MatchView = () => unknown;
export type MatchCases<T extends string | number | boolean> = Partial<Record<`${T}`, MatchView>>;

interface NodeOwner {
  nodes: Node[];
}

export interface MatchState extends NodeOwner {
  prevKey: string | null;
  branch: Scope | null;
}

export interface DeferredMatch<T extends string | number | boolean = string | number | boolean> {
  __purity_deferred_match__: true;
  sourceFn: () => T;
  cases: MatchCases<T>;
  fallback?: MatchView;
}

// Most dynamic roots have just one owner. Nested controls share short
// immutable arrays so a reconciliation can retain the previous owners
// across renderer and disposer callbacks without copying them.
const nodeOwners = new WeakMap<Node, NodeOwner[]>();

function trackOwnedNodes(state: NodeOwner, nodes: Node[]): void {
  let single: NodeOwner[] | undefined;
  for (const node of nodes) {
    const owners = nodeOwners.get(node);
    if (!owners) nodeOwners.set(node, (single ??= [state]));
    else if (!owners.includes(state)) nodeOwners.set(node, [...owners, state]);
  }
}

function untrackOwnedNodes(state: NodeOwner, nodes: Node[]): void {
  for (const node of nodes) {
    const owners = nodeOwners.get(node);
    if (!owners?.includes(state)) continue;
    if (owners.length === 1) nodeOwners.delete(node);
    else
      nodeOwners.set(
        node,
        owners.filter((owner) => owner !== state),
      );
  }
}

/** @internal A spacer replacement always has exactly one old root. */
export function replaceOwnedNode(oldNode: Node, newNode: Node): void {
  const owners = nodeOwners.get(oldNode);
  if (owners) replaceOwnerRange(owners, [oldNode], [newNode]);
}

function replaceOwnedNodes(oldNodes: Node[], newNodes: Node[]): void {
  const affected = new Set<NodeOwner>();
  for (const node of oldNodes) {
    const owners = nodeOwners.get(node);
    if (owners) for (const owner of owners) affected.add(owner);
  }
  if (affected.size) replaceOwnerRange(affected, oldNodes, newNodes);
}

// Lists and conditionals keep their anchor even when their range is empty.
// Slots replace their old roots directly at the first removed node.
function replaceOwnerRange(
  owners: Iterable<NodeOwner>,
  oldNodes: Node[],
  newNodes: Node[],
  marker?: Node,
): void {
  const old = new Set(oldNodes);
  const current = marker && nodeOwners.get(marker);
  for (const owner of owners) {
    if (marker && !current?.includes(owner)) continue;
    const updated = replaceRoots(owner.nodes, old, newNodes, marker);
    if (!updated) continue;
    untrackOwnedNodes(owner, oldNodes);
    owner.nodes = updated;
    trackOwnedNodes(owner, newNodes);
  }
}

function renderBranch(matchState: MatchState, render: () => unknown): unknown {
  const scope: Scope = { disposers: null };
  matchState.branch = scope;
  pushContext(scope);
  try {
    return render();
  } catch (e) {
    matchState.prevKey = null;
    disposeBranch(matchState);
    throw e;
  } finally {
    popContext();
  }
}

function disposeBranch(matchState: MatchState): void {
  const scope = matchState.branch;
  if (scope === null) return;
  matchState.branch = null;
  untrackOwnedNodes(matchState, matchState.nodes);
  disposeScope(scope);
}

function trackView(state: NodeOwner): void {
  trackOwnedNodes(state, state.nodes);
  setSlotNodesReplaced(replaceOwnedNodes);
}

// A delayed branch can finish after its enclosing row has already been
// tracked. Publish its live anchors the same way as a branch replacement.
function setMatchNodes(matchState: MatchState, nodes: Node[], endMarker: Node): void {
  const owners = nodeOwners.get(endMarker);
  if (owners) replaceOwnerRange(owners, matchState.nodes, nodes, endMarker);
  matchState.nodes = nodes;
  if (nodes.length) trackView(matchState);
}

function insertMatchView(
  matchState: MatchState,
  parent: Node,
  endMarker: Node,
  content: unknown,
): void {
  const nodes = content == null ? [] : extractNodes(content as Node | DocumentFragment | string);
  setMatchNodes(matchState, nodes, endMarker);
  if (content == null) return;
  parent.insertBefore(content instanceof Node ? content : nodes[0], endMarker);
}

function renderCase<T extends string | number | boolean>(
  matchState: MatchState,
  parent: Node,
  endMarker: Node,
  key: string,
  cases: MatchCases<T>,
  fallback?: MatchView,
): boolean {
  const view = cases[key as `${T}`] ?? fallback;
  matchState.prevKey = key;
  insertMatchView(matchState, parent, endMarker, view ? renderBranch(matchState, view) : null);
  return !!view;
}

export interface MatchHydrationAdapter<T extends string | number | boolean = any> {
  renderBranch: typeof renderBranch;
  insertMatchView: typeof insertMatchView;
  setMatchNodes: typeof setMatchNodes;
  finish(
    ownerCtx: Scope | null,
    matchState: MatchState,
    endMarker: Node,
    sourceFn: () => T,
    cases: MatchCases<T>,
    fallback?: MatchView,
    adopt?: (key: `${T}`) => boolean,
  ): void;
}

const matchHydrationAdapter: MatchHydrationAdapter = {
  renderBranch,
  insertMatchView,
  setMatchNodes,
  finish(ownerCtx, matchState, endMarker, sourceFn, cases, fallback, adopt) {
    watchEffectInternal(() => {
      if (adopt) {
        if (!adopt(String(sourceFn()) as `${any}`)) return;
        adopt = undefined;
      }
      // Adoption, branch teardown and rendering may each change the selector.
      if (String(sourceFn()) === matchState.prevKey) return;
      const parent = endMarker.parentNode;
      if (!parent) return;
      for (let runs = 0; runs <= 100; runs++) {
        detachNodes(matchState.nodes);
        disposeBranch(matchState);
        const key = String(sourceFn());
        if (!renderCase(matchState, parent, endMarker, key, cases, fallback)) return;
        if (String(sourceFn()) === key) return;
      }
      console.error('[Purity] match() selector did not settle.');
    });
    if (!ownerCtx) return;
    const component = getCurrentComponent();
    addDisposer(() => {
      if (removeOwnedNodesOnDispose(component, endMarker)) {
        detachNodes(matchState.nodes);
        (endMarker as ChildNode).remove();
      }
      disposeBranch(matchState);
      matchState.nodes = [];
    });
  },
};

/**
 * Reactive pattern matching. Renders different content based on a signal value.
 *
 * Typed as `DocumentFragment` like `html`: during SSR or hydration the value is
 * an internal handle consumed by the root hydrator or a template interpolation.
 */
export function match<T extends string | number | boolean>(
  sourceFn: () => T,
  cases: MatchCases<T>,
  fallback?: MatchView,
): DocumentFragment;
export function match<T extends string | number | boolean>(
  sourceFn: () => T,
  cases: MatchCases<T>,
  fallback?: MatchView,
): DocumentFragment | DeferredMatch<T> | SSRHtml {
  if (isHydratingPassive() && captureHydratingMatch) {
    return captureHydratingMatch(
      sourceFn,
      cases,
      fallback,
      matchHydrationAdapter as unknown as never,
    ) as DeferredMatch<T>;
  }

  if (ENABLE_SSR && getSSRRenderContext()) {
    return ssrControls.match(sourceFn, cases, fallback);
  }

  const endMarker = document.createComment('m');
  const fragment = controlFragment(endMarker);

  const matchState: MatchState = { nodes: [], prevKey: null, branch: null };

  // Initial view creation runs outside the watcher so its reads are not
  // dependencies of the branch selector.
  if (!renderCase(matchState, fragment, endMarker, String(sourceFn()), cases, fallback)) {
    matchState.prevKey = null;
  }
  matchHydrationAdapter.finish(
    getCurrentContext(),
    matchState,
    endMarker,
    sourceFn,
    cases,
    fallback,
  );
  return fragment;
}

/**
 * Conditional rendering. Shorthand for boolean `match()`. Typed like `match()`.
 */
export function when(
  conditionFn: () => boolean,
  thenFn: MatchView,
  elseFn?: MatchView,
): DocumentFragment;
export function when(
  conditionFn: () => boolean,
  thenFn: MatchView,
  elseFn?: MatchView,
): DocumentFragment | SSRHtml {
  if (ENABLE_SSR && getSSRRenderContext()) {
    return ssrControls.when(conditionFn, thenFn, elseFn);
  }
  return match(conditionFn, { true: thenFn, false: elseFn }) as DocumentFragment;
}

// ---------------------------------------------------------------------------
// LIS (Longest Increasing Subsequence) — O(n log n) minimal DOM moves
// ---------------------------------------------------------------------------

// Mark retained rows that can stay in place. A zero is a fresh row.
function markLIS(arr: number[]): void {
  const len = arr.length;
  const tails: number[] = [];
  const predecessor: number[] = new Array(len);

  for (let i = 0; i < len; i++) {
    const val = arr[i];
    if (!val) continue;

    // Reused indices are unique. Extend the sequence directly in the common
    // increasing case, otherwise find the tail to replace.
    let hi = tails.length;
    let lo = hi && val > arr[tails[hi - 1]] ? hi : 0;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[tails[mid]] < val) lo = mid + 1;
      else hi = mid;
    }

    predecessor[i] = lo ? tails[lo - 1] : -1;
    tails[lo] = i;
  }

  // The reverse DOM walk only needs to know which entries stayed.
  for (let k = tails[tails.length - 1]; k >= 0; k = predecessor[k]) arr[k] = -1;
}

// ---------------------------------------------------------------------------
// each(listAccessor, mapFn, keyFn?) — keyed/unkeyed list rendering
// (Virtual windowing lives in `@purityjs/core/virtual` as `virtualEach`.)
// ---------------------------------------------------------------------------

/** @internal */
export interface EachEntry<T = unknown> extends Scope, KeyedEntry {
  data?: ItemSignal<T>;
  /** Current position (SV2-008); `p` is its signal, created on first read. */
  i?: number;
  p?: ItemSignal<number>;
  /** Non-zero when nodes are registered in `nodeOwners` (CQ-05 slice 2). */
  t?: 1;
}

/** Each row renderer: `item` is reactive, `index` is the creation index, `position` the current one. */
export type EachMapFn<T, R = Node | DocumentFragment | string> = (
  item: () => T,
  index: number,
  position: () => number,
) => R;

/** @internal */
export function trackEntry<T>(entry: EachEntry<T>): void {
  entry.t = 1;
  trackView(entry);
}

/** @internal */
export function disposeEntry<T>(entry: EachEntry<T>): void {
  if (entry.t) untrackOwnedNodes(entry, entry.nodes);
  disposeScope(entry);
}

/** @internal */
export interface KeyedEntry {
  nodes: Node[];
  /** @internal One-based DOM order, independent of virtual indices. Zero until committed. */
  _o: number;
}

/** @internal */
export interface RowOps<T, E extends KeyedEntry> {
  create(item: T, index: number): E;
  update(entry: E, item: T, index: number): void;
  release(entry: E): void;
  api?: string;
}

/** @internal */
export function eachRowOps<T>(mapFn: EachMapFn<T>, direct?: 1 | 2): RowOps<T, EachEntry<T>> {
  // Only the strict window compiler passes a direct record. A retained
  // key then always denotes the same object, even after filtering.
  const render = mapFn as (
    data: T | ItemSignal<T>,
    index: number,
    position?: () => number,
  ) => ReturnType<EachMapFn<T>>;
  return {
    create(item, index) {
      const entry = createRow(direct ? undefined : itemSignalInternal(item), index);
      pushContext(entry);
      let content: Node | DocumentFragment | string;
      try {
        try {
          content = render(
            entry.data || item,
            index,
            direct === 1 ? undefined : rowPosition(entry),
          );
        } finally {
          popContext();
        }
      } catch (error) {
        disposeScope(entry);
        throw error;
      }
      if (content instanceof Element) {
        entry.nodes[0] = content;
      } else {
        entry.nodes = extractNodes(content);
        trackEntry(entry);
      }
      return entry;
    },
    update(entry, item, index) {
      entry.data?.(item);
      entry.i = index;
      entry.p?.(index);
    },
    release: disposeEntry,
  };
}

// A foreign node can replace a middle row without changing the length.
// Check the complete sibling chain without allocating a NodeList.
function clearRows(entries: KeyedEntry[], marker: Node): boolean {
  if (entries.length <= 32) return false;
  const parent = entries[0].nodes[0]?.parentNode;
  if (!parent || marker.nextSibling) return false;
  let next = parent.firstChild;
  for (const { nodes } of entries) {
    for (const node of nodes) {
      if (node !== next) return false;
      next = next.nextSibling;
    }
  }
  if (next === marker) parent.replaceChildren(marker);
  else if (!next && !marker.parentNode) parent.replaceChildren();
  else return false;
  return true;
}

function releaseRows<E extends KeyedEntry>(
  entries: E[],
  release: (entry: E) => void,
  detach: boolean,
  marker: Node,
  clear?: typeof clearRows,
): void {
  if (detach && clear?.(entries, marker)) detach = false;
  for (const entry of entries) {
    if (detach) detachNodes(entry.nodes);
    release(entry);
  }
}

/** @internal */
export interface EachState<T, E extends KeyedEntry = EachEntry<T>> {
  keyToEntry: Map<unknown, E>;
  /** DOM order is independent of the insertion order of the key index. */
  entries: E[];
  keys: unknown[];
  initialOwner?: ComponentContext | null;
  clear?: typeof clearRows;
}

/** @internal */
function ownedEntryNodes(entries: KeyedEntry[]): Node[] {
  return entries.flatMap((entry) => entry.nodes);
}

/** @internal */
export function reconcileEach<T, E extends KeyedEntry>(
  eachState: EachState<T, E>,
  items: T[],
  parent: Node,
  endMarker: Node,
  getKey: (item: T, index: number) => unknown,
  ops: RowOps<T, E>,
): void {
  const len = items.length;
  const prevKeys = eachState.keys;
  // Avoid an O(n) key allocation for data-only updates. On the first
  // difference, continue with the prefix already proved equal.
  let keys = len === prevKeys.length ? prevKeys : new Array<unknown>(len);
  for (let i = 0; i < len; i++) {
    const key = getKey(items[i], i);
    if (keys === prevKeys) {
      if (key === prevKeys[i]) continue;
      keys = prevKeys.slice();
    }
    keys[i] = key;
  }
  // Same keys in the same order: no row is created, removed or moved, so the
  // owner node lists stay valid and need no rewrite (CQ-02).
  if (keys === prevKeys) {
    for (let i = 0; i < len; i++) ops.update(eachState.entries[i], items[i], i);
    return;
  }
  const containers = nodeOwners.get(endMarker);
  const oldNodes = containers && ownedEntryNodes(eachState.entries);
  // A component snapshots fragment roots during mount. Once the list changes,
  // its marker and disposer own the rows. Keep static siblings and never
  // mutate the original array used for rollback during insertion.
  for (let ctx = eachState.initialOwner; ctx; ctx = ctx.parent) {
    if (!ctx.nodes?.includes(endMarker)) continue;
    const roots = new Set(oldNodes ?? ownedEntryNodes(eachState.entries));
    ctx.nodes = ctx.nodes.filter((node) => !roots.has(node));
  }
  eachState.initialOwner = null;
  reconcileKeys(eachState, items, keys, parent, endMarker, ops);
  if (containers && oldNodes)
    replaceOwnerRange(containers, oldNodes, ownedEntryNodes(eachState.entries), endMarker);
}

function appendRow(fragment: DocumentFragment, { nodes }: KeyedEntry): void {
  for (const node of nodes) fragment.appendChild(node);
}

function reconcileKeys<T, E extends KeyedEntry>(
  eachState: EachState<T, E>,
  items: T[],
  keys: unknown[],
  parent: Node,
  endMarker: Node,
  ops: RowOps<T, E>,
): void {
  const len = items.length;
  const { keyToEntry, entries: previous, keys: prevKeys } = eachState;
  const prevLen = previous.length;
  const entries = new Array<E>(len);
  const sources: number[] = [];
  let maxOld = 0;
  let moved = false;
  const initial = prevLen ? null : document.createDocumentFragment();
  let newLen = 0;
  let created = 0;

  // Keep the index across updates. A positive position is an old row, its
  // negative marks a retained row, and zero marks a newly created row.
  // This also detects duplicates without allocating a second key map.
  try {
    for (let i = 0; i < len; i++) {
      const key = keys[i];
      // A row can line up with either end after an insertion or deletion.
      // Check the bounds explicitly because undefined is a valid key.
      const pos = i < prevLen && key === prevKeys[i] ? i : i + prevLen - len;
      let entry = pos >= 0 && key === prevKeys[pos] ? previous[pos] : keyToEntry.get(key);
      if (entry) {
        if (entry._o <= 0) {
          warnDuplicateKey(key, i, ops.api);
          continue;
        }
        if (entry._o < maxOld) moved = true;
        else maxOld = entry._o;
        entry._o = -entry._o;
      } else {
        entry = ops.create(items[i], i);
        keyToEntry.set(key, entry);
        created++;
      }
      // Input positions match the compacted indices until the first duplicate.
      if (i !== newLen) {
        keys[newLen] = key;
        sources.push(i);
      }
      entries[newLen++] = entry;
      if (initial) appendRow(initial, entry);
    }
    // Run retained setters only after all new rows were created successfully.
    const prefix = newLen - sources.length;
    if (created < newLen)
      for (let j = 0; j < newLen; j++) {
        const i = j < prefix ? j : sources[j - prefix];
        if (entries[j]._o) ops.update(entries[j], items[i], i);
      }
  } catch (error) {
    for (let j = 0; j < newLen; j++) {
      const entry = entries[j];
      if (entry._o) entry._o = -entry._o;
      else {
        keyToEntry.delete(keys[j]);
        ops.release(entry);
      }
    }
    throw error;
  }

  keys.length = entries.length = newLen;
  eachState.entries = entries;
  eachState.keys = keys;
  if (created === newLen) {
    if (prevLen) {
      if (!newLen) keyToEntry.clear();
      else for (const key of prevKeys) keyToEntry.delete(key);
      releaseRows(previous, ops.release, true, endMarker, eachState.clear);
    }
    if (!newLen) return;
    const frag = initial ?? document.createDocumentFragment();
    let order = 0;
    for (const entry of entries) {
      entry._o = ++order;
      if (!initial) appendRow(frag, entry);
    }
    parent.insertBefore(frag, endMarker);
    return;
  }

  // The first and last mismatches bound both removals and moves.
  let start = 0;
  let end = newLen;
  let oldEnd = prevLen;
  while (start < end && entries[start] === previous[start]) start++;
  while (end > start && oldEnd > start && entries[end - 1] === previous[oldEnd - 1]) {
    end--;
    oldEnd--;
  }
  for (let i = start; i < oldEnd; i++) {
    const entry = previous[i];
    if (entry._o > 0) {
      keyToEntry.delete(prevKeys[i]);
      detachNodes(entry.nodes);
      ops.release(entry);
    }
  }
  // Input offsets are no longer needed. Only keep old positions for
  // rows in the changed window, then restore the committed order.
  sources.length = 0;
  for (let i = 0; i < newLen; i++) {
    const entry = entries[i];
    // Subtract from zero to keep fresh rows at +0 in this integer array.
    if (i >= start && i < end) sources.push(0 - entry._o);
    entry._o = i + 1;
  }
  if (!moved && !created) return;
  if (moved) markLIS(sources);
  // Find the first live anchor after removals. A retained row may be empty.
  let nextSibling: Node = endMarker;
  for (let i = end; i < newLen; i++) {
    if (entries[i].nodes.length) {
      nextSibling = entries[i].nodes[0];
      break;
    }
  }
  let batch: DocumentFragment | null = null;

  // Walk the window backwards. LIS rows stay; existing rows move with
  // moveBefore where available; new rows and the fallback batch into one
  // fragment per run.
  for (let j = sources.length - 1; j >= 0; j--) {
    const nodes = entries[start + j].nodes;
    const move = moved && sources[j] > 0;
    if (!sources[j] || (move && !hasMoveBefore)) {
      if (!nodes.length) continue;
      batch ??= document.createDocumentFragment();
      for (let k = nodes.length - 1; k >= 0; k--) batch.insertBefore(nodes[k], batch.firstChild);
    } else {
      if (batch) {
        // A moved row belongs before the run we just inserted.
        const first = batch.firstChild!;
        parent.insertBefore(batch, nextSibling);
        nextSibling = first;
        batch = null;
      }
      if (move) for (const node of nodes) moveOrInsert(parent, node, nextSibling);
      // Retained empty rows separate insertion runs without adding an anchor.
      nextSibling = nodes[0] ?? nextSibling;
    }
  }
  if (batch) parent.insertBefore(batch, nextSibling);
}

/** @internal */
function removeOwnedNodesOnDispose(component: ComponentContext | null, marker: Node): boolean {
  if (!component?._isDestroyed) return marker.parentNode === null;
  if (component.nodes !== null) return false;
  let owner: ComponentContext | null | undefined = component;
  while (owner && owner._rootContainer == null) owner = owner.parent;
  return marker.parentNode === null || marker.parentNode === owner?._rootContainer;
}

export function registerEachAutoDispose<T, E extends KeyedEntry>(
  eachState: EachState<T, E>,
  endMarker: Node,
  release: (entry: E) => void,
  removeExtras?: () => void,
): void {
  const owner = getCurrentContext();
  if (!owner) return;
  const component = getCurrentComponent();
  // A manually stopped watch can leave its DOM in place before unmount.
  // Only delegate the snapshot to lists that live as long as the component.
  if (owner === component && eachState.entries.length) eachState.initialOwner = component;
  // The effects register their own stop handles before this row cleanup.
  addDisposer(() => {
    const remove = removeOwnedNodesOnDispose(component, endMarker);
    releaseRows(eachState.entries, release, remove, endMarker, eachState.clear);
    if (remove) {
      removeExtras?.();
      (endMarker as ChildNode).remove();
    }
    resetRows(eachState);
  });
}

export interface DeferredEach<T = unknown> {
  __purity_deferred_each__: true;
  listAccessor: (() => T[]) | T[];
  mapFn: EachMapFn<T>;
  keyFn?: (item: T, index: number) => unknown;
}

export interface EachHydrationAdapter<T = any> {
  bind?: BindRows;
  warnDuplicateKey: typeof warnDuplicateKey;
  track(entry: EachEntry<T>): void;
  release(entry: EachEntry<T>): void;
  finish(
    eachState: EachState<T>,
    getList: () => T[],
    mapFn: EachMapFn<T>,
    getKey: (item: T, index: number) => unknown,
    parent: Node,
    endMarker: Node,
  ): void;
}

/** @internal AOT installs one list-owned effect after the row map is live. */
type BindRows = (lookup: (key: unknown) => Node | undefined) => void;

function watchRows<T, E extends KeyedEntry>(
  state: EachState<T, E>,
  getList: () => T[],
  getKey: (item: T, index: number) => unknown,
  endMarker: Node,
  ops: RowOps<T, E>,
  bind?: BindRows,
): void {
  // Only ordinary lists can own the whole parent. Windows have spacers.
  state.clear = clearRows;
  watchEffectInternal(() => {
    const items = getList() || [];
    const parent = endMarker.parentNode;
    if (parent) reconcileEach(state, items, parent, endMarker, getKey, ops);
  });
  registerEachAutoDispose(state, endMarker, ops.release);
  bind?.((key) => state.keyToEntry.get(key)?.nodes[0]);
}

export const defaultEachHydrationAdapter: EachHydrationAdapter = {
  warnDuplicateKey,
  track: trackEntry,
  release: disposeEntry,
  finish(eachState, getList, mapFn, getKey, _parent, endMarker) {
    watchRows(eachState, getList, getKey, endMarker, eachRowOps(mapFn), this.bind);
  },
};

/**
 * Reactive list rendering. Reuses DOM via per-item signals + LIS reorder.
 * For virtualized viewport windowing of massive lists, use `virtualEach` from `@purityjs/core/virtual`.
 * Typed as `DocumentFragment` like `html` (see `match()`).
 */
export function each<T>(
  listAccessor: (() => readonly T[]) | readonly T[],
  mapFn: EachMapFn<T, Node | DocumentFragment | string | SSRHtml>,
  keyFn?: (item: T, index: number) => unknown,
): DocumentFragment;
export function each<T>(
  listAccessor: (() => readonly T[]) | readonly T[],
  mapFn: EachMapFn<T, Node | DocumentFragment | string | SSRHtml>,
  keyFn?: (item: T, index: number) => unknown,
  bind?: BindRows,
): DocumentFragment | DeferredEach<T> | SSRHtml {
  return renderEach(listAccessor, mapFn, keyFn, defaultEachHydrationAdapter, bind);
}

/** @internal Regular and windowed lists share the same render and adoption entry. */
export function renderEach<T>(
  listAccessor: (() => readonly T[]) | readonly T[],
  mapFn: EachMapFn<T, Node | DocumentFragment | string | SSRHtml>,
  keyFn: ((item: T, index: number) => unknown) | undefined,
  adapter: EachHydrationAdapter,
  bind?: BindRows,
): DocumentFragment | DeferredEach<T> | SSRHtml {
  if (bind) adapter = { ...adapter, bind };
  if (isHydratingPassive() && captureHydratingEach) {
    return captureHydratingEach(
      listAccessor as (() => T[]) | T[],
      mapFn as EachMapFn<T>,
      keyFn,
      adapter,
    ) as DeferredEach<T>;
  }

  if (ENABLE_SSR && getSSRRenderContext()) {
    return ssrControls.each(listAccessor as (() => T[]) | T[], mapFn, keyFn);
  }

  const endMarker = document.createComment('e');
  const fragment = controlFragment(endMarker);

  adapter.finish(
    createEachState(),
    listSource(listAccessor),
    mapFn as EachMapFn<T>,
    keyFn ?? itemKey,
    fragment,
    endMarker,
  );
  return fragment;
}

// ---------------------------------------------------------------------------
// list() — fastest possible single-element list rendering
// ---------------------------------------------------------------------------

export interface ListOptions<T> {
  text?: (item: T, index: number) => string;
  class?: (item: T, index: number) => string;
  style?: (item: T, index: number) => string;
  attrs?: Record<string, (item: T, index: number) => string>;
  events?: Record<string, (item: T, index: number) => (e: Event) => void>;
  key?: (item: T, index: number) => unknown;
}

type ListTextFn<T> = (item: T, index: number) => string;

interface ListEntry extends KeyedEntry {
  nodes: [Element];
  textNode: Text | null;
  boundEvents: Map<string, EventListener> | null;
}

function clearListEvents(entry: ListEntry): void {
  const events = entry.boundEvents;
  if (!events) return;
  for (const [k, h] of events) entry.nodes[0].removeEventListener(k, h);
  events.clear();
}

export function list<T>(
  tag: string,
  listAccessor: (() => T[]) | T[],
  textOrOptions: ListTextFn<T> | ListOptions<T>,
  keyFnOrNothing?: (item: T, index: number) => unknown,
): DocumentFragment;
export function list<T>(
  tag: string,
  listAccessor: (() => T[]) | T[],
  textOrOptions: ListTextFn<T> | ListOptions<T>,
  keyFnOrNothing?: (item: T, index: number) => unknown,
  bind?: BindRows,
): DocumentFragment {
  const endMarker = document.createComment('l');
  const fragment = controlFragment(endMarker);
  // Equal attribute assignments can still notify a custom element.
  const custom = tag.includes('-');

  const {
    text: getText,
    class: getClass,
    style: getStyle,
    attrs: getAttrs,
    events: getEvents,
    key: getKey,
  }: ListOptions<T> = typeof textOrOptions === 'function'
    ? { text: textOrOptions, key: keyFnOrNothing }
    : textOrOptions;

  const safeCall = <R>(
    fn: (item: T, index: number) => R,
    item: T,
    index: number,
    label: string,
    key: string,
  ): R | undefined => {
    try {
      return fn(item, index);
    } catch (err) {
      console.error(`[Purity] list() ${label}[${key}] threw for row ${index}:`, err);
      return undefined;
    }
  };

  const createEntry = (item: T, index: number): ListEntry => {
    const el = document.createElement(tag);
    let textNode: Text | null = null;

    if (getText) {
      textNode = document.createTextNode(getText(item, index));
      el.appendChild(textNode);
    }
    const entry: ListEntry = { nodes: [el], textNode, boundEvents: null, _o: 0 };
    applyEntry(entry, item, index, true);
    return entry;
  };

  const applyEntry = (entry: ListEntry, item: T, index: number, initial = false): void => {
    const node = entry.nodes[0];
    if (!initial && getText && entry.textNode) {
      const text = getText(item, index);
      if (entry.textNode.data !== text) entry.textNode.data = text;
    }
    if (getClass) {
      const next = getClass(item, index);
      // Read the live attribute so external edits and a missing class=""
      // are repaired without rewriting every unchanged native row.
      if (initial || custom || node.getAttribute('class') !== next) node.className = next;
    }
    if (getStyle) {
      const style = (node as HTMLElement).style;
      const next = getStyle(item, index);
      // Match both the literal attribute and the parsed declaration. A CSS
      // function such as url() may need resolving against a new base URL.
      if (
        initial ||
        custom ||
        node.getAttribute('style') !== next ||
        style.cssText !== next ||
        next.includes('(')
      )
        style.cssText = next;
    }
    if (getAttrs) {
      for (const [k, fn] of Object.entries(getAttrs)) {
        const v = safeCall(fn, item, index, 'getAttrs', k);
        if (v != null) node.setAttribute(k, v);
        else if (!initial) node.removeAttribute(k);
      }
    }
    if (getEvents) {
      clearListEvents(entry);
      const next = (entry.boundEvents ??= new Map<string, EventListener>());
      for (const [k, fn] of Object.entries(getEvents)) {
        const handler = safeCall(fn, item, index, 'getEvents', k);
        if (typeof handler === 'function') {
          node.addEventListener(k, handler);
          next.set(k, handler);
        }
      }
    }
  };

  watchRows<T, ListEntry>(
    createEachState(),
    listSource(listAccessor),
    getKey ?? itemKey,
    endMarker,
    {
      create: createEntry,
      update: applyEntry,
      release: clearListEvents,
      api: 'list()',
    },
    bind,
  );

  return fragment;
}

// ---------------------------------------------------------------------------
// suspense(view, fallback) — error-isolating render boundary
// ---------------------------------------------------------------------------

export type SuspenseErrorPhase = 'view' | 'fallback' | 'timeout';

export interface SuspenseErrorInfo {
  boundaryId: number;
  phase: SuspenseErrorPhase;
}

export interface SuspenseOptions {
  timeout?: number;
  onError?: (error: unknown, info: SuspenseErrorInfo) => void;
}

export function suspense<T>(
  view: () => T,
  fallback: () => T,
  options?: SuspenseOptions,
): T | SSRHtml {
  if (ENABLE_SSR && getSSRRenderContext()) return ssrControls.suspense(view, fallback, options);
  if (isHydratingPassive() && captureHydratingSuspense) {
    return captureHydratingSuspense(view) as T;
  }
  return view();
}
