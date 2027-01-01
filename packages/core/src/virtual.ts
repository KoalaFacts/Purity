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
  type EachMapFn,
  type EachHydrationAdapter,
  disposeEntry,
  eachRowOps,
  type EachState,
  type KeyedEntry,
  reconcileEach,
  registerEachAutoDispose,
  renderEach,
  replaceOwnedNodes,
  trackEntry,
} from './control.ts';
import { warnDuplicateKey } from './control/keys.ts';
import type { SSRHtml } from './hooks.ts';

type EachWindowRange<T> = [start: number, end: number, rows: WindowData<T>];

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
  start: number;
  estimate: number;
  rebuild?<T>(input: T[], getKey: (item: T, index: number) => unknown): WindowData<T> | undefined;
  prefix(count: number): number;
  indexAt(offset: number): number;
  observe?(entries: KeyedEntry[], observer: ResizeObserver): void;
  measureRows?(
    entries: KeyedEntry[],
    parent: Element,
    view: Window,
    endSpacer: HTMLElement,
    start: number,
  ): boolean;
  ignoreResize?(entries: ResizeObserverEntry[]): boolean;
}

// Only unknown inputs need a full key pass. Publish a snapshot after all
// user key reads succeed and retain source positions when dropping duplicates.
function keyedSnapshot<T>(
  input: T[],
  getKey: (item: T, index: number) => unknown,
  measured?: Map<unknown, number>,
) {
  const items: T[] = [];
  const indices: number[] = [];

  const seen = new Set<unknown>();
  for (let i = 0; i < input.length; i++) {
    const key = getKey(input[i], i);
    if (seen.has(key)) {
      warnDuplicateKey(key, i, 'virtualEach()');
      continue;
    }
    seen.add(key);

    items.push(input[i]);
    indices.push(i);
  }
  if (measured) for (const key of measured.keys()) if (!seen.has(key)) measured.delete(key);
  return { items, indices, keys: Array.from(seen) };
}

// The global key pass and initial sample are only used
// by virtualEach. Keep them out of strict single-root AOT builds.
function sampleHeight(measured: Map<unknown, number>, length: number) {
  if (measured.size !== Math.min(EACH_WINDOW_INITIAL_ROWS, length)) return;
  let total = 0;
  for (const height of measured.values()) total += height;
  return total / measured.size;
}

