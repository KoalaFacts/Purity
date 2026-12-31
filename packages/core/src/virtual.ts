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
  type EachEntry,
  type EachMapFn,
  type EachHydrationAdapter,
  disposeEntry,
  eachRowOps,
  type EachState,
  type KeyedEntry,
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
const EACH_WINDOW_INITIAL_HEIGHT = EACH_WINDOW_INITIAL_ROWS * EACH_WINDOW_ESTIMATED_ROW_HEIGHT;

interface EachWindowSpacers {
  top: HTMLElement;
  bottom: HTMLElement;
  schedule?: () => void;
}

interface WindowData<T> {
  items: T[];
  keys?: unknown[];
  indices?: number[];
}

interface WindowHeights {
  length: number;
  start: number;
  estimate: number;
  visible?: number;
  rebuild<T>(input: T[], getKey: (item: T, index: number) => unknown): WindowData<T>;
  prefix(count: number): number;
  indexAt(offset: number): number;
  observe?(entries: KeyedEntry[], observer: ResizeObserver): void;
  measureRows?(entries: KeyedEntry[], parent: Element, view: Window): boolean;
}

// Only unknown inputs need a full key pass. Publish a snapshot after all
// user key reads succeed and retain source positions when dropping duplicates.
function keyedSnapshot<T>(
  input: T[],
  getKey: (item: T, index: number) => unknown,
  measured: Map<unknown, number>,
) {
  const items: T[] = [];
  const indices: number[] = [];
  const keys: unknown[] = [];
  const seen = new Set<unknown>();
  for (let i = 0; i < input.length; i++) {
    const key = getKey(input[i], i);
    if (seen.has(key)) {
      warnDuplicateKey(key, i, 'virtualEach()');
      continue;
    }
    seen.add(key);
    keys.push(key);
    items.push(input[i]);
    indices.push(i);
  }
  for (const key of measured.keys()) if (!seen.has(key)) measured.delete(key);
  return { items, indices, keys };
}

/** Uniform heights use arithmetic. Variable heights use a Fenwick tree. */
class EachWindowHeightIndex {
  #keys!: unknown[];
  start = -1;
  #measured = new Map<unknown, number>();
  #tree?: Float64Array;
  estimate: number;
  visible?: number;
  #observed = new Set<Element>();

  #snapshot?: typeof keyedSnapshot;

  constructor(estimate: number, visible?: number, snapshot?: typeof keyedSnapshot) {
    this.estimate = estimate;
    this.visible = visible;
    this.#snapshot = snapshot;
  }

  get length(): number {
    return this.#keys.length;
  }

  rebuild<T>(input: T[], getKey: (item: T, index: number) => unknown) {
    // AOT proved every snapshot is a frozen subset of the same distinct
    // records. Use the records themselves as measurement keys. Reconciliation
    // still uses the application's key, but only for the requested slice.
    const data = this.#snapshot?.(input, getKey, this.#measured);
    this.#keys = data?.keys ?? input;
    // Wait for a successful reconcile before measuring this snapshot. If a
    // row throws, the old DOM can still be present on the next resize.
    this.start = -1;
    this.#rebuildTree();
    return data ?? { items: input };
  }

