// ---------------------------------------------------------------------------
// Purity Virtualized List Rendering (`@purityjs/core/virtual`)
//
// Extracted from `each()` so standard list rendering pays 0 bytes for Fenwick
// height-index trees, ResizeObserver row tracking, and spacer management.
// ---------------------------------------------------------------------------

import {
  addDisposer,
  getCurrentContext,
  state,
  type StateAccessor,
  watchEffectInternal,
} from '@purityjs/signals';
import {
  type DeferredEach,
  type EachEntry,
  type EachMapFn,
  type EachHydrationAdapter,
  disposeEntry,
  eachRowOps,
  type EachState,
  type RowOps,
  reconcileEach,
  registerEachAutoDispose,
  renderEach,
  replaceOwnedNodes,
  trackEntry,
} from './control.ts';
import { warnDuplicateKey } from './control/keys.ts';
import type { SSRHtml } from './hooks.ts';

interface EachWindowRange {
  start: number;
  end: number;
}

const EACH_WINDOW_INITIAL_ROWS = 40;
const EACH_WINDOW_OVERSCAN = 8;
const EACH_WINDOW_ESTIMATED_ROW_HEIGHT = 32;

interface EachWindowSpacers {
  top: HTMLElement;
  bottom: HTMLElement;
}

type EachScrollViewport = HTMLElement | Window;

/** Uniform heights use arithmetic. Variable heights use a Fenwick tree. */
class EachWindowHeightIndex {
  #keys: unknown[] = [];
  #positions = new Map<unknown, number>();
  #measured = new Map<unknown, number>();
  #tree?: number[];
  #estimatedHeight = EACH_WINDOW_ESTIMATED_ROW_HEIGHT;
  #estimateLocked = false;

  get length(): number {
    return this.#keys.length;
  }

  rebuild<T>(input: T[], getKey: (item: T, index: number) => unknown) {
    const items: T[] = [];
    const indices: number[] = [];
    const keys: unknown[] = [];
    const positions = new Map<unknown, number>();
    const measured = new Map<unknown, number>();
    // One index both detects duplicate source keys and locates measured rows.
    // Publish the snapshot only after all user key reads succeed.
    for (let i = 0; i < input.length; i++) {
      const key = getKey(input[i], i);
      if (positions.has(key)) {
        warnDuplicateKey(key, i, 'virtualEach()');
        continue;
      }
      positions.set(key, keys.length);
      keys.push(key);
      items.push(input[i]);
      indices.push(i);
    }
    if (keys.length) {
      for (const [key, height] of this.#measured) if (positions.has(key)) measured.set(key, height);
    }

    this.#keys = keys;
    this.#positions = positions;
    this.#measured = measured;
    this.#estimateLocked = measured.size >= Math.min(EACH_WINDOW_INITIAL_ROWS, keys.length);
    this.#rebuildTree();
    return { items, indices, keys };
  }

  #rebuildTree(): void {
    // Uniform rows need neither an O(n) tree nor a prefix search.
    this.#tree = undefined;
    for (const height of this.#measured.values()) {
      if (height !== this.#estimatedHeight) {
        this.#tree = this.#buildTree();
        break;
      }
    }
  }