// Uniform windows use arithmetic. Keep the map and Fenwick tree off the
// inferred path until a row actually deviates from the declared stride.
function measuredHeights(
  estimate: number,
  generic?: { snapshot: typeof keyedSnapshot; sample: typeof sampleHeight },
): WindowHeights {
  let keys: unknown[];
  let measured: Map<unknown, number> | undefined;
  let tree: Float64Array | undefined;
  let observed = new Set<Element>();
  let watching: KeyedEntry[] | undefined;
  let uniformRows = false;
  const sizes: number[] = [];

  // Rebuild in linear time only when keys move or the estimate changes.
  // Zeroed slots represent rows at the estimated stride.
  function rebuildTree() {
    tree = undefined;
    if (!measured?.size) return;
    for (let i = 1; i <= keys.length; i++) {
      const height = measured.get(keys[i - 1]);
      const delta = (height ?? estimate) - estimate;
      if (!tree && !delta) continue;
      tree ??= new Float64Array(keys.length + 1);
      tree[i] += delta;
      const parent = i + (i & -i);
      if (parent < tree.length) tree[parent] += tree[i];
    }
  }

  function correct(index: number, height: number) {
    const key = keys[index];
    const previous = measured?.get(key);
    const delta = height - (previous ?? estimate);
    if (previous && (generic ? Math.abs(delta) < 0.5 : !delta)) return false;

    if (!generic && height === estimate) {
      if (!measured?.delete(key)) return false;
      if (!measured.size) {
        tree = measured = undefined;
        return true;
      }
    } else {
      (measured ??= new Map()).set(key, height);
      const next = !heights.start && !previous && generic?.sample(measured, keys.length);
      if (next && next !== estimate) {
        estimate = next;
        rebuildTree();
        return true;
      }
    }
    if (!delta) return false;
    // Activating an outlier only touches its Fenwick ancestors.
    tree ??= new Float64Array(keys.length + 1);
    for (let i = index + 1; i < tree.length; i += i & -i) tree[i] += delta;
    return true;
  }

  const heights: WindowHeights = {
    start: -1,
    get estimate() {
      return estimate;
    },
    rebuild(input, getKey) {
      // AOT proved every snapshot is a frozen subset of the same distinct
      // records. Use record identity to retain exceptions through filters.
      const data = generic?.snapshot(input, getKey, measured);
      keys = data?.keys ?? input;
      // Do not associate old DOM with new data after a failed reconcile.
      uniformRows = false;
      heights.start = -1;
      rebuildTree();
      return data;
    },
    prefix(count) {
      let total = count * estimate;
      if (!tree) return total;
      while (count > 0) {
        total += tree[count];
        count -= count & -count;
      }
      return total;
    },
    indexAt(offset) {
      if (!tree) return Math.floor(offset / estimate);
      let index = 0;
      for (let bit = 2 ** (31 - Math.clz32(keys.length)); bit; bit >>>= 1) {
        const next = index + bit;
        if (next > keys.length) continue;
        const span = bit * estimate + tree[next];
        if (span <= offset) {
          index = next;
          offset -= span;
        }
      }
      return index;
    },
    observe(entries, observer) {
      // Strict AOT roots stay put until reconciliation replaces the slice.
      if (!generic && watching === entries) return;
      watching = entries;
      const next = new Set<Element>();
      for (const { nodes } of entries)
        for (const node of nodes)
          if (node.nodeType === 1) {
            const row = node as Element;
            next.add(row);
            if (!observed.delete(row))
              observer.observe(row, generic ? undefined : { box: 'border-box' });
          }
      for (const row of observed) observer.unobserve(row);
      observed = next;
    },
    ignoreResize(entries) {
      // Ignore a final zero-size delivery from a row that just left the window.
      // Opposite changes can preserve the total extent, so check each size.
      if (uniformRows)
        uniformRows = entries.every(
          (e) =>
            !e.target.parentNode ||
            (observed.has(e.target) && e.borderBoxSize?.[0]?.blockSize === estimate),
        );
      return uniformRows;
    },
    measureRows(entries, parent, view, endSpacer, start) {
      // Check for margins and gaps, which border box sizes exclude.
      if (
        uniformRows &&
        endSpacer.getBoundingClientRect().top - start === entries.length * estimate
      )
        return false;
      uniformRows = false;
      if (heights.start < 0 || !entries.length) return false;
      let changed = false;
      let uniform = 0;
      let tight = !!watching;
      const gap = parseFloat(view.getComputedStyle(parent).rowGap) || 0;
      let nextTop: number | undefined;
      for (let i = entries.length - 1; i >= 0; i--) {
        let top = Infinity,
          bottom = -Infinity;
        let last: Element | undefined;
        for (const node of entries[i].nodes) {
          if (node.nodeType !== 1) continue;
          const row = node as Element;
          const rect = row.getBoundingClientRect();
          if (!rect.width && !rect.height) continue;
          top = Math.min(top, rect.top);
          if (rect.bottom > bottom) {
            bottom = rect.bottom;
            last = row;
          }
        }
        const height = last
          ? (nextTop ??
              bottom + gap + (parseFloat(view.getComputedStyle(last).marginBottom) || 0)) - top
          : 0;
        // A constant stride can include margins outside the observed box.
        // Keep probing those rows even when spacing changes cancel out.
        if (bottom - top !== height) tight = false;
        nextTop = last && top;
        uniform = i === entries.length - 1 || uniform === height ? height : 0;
        sizes[i] = height;
      }
      // Subpixel differences compound over long lists. Only calibrate
      // at the start, never from a distant block of locally uniform rows.
      if (
        !heights.start &&
        entries.length >= EACH_WINDOW_OVERSCAN &&
        uniform >= 1 &&
        uniform !== estimate
      ) {
        estimate = uniform;
        tree = measured = undefined;
        return true;
      }
      if (!generic && !measured && uniform === estimate) {
        uniformRows = tight;
        return false;
      }
      for (let i = 0; i < entries.length; i++) {
        const height = sizes[i];
        if (
          height > 0 &&
          Number.isFinite(height) &&
          correct(heights.start + i, Math.max(1, height))
        )
          changed = true;
      }
      return changed;
    },
  };
  return heights;
}