  #rebuildTree(): void {
    // Uniform rows need neither an O(n) tree nor a prefix search.
    this.#tree = undefined;
    for (const height of this.#measured.values()) {
      if (height === this.estimate) continue;
      const tree = new Float64Array(this.length + 1);
      for (let i = 1; i < tree.length; i++) {
        tree[i] += this.#measured.get(this.#keys[i - 1]) ?? this.estimate;
        const parent = i + (i & -i);
        if (parent < tree.length) tree[parent] += tree[i];
      }
      this.#tree = tree;
      break;
    }
  }

  prefix(index: number): number {
    if (!this.#tree) return index * this.estimate;
    let total = 0;
    while (index > 0) {
      total += this.#tree[index];
      index -= index & -index;
    }
    return total;
  }

  indexAt(offset: number): number {
    if (!this.#tree) return Math.floor(offset / this.estimate);

    let index = 0;
    let bit = 1;
    while (bit * 2 <= this.length) bit *= 2;
    for (; bit; bit >>>= 1) {
      const next = index + bit;
      if (next <= this.length && this.#tree[next] <= offset) {
        index = next;
        offset -= this.#tree[next];
      }
    }
    return index;
  }

  measure(index: number, value: number): boolean {
    if (!Number.isFinite(value) || value <= 0) return false;

    const key = this.#keys[index];
    const height = Math.max(1, value);
    const previous = this.#measured.get(key);
    const delta = height - (previous ?? this.estimate);
    const changed = Math.abs(delta) >= 0.5;
    // A CSS stride already supplies the estimate. Store only exceptions
    // instead of accumulating a measurement for every row visited.
    if (!changed && (previous !== undefined || !this.#snapshot)) return false;
    if (changed && this.#tree) {
      let node = index + 1;
      const tree = this.#tree;
      while (node < tree.length) {
        tree[node] += delta;
        node += node & -node;
      }
    }
    this.#measured.set(key, height);

    // Only sample a full initial window. A later scroll may complete a
    // partial sample after a resize, mixing distant unrelated blocks.
    if (
      this.start === 0 &&
      this.#snapshot &&
      previous === undefined &&
      this.#measured.size === Math.min(EACH_WINDOW_INITIAL_ROWS, this.length)
    ) {
      let total = 0;
      for (const measuredHeight of this.#measured.values()) total += measuredHeight;
      const nextEstimate = total / this.#measured.size;
      if (nextEstimate !== this.estimate) {
        this.estimate = nextEstimate;
        this.#tree = undefined;
        return true;
      }
    }
    return changed;
  }

  observe(entries: KeyedEntry[], observer: ResizeObserver) {
    const next = new Set<Element>();
    for (const { nodes } of entries)
      for (const node of nodes)
        if (node.nodeType === 1) {
          const row = node as Element;
          next.add(row);
          if (!this.#observed.has(row)) observer.observe(row);
        }
    for (const row of this.#observed) if (!next.has(row)) observer.unobserve(row);
    this.#observed = next;
  }

  measureRows(entries: KeyedEntry[], parent: Element, view: Window) {
    // Reconciliation commits a contiguous slice of the deduplicated keys.
    // Its start gives every row's height index without a second global map.
    if (this.start < 0 || !entries.length) return false;
    let changed = false;
    let uniform = 0;
    const gap = parseFloat(view.getComputedStyle(parent).rowGap) || 0;
    let next = getEachEntryMetrics(entries[0]);
    for (let i = 0; i < entries.length; i++) {
      const current = next;
      next = getEachEntryMetrics(entries[i + 1]);
      if (!current) {
        uniform = 0;
        continue;
      }
      const bottom =
        next?.top ??
        current.bottom + gap + (parseFloat(view.getComputedStyle(current.last).marginBottom) || 0);
      const height = bottom - current.top;
      uniform = !i || uniform === height ? height : 0;
      if (this.measure(this.start + i, height)) changed = true;
    }
    // Even a fraction of a pixel per row compounds across the list.
    // Only calibrate from the leading window. A jump into a block of
    // taller rows must not rescale the prefix that led to that block.
    if (
      this.start === 0 &&
      entries.length >= EACH_WINDOW_OVERSCAN &&
      uniform >= 1 &&
      uniform !== this.estimate
    ) {
      this.estimate = uniform;
      this.#measured.clear();
      this.#tree = undefined;
      return true;
    }
    if (changed && !this.#tree) this.#rebuildTree();
    return changed;
  }
}

function spacerTag(parentTag?: string) {
  if (parentTag === 'ul' || parentTag === 'ol') return 'li';
  return parentTag === 'tbody' || parentTag === 'thead' || parentTag === 'tfoot' ? 'tr' : 'div';
}

function createEachSpacer(doc: Document, tag: string): HTMLElement {
  const spacer = doc.createElement(tag);
  spacer.setAttribute('aria-hidden', 'true');
  spacer.setAttribute('data-purity-window-spacer', '');
  spacer.style.cssText =
    'box-sizing:border-box;display:block;flex:0 0 auto;height:0;min-height:0;margin:0;padding:0;border:0;list-style:none;overflow:hidden;pointer-events:none;';
  if (tag === 'tr') {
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
  spacer.style.minHeight = spacer.style.height = value;
  const cell = spacer.firstElementChild as HTMLElement | null;
  if (cell) cell.style.height = cell.style.minHeight = value;
}

function findEachScrollport(parent: Element, view: Window): HTMLElement | undefined {
  let current: Element | null = parent;
  while (current) {
    const style = view.getComputedStyle(current);
    const overflowY = style.overflowY;
    // Resolved dimensions can force layout. Only read them on scroll candidates.
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      const height = style.height;
      if (height && height !== 'auto') return current as HTMLElement;
      const max = style.maxHeight;
      if ((max && max !== 'none') || current.scrollHeight > current.clientHeight)
        return current as HTMLElement;
    }
    const root: ParentNode | null = current.parentNode;
    current = root?.nodeType === 11 ? (root as ShadowRoot).host : current.parentElement;
  }
}

function getEachWindowRange(
  topSpacer: HTMLElement,
  scrollport: HTMLElement | undefined,
  height: number,
  heights: WindowHeights,
): EachWindowRange {
  // Preserve a usable window while the data is empty. Clamping its end to
  // zero would render only spacers until the next animation frame.
  if (!heights.length)
    return {
      start: 0,
      end: Math.ceil(height / heights.estimate) + EACH_WINDOW_OVERSCAN,
    };
  // Both bounds already use viewport coordinates. Adding and subtracting
  // scrollTop or scrollY cancels out, including for nested scrollports.
  const top = scrollport ? scrollport.getBoundingClientRect().top + scrollport.clientTop : 0;
  const offset = top - topSpacer.getBoundingClientRect().top;
  const firstVisible = Math.min(heights.length, heights.indexAt(offset));
  const endOffset = Math.max(0, height + offset);
  const lastVisibleIndex = heights.indexAt(endOffset);
  const lastVisible = lastVisibleIndex + (heights.prefix(lastVisibleIndex) < endOffset ? 1 : 0);
  const start = Math.max(0, firstVisible - EACH_WINDOW_OVERSCAN);
  const end = Math.min(heights.length, lastVisible + EACH_WINDOW_OVERSCAN);
  return { start, end };
}

function getEachEntryMetrics(entry?: KeyedEntry) {
  if (!entry) return;
  let top = Infinity;
  let bottom = -Infinity;
  let last: HTMLElement | undefined;

  for (const node of entry.nodes) {
    if (node.nodeType !== 1) continue;
    const element = node as HTMLElement;
    const bounds = element.getBoundingClientRect();
    if (bounds.height <= 0 && bounds.width <= 0) continue;
    if (bounds.top < top) top = bounds.top;
    if (bounds.bottom > bottom) {
      bottom = bounds.bottom;
      last = element;
    }
  }

  if (last) return { top, bottom, last };
}

function registerEachWindow<T>(
  eachState: EachState<T>,
  range: StateAccessor<EachWindowRange>,
  heights: WindowHeights,
  spacers: EachWindowSpacers,
): () => void {
  let cancelled = false;
  let cleanup: (() => void) | undefined;
  let pendingObserver: MutationObserver | undefined;
  const ownerCtx = getCurrentContext();

  const initialize = () => {
    const parentNode = spacers.top.parentNode;
    if (cancelled || cleanup || parentNode === null) return;
    const doc = spacers.top.ownerDocument;
    const view = doc.defaultView;
    if (!view) return;
    if (!ownerCtx && !spacers.top.isConnected) {
      if (!pendingObserver && view.MutationObserver) {
        pendingObserver = new view.MutationObserver(initialize);
        if (parentNode.nodeType === 11) pendingObserver.observe(parentNode, { childList: true });
        pendingObserver.observe(doc, { childList: true, subtree: true });
      }
      return;
    }
    const parent =
      parentNode.nodeType === 1 ? (parentNode as Element) : (parentNode as ShadowRoot).host;
    if (!parent) return;
    pendingObserver?.disconnect();
    pendingObserver = undefined;
    const tag = spacerTag(parent.localName);
    for (const side of ['top', 'bottom'] as const) {
      const spacer = spacers[side];
      if (tag !== spacer.localName) {
        const expected = createEachSpacer(doc, tag);
        // The post-mount range can equal the initial one, skipping a resize.
        sizeEachSpacer(expected, parseFloat(spacer.style.height));
        spacer.replaceWith(expected);
        replaceOwnedNodes([spacer], [expected]);
        spacers[side] = expected;
      }
    }

    const scrollport = findEachScrollport(parent, view);
    const viewport = scrollport ?? view;
    let frame: number | undefined;
    const useFrame = typeof view.requestAnimationFrame === 'function';
    let resizeObserver: ResizeObserver | undefined;
    const updateRange = () => {
      frame = undefined;
      if (cancelled) return;
      if (resizeObserver) heights.observe?.(eachState.entries, resizeObserver);
      const height = scrollport
        ? scrollport.clientHeight
        : view.innerHeight || EACH_WINDOW_INITIAL_HEIGHT;
      if (!height) return;
      const changed = heights.measureRows?.(eachState.entries, parent, view);
      const next = getEachWindowRange(spacers.top, scrollport, height, heights);
      const previous = range();
      if (changed || next.start !== previous.start || next.end !== previous.end) range(next);
    };
    const scheduleUpdate = () => {
      if (frame === undefined)
        frame = useFrame
          ? view.requestAnimationFrame(updateRange)
          : view.setTimeout(updateRange, 16);
    };
    spacers.schedule = scheduleUpdate;
    if (view.ResizeObserver) resizeObserver = new view.ResizeObserver(scheduleUpdate);
    viewport.addEventListener('scroll', scheduleUpdate);
    view.addEventListener('resize', scheduleUpdate);
    resizeObserver?.observe(parent);
    if (scrollport && scrollport !== parent) resizeObserver?.observe(scrollport);
    updateRange();

    cleanup = () => {
      viewport.removeEventListener('scroll', scheduleUpdate);
      view.removeEventListener('resize', scheduleUpdate);
      resizeObserver?.disconnect();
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
  indices: number[] | undefined,
  start: number,
): RowOps<T, EachEntry<T>> {
  const ops = eachRowOps(mapFn);
  const position = (index: number) => (indices ? indices[start + index] : start + index);
  return {
    create: (item, index) => ops.create(item, position(index)),
    update: (entry, item, index) => ops.update(entry, item, position(index)),
    release: ops.release,
  };
}

function createEachWindowController<T>(
  eachState: EachState<T>,
  getList: () => T[],
  mapFn: EachMapFn<T>,
  getKey: (item: T, index: number) => unknown,
  spacers: EachWindowSpacers,
  heights: WindowHeights,
): void {
  // A compiled viewport can only reduce the detached window. Always check
  // the actual range on attach because style and scroll position can differ.
  const initialEnd = Math.min(
    EACH_WINDOW_INITIAL_ROWS,
    (heights.visible || EACH_WINDOW_INITIAL_ROWS) + EACH_WINDOW_OVERSCAN,
    Math.max(EACH_WINDOW_OVERSCAN, Math.ceil(EACH_WINDOW_INITIAL_HEIGHT / heights.estimate)),
  );
  const range = state<EachWindowRange>({ start: 0, end: initialEnd });
  const snapshot = state<WindowData<T>>({ items: [] });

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
      const { items, keys, indices } = snapshot();
      const parent = spacers.bottom.parentNode;
      if (!parent) return;
      const { length } = items;
      const requested = range();
      const end = Math.min(length, requested.end);
      const start =
        requested.start >= length
          ? Math.max(0, length - Math.max(1, requested.end - requested.start))
          : requested.start;
      reconcileEach(
        eachState,
        items.slice(start, end),
        parent,
        spacers.bottom,
        (item, index) => (keys ? keys[start + index] : getKey(item, start + index)),
        windowRowOps(mapFn, indices, start),
      );
      sizeEachSpacer(spacers.top, heights.prefix(start));
      sizeEachSpacer(spacers.bottom, heights.prefix(length) - heights.prefix(end));
      heights.start = start;
      spacers.schedule?.();
    });
  } catch (error) {
    disposeItems();
    throw error;
  }

  addDisposer(registerEachWindow(eachState, range, heights, spacers));
}

type WindowRenderer = <T>(
  listAccessor: (() => readonly T[]) | readonly T[],
  mapFn: EachMapFn<T, Node | DocumentFragment | string | SSRHtml>,
  keyFn?: (item: T, index: number) => unknown,
) => DocumentFragment;

function windowRenderer(createHeights: () => WindowHeights, host?: string): WindowRenderer {
  const adapter: EachHydrationAdapter = {
    track: trackEntry,
    release: disposeEntry,
    warnDuplicateKey(key, index) {
      warnDuplicateKey(key, index, 'virtualEach()');
    },
    finish(eachState, getList, mapFn, getKey, parent, endMarker) {
      const doc = parent.ownerDocument ?? document;
      // AOT knows the host before the fragment is attached. Recheck the
      // actual parent at mount in case the fragment has been moved.
      const top = createEachSpacer(doc, spacerTag((parent as Element).localName ?? host));
      const bottom = top.cloneNode(true) as HTMLElement;
      const firstNode = eachState.entries[0]?.nodes[0];
      parent.insertBefore(top, firstNode?.parentNode === parent ? firstNode : endMarker);
      parent.insertBefore(bottom, endMarker);
      const spacers = { top, bottom };
      createEachWindowController(
        eachState,
        getList,
        mapFn as EachMapFn<any>,
        getKey,
        spacers,
        createHeights(),
      );
      registerEachAutoDispose(eachState, endMarker, disposeEntry, () => {
        spacers.top.remove();
        spacers.bottom.remove();
      });
      this.bind?.((key) => eachState.keyToEntry.get(key)?.nodes[0]);
    },
  };
  return (rows, render, key, bind?: EachHydrationAdapter['bind']) =>
    renderEach(rows, render, key, adapter, bind) as DocumentFragment;
}

/** @internal Dense, immutable snapshots with a CSS estimate. Row measurement
 * and observation still correct for the cascade and expanding content. */
export function stableEach(
  height: number,
  host: 'ul' | 'tbody' | undefined,
  visible: number,
): typeof virtualEach {
  return windowRenderer(() => new EachWindowHeightIndex(height, visible), host);
}

/** @internal Strict client AOT. Dense arrays with stable unique keys and a
 * constant row stride need neither a full key pass nor row measurements. */
export function fixedEach(
  height: number,
  host?: 'ul' | 'tbody',
  visible?: number,
): typeof virtualEach {
  return windowRenderer(
    () => ({
      length: 0,
      start: 0,
      estimate: height,
      visible,
      rebuild(items) {
        this.length = items.length;
        return { items };
      },
      prefix: (count) => count * height,
      indexAt: (offset) => Math.floor(offset / height),
    }),
    host,
  );
}

/**
 * Virtualized list rendering for large scrollable lists.
 * Automatically measures dynamic row heights via `ResizeObserver` and maintains
 * O(log n) Fenwick-tree prefix offsets with top/bottom spacers.
 */
export const virtualEach = /* @__PURE__ */ windowRenderer(
  () => new EachWindowHeightIndex(EACH_WINDOW_ESTIMATED_ROW_HEIGHT, undefined, keyedSnapshot),
);