  #buildTree(): number[] {
    const tree = new Array<number>(this.length + 1).fill(0);
    for (let i = 0; i < this.length; i++) {
      tree[i + 1] = this.#measured.get(this.#keys[i]) ?? this.#estimatedHeight;
    }
    for (let i = 1; i < tree.length; i++) {
      const parent = i + (i & -i);
      if (parent < tree.length) tree[parent] += tree[i];
    }
    return tree;
  }

  indexOf(key: unknown): number | undefined {
    return this.#positions.get(key);
  }

  prefix(count: number): number {
    let index = Math.max(0, Math.min(this.length, count));
    if (!this.#tree) return index * this.#estimatedHeight;
    let total = 0;
    while (index > 0) {
      total += this.#tree[index];
      index -= index & -index;
    }
    return total;
  }

  total(): number {
    return this.prefix(this.length);
  }

  indexAt(offset: number): number {
    if (offset <= 0) return 0;
    if (offset >= this.total()) return this.length;
    if (!this.#tree) return Math.floor(offset / this.#estimatedHeight);

    let index = 0;
    let prefix = 0;
    let bit = 1;
    while (bit << 1 <= this.length) bit <<= 1;
    for (; bit > 0; bit >>= 1) {
      const next = index + bit;
      if (next <= this.length && prefix + this.#tree[next] <= offset) {
        index = next;
        prefix += this.#tree[next];
      }
    }
    return index;
  }

  measure(key: unknown, value: number): boolean {
    const index = this.#positions.get(key);
    if (index === undefined || !Number.isFinite(value) || value <= 0) return false;

    const height = Math.max(1, value);
    const previous = this.#measured.get(key);
    const delta = height - (previous ?? this.#estimatedHeight);
    const changed = Math.abs(delta) >= 0.5;
    if (previous !== undefined && !changed) return false;
    if (changed) {
      let node = index + 1;
      const tree = (this.#tree ??= this.#buildTree());
      while (node < tree.length) {
        tree[node] += delta;
        node += node & -node;
      }
    }
    this.#measured.set(key, height);

    let estimateChanged = false;
    if (
      !this.#estimateLocked &&
      this.#measured.size >= Math.min(EACH_WINDOW_INITIAL_ROWS, this.length)
    ) {
      let total = 0;
      for (const measuredHeight of this.#measured.values()) total += measuredHeight;
      const nextEstimate = total / this.#measured.size;
      estimateChanged = Math.abs(nextEstimate - this.#estimatedHeight) >= 0.5;
      this.#estimatedHeight = nextEstimate;
      this.#estimateLocked = true;
      if (estimateChanged) this.#rebuildTree();
    }
    return changed || estimateChanged;
  }
}

function createEachSpacer(doc: Document, parent: Node): HTMLElement {
  const parentTag = parent.nodeType === 1 ? (parent as Element).localName : '';
  const isList = parentTag === 'ul' || parentTag === 'ol';
  const isTableSection = parentTag === 'tbody' || parentTag === 'thead' || parentTag === 'tfoot';
  const tag = isList ? 'li' : isTableSection ? 'tr' : 'div';
  const spacer = doc.createElement(tag);
  spacer.setAttribute('aria-hidden', 'true');
  spacer.setAttribute('data-purity-window-spacer', '');
  spacer.style.cssText =
    'box-sizing:border-box;display:block;flex:0 0 auto;height:0;min-height:0;margin:0;padding:0;border:0;list-style:none;overflow:hidden;pointer-events:none;';
  if (isTableSection) {
    spacer.style.display = 'table-row';
    const cell = doc.createElement('td');
    cell.colSpan = 1000;
    cell.style.cssText = 'box-sizing:border-box;height:0;padding:0;border:0;';
    spacer.appendChild(cell);
  }
  return spacer;
}

function sizeEachSpacer(spacer: HTMLElement, height: number): void {
  const value = `${Math.max(0, height)}px`;
  spacer.style.height = value;
  spacer.style.minHeight = value;
  const cell = spacer.firstElementChild;
  if (cell?.nodeType === 1) {
    const tableCell = cell as HTMLElement;
    tableCell.style.height = value;
    tableCell.style.minHeight = value;
  }
}

function findEachScrollViewport(parent: Element, view: Window): EachScrollViewport {
  let current: Element | null = parent;
  while (current) {
    const style = view.getComputedStyle(current);
    const overflowY = style.overflowY;
    const constrained =
      (style.height !== '' && style.height !== 'auto') ||
      (style.maxHeight !== '' && style.maxHeight !== 'none');
    if (
      (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
      (current.scrollHeight > current.clientHeight || constrained)
    ) {
      return current as HTMLElement;
    }
    const root = current.getRootNode();
    current =
      current.parentElement ??
      (root.nodeType === 11 && 'host' in root ? (root.host as Element) : null);
  }
  return view;
}

function getEachWindowRange(
  topSpacer: HTMLElement,
  viewport: EachScrollViewport,
  heights: EachWindowHeightIndex,
): EachWindowRange {
  // Both bounds already use viewport coordinates. Adding and subtracting
  // scrollTop or scrollY cancels out, including for nested scrollports.
  const element = 'nodeType' in viewport;
  const height = element
    ? viewport.clientHeight
    : viewport.innerHeight || EACH_WINDOW_INITIAL_ROWS * EACH_WINDOW_ESTIMATED_ROW_HEIGHT;

  // Preserve a usable window while the data is empty. Clamping its end to
  // zero would render only spacers until the next animation frame.
  if (!heights.length)
    return {
      start: 0,
      end: Math.ceil(height / EACH_WINDOW_ESTIMATED_ROW_HEIGHT) + EACH_WINDOW_OVERSCAN,
    };
  const top = element ? viewport.getBoundingClientRect().top + viewport.clientTop : 0;
  const offset = top - topSpacer.getBoundingClientRect().top;
  const firstVisible = heights.indexAt(offset);
  const endOffset = Math.max(0, height + offset);
  const lastVisibleIndex = heights.indexAt(endOffset);
  const lastVisible = lastVisibleIndex + (heights.prefix(lastVisibleIndex) < endOffset ? 1 : 0);
  const start = Math.max(0, Math.min(heights.length, firstVisible - EACH_WINDOW_OVERSCAN));
  const end = Math.max(start, Math.min(heights.length, lastVisible + EACH_WINDOW_OVERSCAN));
  return { start, end };
}

interface EachEntryMetrics {
  top: number;
  bottom: number;
  bottomMargin: number;
}

function getEachEntryMetrics(
  entry: EachEntry<unknown>,
  view: Window,
): EachEntryMetrics | undefined {
  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  let bottomMargin = 0;

  for (let i = 0; i < entry.nodes.length; i++) {
    const node = entry.nodes[i];
    if (node.nodeType !== 1) continue;
    const element = node as HTMLElement;
    const bounds = element.getBoundingClientRect();
    if (bounds.height <= 0 && bounds.width <= 0) continue;
    if (bounds.top < top) top = bounds.top;
    if (bounds.bottom > bottom) {
      bottom = bounds.bottom;
      const style = view.getComputedStyle(element);
      bottomMargin = Number.parseFloat(style.marginBottom) || 0;
    }
  }

  if (Number.isFinite(top) && Number.isFinite(bottom)) return { top, bottom, bottomMargin };
}

function measureEachWindowRows(
  eachState: EachState<unknown>,
  heights: EachWindowHeightIndex,
  parent: Element,
  view: Window,
): boolean {
  const { keys, entries } = eachState;
  if (!keys.length) return false;
  let changed = false;
  const rowGap = Number.parseFloat(view.getComputedStyle(parent).rowGap) || 0;
  // Only adjacent rows contribute to a measured stride.
  let next = getEachEntryMetrics(entries[0], view);
  let nextIndex = heights.indexOf(keys[0]);
  for (let i = 0; i < keys.length; i++) {
    const current = next;
    const currentIndex = nextIndex;
    next = i + 1 < keys.length ? getEachEntryMetrics(entries[i + 1], view) : undefined;
    nextIndex = next ? heights.indexOf(keys[i + 1]) : undefined;
    if (!current) continue;
    const height =
      next && currentIndex !== undefined && nextIndex === currentIndex + 1
        ? next.top - current.top
        : current.bottom - current.top + current.bottomMargin + rowGap;
    if (heights.measure(keys[i], height)) changed = true;
  }
  return changed;
}

function registerEachWindow<T>(
  eachState: EachState<T>,
  range: StateAccessor<EachWindowRange>,
  heights: EachWindowHeightIndex,
  spacers: EachWindowSpacers,
  onUpdateReady: (scheduleUpdate: () => void) => void,
): () => void {
  let cancelled = false;
  let cleanup: (() => void) | undefined;
  let pendingObserver: MutationObserver | undefined;
  const ownerCtx = getCurrentContext();

  const initialize = () => {
    const parentNode = spacers.top.parentNode;
    if (cancelled || cleanup || parentNode === null) return;
    if (!ownerCtx && !spacers.top.isConnected) {
      if (!pendingObserver) {
        const doc = spacers.top.ownerDocument;
        const Observer = doc.defaultView?.MutationObserver;
        if (Observer) {
          pendingObserver = new Observer(initialize);
          if (parentNode.nodeType === 11) pendingObserver.observe(parentNode, { childList: true });
          pendingObserver.observe(doc, { childList: true, subtree: true });
        }
      }
      return;
    }
    const parent =
      parentNode.nodeType === 11 && 'host' in parentNode
        ? (parentNode.host as Element)
        : parentNode.nodeType === 1
          ? (parentNode as Element)
          : null;
    if (!parent) return;
    pendingObserver?.disconnect();
    pendingObserver = undefined;
    const doc = parent.ownerDocument;
    const view = doc.defaultView;
    if (!view) return;
    for (const side of ['top', 'bottom'] as const) {
      const spacer = spacers[side];
      const expected = createEachSpacer(doc, parent);
      if (expected.localName !== spacer.localName) {
        spacer.replaceWith(expected);
        replaceOwnedNodes([spacer], [expected]);
        spacers[side] = expected;
      }
    }

    const viewport = findEachScrollViewport(parent, view);
    let frame: number | undefined;
    const useFrame = typeof view.requestAnimationFrame === 'function';
    let resizeObserver: ResizeObserver | undefined;
    let observedRows = new Set<Element>();
    const updateRange = () => {
      frame = undefined;
      if (cancelled) return;
      syncObservedRows();
      if ('nodeType' in viewport && viewport.clientHeight === 0) return;
      const changed = measureEachWindowRows(eachState as EachState<unknown>, heights, parent, view);
      const next = getEachWindowRange(spacers.top, viewport, heights);
      const previous = range();
      if (changed || next.start !== previous.start || next.end !== previous.end) range(next);
    };
    const scheduleUpdate = () => {
      if (frame === undefined)
        frame = useFrame
          ? view.requestAnimationFrame(updateRange)
          : view.setTimeout(updateRange, 16);
    };
    onUpdateReady(scheduleUpdate);
    function syncObservedRows() {
      if (!resizeObserver) return;
      const nextRows = new Set<Element>();
      for (const { nodes } of eachState.entries)
        for (const node of nodes) if (node.nodeType === 1) nextRows.add(node as Element);
      for (const row of observedRows) if (!nextRows.has(row)) resizeObserver.unobserve(row);
      for (const row of nextRows) if (!observedRows.has(row)) resizeObserver.observe(row);
      observedRows = nextRows;
    }
    const ResizeObserverCtor = (view as Window & { ResizeObserver?: typeof ResizeObserver })
      .ResizeObserver;
    resizeObserver = ResizeObserverCtor ? new ResizeObserverCtor(scheduleUpdate) : undefined;
    viewport.addEventListener('scroll', scheduleUpdate, { passive: true });
    view.addEventListener('resize', scheduleUpdate, { passive: true });
    resizeObserver?.observe(parent);
    if ('nodeType' in viewport && viewport !== parent) resizeObserver?.observe(viewport);
    updateRange();

    cleanup = () => {
      viewport.removeEventListener('scroll', scheduleUpdate);
      view.removeEventListener('resize', scheduleUpdate);
      resizeObserver?.disconnect();
      observedRows.clear();
      if (frame !== undefined) {
        if (useFrame) view.cancelAnimationFrame(frame);
        else view.clearTimeout(frame);
      }
    };
  };
  queueMicrotask(initialize);

  return () => {
    cancelled = true;
    pendingObserver?.disconnect();
    cleanup?.();
  };
}

/** Row ops for a window: `index` and `position` are source-list indices, not window ones. */
function windowRowOps<T>(
  mapFn: EachMapFn<T>,
  indices: number[],
  start: number,
): RowOps<T, EachEntry<T>> {
  const ops = eachRowOps(mapFn);
  return {
    create: (item, index) => ops.create(item, indices[start + index]),
    update: (entry, item, index) => ops.update(entry, item, indices[start + index]),
    release: ops.release,
  };
}

function reconcileEachWindow<T>(
  eachState: EachState<T>,
  items: T[],
  indices: number[],
  keys: unknown[],
  parent: Node,
  spacers: EachWindowSpacers,
  requestedRange: EachWindowRange,
  heights: EachWindowHeightIndex,
  mapFn: EachMapFn<T>,
): void {
  const start = Math.min(Math.max(0, requestedRange.start), items.length);
  const visibleCount = Math.max(1, requestedRange.end - requestedRange.start);
  const normalizedStart =
    start === items.length && items.length > 0 ? Math.max(0, items.length - visibleCount) : start;
  const end = Math.max(
    normalizedStart,
    Math.min(items.length, Math.max(normalizedStart, requestedRange.end)),
  );
  const visible = items.slice(normalizedStart, end);

  sizeEachSpacer(spacers.top, heights.prefix(normalizedStart));
  sizeEachSpacer(spacers.bottom, heights.total() - heights.prefix(end));
  reconcileEach(
    eachState,
    visible,
    parent,
    spacers.bottom,
    (_item, index) => keys[normalizedStart + index],
    windowRowOps(mapFn, indices, normalizedStart),
  );
}

function createEachWindowController<T>(
  eachState: EachState<T>,
  getList: () => T[],
  mapFn: EachMapFn<T>,
  getKey: (item: T, index: number) => unknown,
  spacers: EachWindowSpacers,
): void {
  const heights = new EachWindowHeightIndex();
  const range = state<EachWindowRange>({ start: 0, end: EACH_WINDOW_INITIAL_ROWS });
  const snapshot = state<{ items: T[]; indices: number[]; keys: unknown[] }>({
    items: [],
    indices: [],
    keys: [],
  });
  let notifyRowsChanged: (() => void) | undefined;

  const disposeItems = watchEffectInternal(() => {
    const rows = heights.rebuild(getList() || [], getKey);
    // A clear followed by a refill can occur before the next measurement.
    const previous = range.peek();
    if (!rows.items.length && previous.start)
      range({ start: 0, end: previous.end - previous.start });
    snapshot(rows);
  });

  try {
    watchEffectInternal(() => {
      const { items, indices, keys } = snapshot();
      const parent = spacers.bottom.parentNode;
      if (!parent) return;
      reconcileEachWindow(
        eachState,
        items,
        indices,
        keys,
        parent,
        spacers,
        range(),
        heights,
        mapFn,
      );
      notifyRowsChanged?.();
    });
  } catch (error) {
    disposeItems();
    throw error;
  }

  addDisposer(
    registerEachWindow(eachState, range, heights, spacers, (scheduleUpdate) => {
      notifyRowsChanged = scheduleUpdate;
    }),
  );
}

const virtualHydrationAdapter: EachHydrationAdapter = {
  track: trackEntry,
  release: disposeEntry,
  warnDuplicateKey(key, index) {
    warnDuplicateKey(key, index, 'virtualEach()');
  },
  finish(eachState, getList, mapFn, getKey, parent, endMarker) {
    const doc = parent.ownerDocument ?? document;
    const top = createEachSpacer(doc, parent);
    const bottom = createEachSpacer(doc, parent);
    const firstNode = eachState.entries[0]?.nodes[0];
    parent.insertBefore(top, firstNode?.parentNode === parent ? firstNode : endMarker);
    parent.insertBefore(bottom, endMarker);
    const spacers = { top, bottom };
    createEachWindowController(eachState, getList, mapFn as EachMapFn<any>, getKey, spacers);
    registerEachAutoDispose(eachState, endMarker, disposeEntry, () => {
      spacers.top.remove();
      spacers.bottom.remove();
    });
    this.bind?.((key) => eachState.keyToEntry.get(key)?.nodes[0]);
  },
};

/**
 * Virtualized list rendering for large scrollable lists.
 * Automatically measures dynamic row heights via `ResizeObserver` and maintains
 * O(log n) Fenwick-tree prefix offsets with top/bottom spacers.
 */
export function virtualEach<T>(
  listAccessor: (() => T[]) | T[],
  mapFn: EachMapFn<T, Node | DocumentFragment | string | SSRHtml>,
  keyFn?: (item: T, index: number) => unknown,
): DocumentFragment;
export function virtualEach<T>(
  listAccessor: (() => T[]) | T[],
  mapFn: EachMapFn<T, Node | DocumentFragment | string | SSRHtml>,
  keyFn?: (item: T, index: number) => unknown,
  bind?: EachHydrationAdapter['bind'],
): DocumentFragment | DeferredEach<T> | SSRHtml {
  return renderEach(listAccessor, mapFn, keyFn, virtualHydrationAdapter, bind);
}