function spacerTag(parentTag = '') {
  if (/^[uo]l$/.test(parentTag)) return 'li';
  return /^t(body|head|foot)$/.test(parentTag) ? 'tr' : 'div';
}

function createEachSpacer(doc: Document, tag: string): HTMLElement {
  const spacer = doc.createElement(tag);
  spacer.setAttribute('aria-hidden', 'true');
  spacer.setAttribute('data-purity-window-spacer', '');
  spacer.style.cssText =
    'box-sizing:border-box;display:block;flex:none;height:0;min-height:0;margin:0;padding:0;border:0;list-style:none;overflow:hidden;pointer-events:none;';
  if (tag === 'tr') {
    spacer.style.display = 'table-row';
    const cell = (spacer as HTMLTableRowElement).insertCell();
    cell.colSpan = 1000;
    cell.style.cssText = 'box-sizing:border-box;height:0;padding:0;border:0;';
  }
  return spacer;
}

function sizeEachSpacer(spacer: HTMLElement, height: number): void {
  const value = `${Math.max(0, height)}px`;
  const cell = spacer.firstElementChild as HTMLElement | null;
  spacer.style.minHeight = spacer.style.height = value;
  if (cell) cell.style.height = cell.style.minHeight = value;
}

function findEachScrollport(parent: Element, view: Window): HTMLElement | undefined {
  let current: Element | null | undefined = parent;
  while (current) {
    const style = view.getComputedStyle(current);
    // Resolved dimensions can force layout. Only read them on scroll candidates.
    if (/^(auto|scroll|overlay)$/.test(style.overflowY)) {
      const height = style.height;
      if (height && height !== 'auto') return current as HTMLElement;
      const max = style.maxHeight;
      if ((max && max !== 'none') || current.scrollHeight > current.clientHeight)
        return current as HTMLElement;
    }
    current = current.parentElement ?? (current.parentNode as ShadowRoot | null)?.host;
  }
}

function registerEachWindow<T>(
  eachState: EachState<T>,
  range: StateAccessor<EachWindowRange<T>>,
  heights: WindowHeights,
  spacers: EachWindowSpacers,
): void {
  let cancelled = false;
  let cleanup: (() => void) | undefined;
  let pendingObserver: MutationObserver | undefined;
  const ownerCtx = getCurrentContext();

  const initialize = () => {
    const { top } = spacers;
    const parentNode = top.parentNode;
    const doc = top.ownerDocument;
    const view = doc.defaultView;
    if (cancelled || cleanup || !parentNode || !view) return;
    if (!ownerCtx && !top.isConnected) {
      if (!pendingObserver && view.MutationObserver) {
        pendingObserver = new view.MutationObserver(initialize);
        for (const root of [parentNode, doc])
          pendingObserver.observe(root, { childList: true, subtree: root === doc });
      }
      return;
    }
    const parent = top.parentElement ?? (parentNode as ShadowRoot).host;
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
    const useFrame = !!view.requestAnimationFrame;

    const updateRange = () => {
      frame = undefined;
      if (cancelled) return;
      const { entries } = eachState;
      if (resizeObserver) heights.observe?.(entries, resizeObserver);
      const height = scrollport?.clientHeight ?? (view.innerHeight || EACH_WINDOW_INITIAL_HEIGHT);
      if (!height) return;
      const rect = spacers.top.getBoundingClientRect();
      const changed = heights.measureRows?.(entries, parent, view, spacers.bottom, rect.bottom);
      // Keep a usable range through an empty snapshot so refills paint immediately.
      const [from, to, rows] = range.peek();
      const length = rows.items.length;
      let start = 0;
      let end;
      if (length) {
        // The viewport and spacer already use the same coordinate space.
        const viewportTop = scrollport
          ? scrollport.getBoundingClientRect().top + scrollport.clientTop
          : 0;
        const offset = viewportTop - rect.top;
        start = Math.max(0, Math.min(length, heights.indexAt(offset)) - EACH_WINDOW_OVERSCAN);
        const bottom = Math.max(0, offset + height);
        const last = heights.indexAt(bottom);
        end = Math.min(
          length,
          last + (heights.prefix(last) < bottom ? 1 : 0) + EACH_WINDOW_OVERSCAN,
        );
      } else end = Math.ceil(height / heights.estimate) + EACH_WINDOW_OVERSCAN;
      if (changed || start !== from || end !== to) range([start, end, rows]);
    };
    const scheduleUpdate = () => {
      frame ??= useFrame
        ? view.requestAnimationFrame(updateRange)
        : view.setTimeout(updateRange, 16);
    };
    spacers.schedule = scheduleUpdate;
    const resizeObserver =
      view.ResizeObserver &&
      new view.ResizeObserver((entries) => {
        if (!heights.ignoreResize?.(entries)) scheduleUpdate();
      });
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

  addDisposer(() => {
    cancelled = true;
    pendingObserver?.disconnect();
    cleanup?.();
  });
}

type WindowRenderer = <T>(
  listAccessor: (() => readonly T[]) | readonly T[],
  mapFn: EachMapFn<T, Node | DocumentFragment | string | SSRHtml>,
  keyFn?: (item: T, index: number) => unknown,
) => DocumentFragment;

function windowRenderer(
  createHeights: () => WindowHeights,
  host?: string,
  visible?: number,
): WindowRenderer {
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
      const spacers: EachWindowSpacers = { top, bottom };
      const heights = createHeights();
      // A compiled viewport can only reduce the detached window. Always check
      // the actual range on attach because style and scroll position can differ.
      const initialEnd = Math.min(
        EACH_WINDOW_INITIAL_ROWS,
        (visible || EACH_WINDOW_INITIAL_ROWS) + EACH_WINDOW_OVERSCAN,
        Math.max(EACH_WINDOW_OVERSCAN, Math.ceil(EACH_WINDOW_INITIAL_HEIGHT / heights.estimate)),
      );
      // Publish one coherent snapshot for both source and viewport updates.
      const range = state<EachWindowRange<any>>([0, initialEnd, { items: [] }]);
      const ops = eachRowOps(mapFn);

      const disposeItems = watchEffectInternal(() => {
        const items = getList() || [];
        const rows = heights.rebuild?.(items, getKey) ?? { items };
        // A clear followed by a refill can occur before the next measurement.
        const [from, to] = range.peek();
        range(rows.items.length ? [from, to, rows] : [0, to - from, rows]);
      });

      try {
        watchEffectInternal(() => {
          const [from, to, { items, keys, indices }] = range();
          const container = spacers.bottom.parentNode;
          if (!container) return;
          const { length } = items;
          const end = Math.min(length, to);
          const start = from >= length ? Math.max(0, length - (to - from)) : from;
          // Positions refer to the source list, including skipped duplicates.
          const position = (i: number) => (indices ? indices[start + i] : start + i);
          reconcileEach(
            eachState,
            items.slice(start, end),
            container,
            spacers.bottom,
            (item, index) => (keys ? keys[start + index] : getKey(item, start + index)),
            {
              create: (item, index) => ops.create(item, position(index)),
              update: (entry, item, index) => ops.update(entry, item, position(index)),
              release: ops.release,
            },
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

      registerEachWindow(eachState, range, heights, spacers);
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
  return windowRenderer(() => measuredHeights(height), host, visible);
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
      start: 0,
      estimate: height,
      prefix: (count) => count * height,
      indexAt: (offset) => Math.floor(offset / height),
    }),
    host,
    visible,
  );
}

/**
 * Virtualized list rendering for large scrollable lists.
 * Automatically measures dynamic row heights via `ResizeObserver` and maintains
 * O(log n) Fenwick-tree prefix offsets with top/bottom spacers.
 */
export const virtualEach = /* @__PURE__ */ windowRenderer(() =>
  measuredHeights(EACH_WINDOW_ESTIMATED_ROW_HEIGHT, {
    snapshot: keyedSnapshot,
    sample: sampleHeight,
  }),
);
