// ---------------------------------------------------------------------------
// Purity Virtualized List Rendering (`@purityjs/core/virtual`)
//
// Extracted from `each()` so standard list rendering pays 0 bytes for Fenwick
// height-index trees, ResizeObserver row tracking, and spacer management.
// ---------------------------------------------------------------------------

import {
  addDisposer,
  getCurrentContext,
  itemSignalInternal,
  watchEffectInternal,
} from '@purityjs/signals';
import {
  type EachMapFn,
  type EachState,
  type EachHydrationAdapter,
  disposeEntry,
  eachRowOps,
  type KeyedEntry,
  reconcileEach,
  registerEachAutoDispose,
  renderEach,
  replaceOwnedNode,
  trackEntry,
} from './control.ts';
import { warnDuplicateKey } from './control/keys.ts';
import type { SSRHtml } from './hooks.ts';

// Internal AOT calling convention for rows with a reactive scope.
type DirectRow = 1 | 2;

const ROW_BOX: ResizeObserverOptions = { box: 'border-box' };

const EACH_WINDOW_INITIAL_ROWS = 40;
const EACH_WINDOW_OVERSCAN = 8;
const EACH_WINDOW_ESTIMATED_ROW_HEIGHT = 32;
const EACH_WINDOW_INITIAL_HEIGHT = EACH_WINDOW_INITIAL_ROWS * EACH_WINDOW_ESTIMATED_ROW_HEIGHT;

interface WindowData<T> {
  items: T[];
  keys?: unknown[];
  indices?: number[];
}

type WindowState = { entries: (KeyedEntry | Element)[]; head?: number };

interface WindowHeights {
  start: number;
  estimate: number;
  rebuild?<T>(input: T[], getKey: (item: T, index: number) => unknown): WindowData<T> | undefined;
  prefix(count: number): number;
  indexAt(offset: number): number;
  uniform?: boolean;
  pending?: Set<Element>;
  measure?(
    state: WindowState,
    parent: Element,
    view: Window,
    observer: ResizeObserver | undefined,
    viewportHeight: number,
  ): boolean;
}

function warnWindowKey(key: unknown, index: number) {
  warnDuplicateKey(key, index, 'virtualEach()');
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
      warnWindowKey(key, i);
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
  snapshot?: typeof keyedSnapshot,
  sample?: typeof sampleHeight,
): WindowHeights {
  // Fragment windows diff the last observed roots. Inferred windows need
  // only the new roots awaiting their first measurement.
  let roots = new Set<Element>();
  let keys: unknown[];
  let measured: Map<unknown, number> | undefined;
  let tree: Float64Array | undefined;

  const sizes: number[] = [];

  // Rebuild in linear time only when keys move or the estimate changes.
  // Zeroed slots represent rows at the estimated stride.
  function rebuildTree() {
    tree = undefined;
    if (!measured?.size) return;
    for (let i = 1; i <= keys.length; i++) {
      const delta = (measured.get(keys[i - 1]) ?? estimate) - estimate;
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
    if (snapshot ? previous && Math.abs(delta) < 0.5 : !delta) return false;

    if (!snapshot && height === estimate) {
      measured!.delete(key);
      if (!measured!.size) {
        tree = measured = undefined;
        return true;
      }
    } else {
      (measured ??= new Map()).set(key, height);
      const next = !heights.start && !previous && sample?.(measured, keys.length);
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
    pending: snapshot ? undefined : roots,
    get estimate() {
      return estimate;
    },
    rebuild(input, getKey) {
      // AOT proved every snapshot is a frozen subset of the same distinct
      // records. Use record identity to retain exceptions through filters.
      const data = snapshot?.(input, getKey, measured);
      keys = data?.keys ?? input;
      // Do not associate old DOM with new data after a failed reconcile.
      heights.uniform = false;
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
      if (!tree) return offset / estimate;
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
      // The range only needs floor and ceil. A nonzero remainder means
      // the viewport edge lies inside this row.
      return offset > 0 ? index + 0.5 : index;
    },
    measure({ entries, head = 0 }, parent, view, observer, viewportHeight) {
      heights.uniform = false;
      if (heights.start < 0) return false;
      // Fragment roots can change under a retained key. Track them as we measure.
      const next = snapshot && observer && new Set<Element>();
      const count = entries.length;
      let changed = false;
      let uniform: number | undefined;
      let tight = !!observer;
      const gap =
        viewportHeight && count && (parseFloat(view.getComputedStyle(parent).rowGap) || 0);
      let nextTop: number | undefined;
      for (let i = count - 1; i >= 0; i--) {
        // A measured neighbour is the next row in DOM order, including
        // across a ring wrap. No need to rotate either backing array.
        const entry = entries[(head + i) % count];
        const nodes = 'nodeType' in entry ? undefined : entry.nodes;
        let top = Infinity,
          bottom = -Infinity;
        let last: Element | undefined;
        for (let j = 0; j < (nodes?.length ?? 1); j++) {
          const node = nodes ? nodes[j] : (entry as Element);
          if (node.nodeType !== 1) continue;
          const row = node as Element;
          if (next) {
            next.add(row);
            if (!roots.delete(row)) observer!.observe(row);
          } else if (observer && roots.delete(row)) {
            observer.observe(row, ROW_BOX);
          }
          if (!viewportHeight) continue;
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
        if ((uniform ??= height) !== height) uniform = 0;
        sizes[i] = height;
      }
      if (next) {
        for (const row of roots) observer!.unobserve(row);
        roots = next;
      }
      // Subpixel differences compound over long lists. Only calibrate
      // at the start, never from a distant block of locally uniform rows.
      if (
        !heights.start &&
        count >= EACH_WINDOW_OVERSCAN &&
        uniform! >= 1 &&
        uniform !== estimate
      ) {
        estimate = uniform!;
        tree = measured = undefined;
        return true;
      }
      if (!snapshot && !measured && uniform === estimate) {
        heights.uniform = tight;
        return false;
      }
      for (let i = 0; i < count; i++) {
        const height = sizes[i];
        if (height > 0 && height < Infinity && correct(heights.start + i, Math.max(1, height)))
          changed = true;
      }
      return changed;
    },
  };
  return heights;
}

function createEachSpacer(
  parent: Node,
  host?: string,
  old?: HTMLElement,
  controls?: typeof scoped,
) {
  const name = (parent as Element).localName ?? host ?? '';
  const tag = /^[uo]l$/.test(name) ? 'li' : /^t(body|head|foot)$/.test(name) ? 'tr' : 'div';
  if (old?.localName === tag) return old;
  // The parent is the detached list fragment or the mounted host element.
  const spacer = parent.ownerDocument!.createElement(tag);
  spacer.setAttribute('aria-hidden', 'true');
  spacer.setAttribute('data-purity-window-spacer', '');
  const reset = 'box-sizing:border-box;height:0;padding:0;border:0;';
  spacer.style.cssText =
    reset +
    'display:block;flex:none;min-height:0;margin:0;list-style:none;overflow:hidden;pointer-events:none;';
  if (tag === 'tr') {
    spacer.style.display = 'table-row';
    const cell = (spacer as HTMLTableRowElement).insertCell();
    cell.colSpan = 1000;
    cell.style.cssText = reset;
  }
  if (old) {
    sizeEachSpacer(spacer, parseFloat(old.style.height));
    old.replaceWith(spacer);
    controls?.replace(old, spacer);
  }
  return spacer;
}

function sizeEachSpacer(spacer: HTMLElement, height: number): void {
  const value = `${Math.max(0, height)}px`;
  for (
    let node: HTMLElement | null = spacer;
    node;
    node = node.firstElementChild as HTMLElement | null
  )
    node.style.minHeight = node.style.height = value;
}

function findEachScrollport(parent: Element, view: Window): HTMLElement | undefined {
  let current: Element | null | undefined = parent;
  while (current) {
    const style = view.getComputedStyle(current);
    // Resolved dimensions can force layout. Only read them on scroll candidates.
    if (/^(auto|scroll|overlay)$/.test(style.overflowY)) {
      if (
        (style.height || 'auto') !== 'auto' ||
        (style.maxHeight || 'none') !== 'none' ||
        current.scrollHeight > current.clientHeight
      )
        return current as HTMLElement;
    }
    current = current.parentElement ?? (current.parentNode as ShadowRoot | null)?.host;
  }
}

type WindowRenderer = <T>(
  listAccessor: (() => readonly T[]) | readonly T[],
  mapFn: EachMapFn<T, Node | DocumentFragment | string | SSRHtml>,
  keyFn?: (item: T, index: number) => unknown,
) => DocumentFragment;

// The strict client compiler can supply a one-row edit for a proven window.
// With no edit, restore DOM order before the ordinary disposer runs.
type WindowSlide = <T>(
  state: EachState<T> & WindowState,
  ...change:
    | []
    | [
        items: T[],
        start: number,
        end: number,
        previous: number,
        bottom: HTMLElement,
        key: (item: T, index: number) => unknown,
        rows: ReturnType<typeof eachRowOps<T>>,
      ]
) => boolean;

type ElementUpdate = <T>(
  state: { entries: Element[]; keys: unknown[]; keyToEntry: Map<unknown, Element>; head?: number },
  items: T[],
  start: number,
  end: number,
  previous: number,
  bottom: HTMLElement,
  key: (item: T, index: number) => unknown,
  render: (item: T) => Element,
  observe: (row: Element) => void,
  release: (row: Element) => void,
) => void;

// Only scoped windows can hydrate, replace owned roots or reconcile fragments.
// Pass those dependencies together so display-only applications can omit them.
const scoped = {
  track: trackEntry,
  release: disposeEntry,
  warnDuplicateKey: warnWindowKey,
  ops: eachRowOps,
  reconcile: reconcileEach,
  dispose: registerEachAutoDispose,
  replace: replaceOwnedNode,
};

function windowRenderer(
  controls: typeof scoped | undefined,
  createHeights: () => WindowHeights,
  host?: string,
  visible?: number,
  slide?: WindowSlide,
  direct?: DirectRow,
  elements?: ElementUpdate,
): WindowRenderer {
  const adapter: EachHydrationAdapter = {
    ...controls!,
    finish(eachState, getList, mapFn, getKey, containerNode, endMarker) {
      // AOT knows the host before the fragment is attached. Recheck the
      // actual parent at mount in case the fragment has been moved.
      let top = createEachSpacer(containerNode, host);
      let bottom = top.cloneNode(true) as HTMLElement;
      const firstNode = eachState.entries[0]?.nodes[0];
      containerNode.insertBefore(
        top,
        firstNode?.parentNode === containerNode ? firstNode : endMarker,
      );
      containerNode.insertBefore(bottom, endMarker);
      let schedule: (() => void) | undefined;
      const heights = createHeights();
      // A source change invalidates the measured window. Its next measurement
      // observes only surviving roots. Uniform scrolls subscribe new rows directly.
      let observer: ResizeObserver | undefined;
      // A compiled viewport can only reduce the detached window. Always check
      // the actual range on attach because style and scroll position can differ.
      let from = 0;
      let to = Math.min(
        EACH_WINDOW_INITIAL_ROWS,
        (visible || EACH_WINDOW_INITIAL_ROWS) + EACH_WINDOW_OVERSCAN,
        Math.max(EACH_WINDOW_OVERSCAN, Math.ceil(EACH_WINDOW_INITIAL_HEIGHT / heights.estimate)),
      );
      // Publish the source and both range bounds together, without allocating
      // a new range tuple or row adapters on each scroll.
      let data: WindowData<any>;
      let offset: number;
      let revision = 0;
      const changed = itemSignalInternal(0);
      // A uniform scroll observes its entering row immediately. During a
      // filter, only observe roots that survive until the next measurement.
      const pending = heights.pending;
      const observe = (row: Element) => {
        if (heights.uniform) observer!.observe(row, ROW_BOX);
        else pending?.add(row);
      };
      const release = (row: Element) => {
        if (pending && (heights.uniform || !pending.delete(row))) observer?.unobserve(row);
      };
      const ops = controls?.ops(mapFn, direct);
      const position = (i: number) => data.indices?.[i] ?? i;
      const windowKey = (item: any, index: number) =>
        data.keys ? data.keys[offset + index] : getKey(item, offset + index);
      const rows: ReturnType<typeof eachRowOps> | undefined = ops && {
        create(item, index) {
          const entry = ops.create(item, position(offset + index));
          observe(entry.nodes[0] as Element);
          return entry;
        },
        update: (entry, item, index) => ops.update(entry, item, position(offset + index)),
        release(entry) {
          release(entry.nodes[0] as Element);
          ops.release(entry);
        },
      };
      const disposeItems = watchEffectInternal(() => {
        const items = getList() || [];
        data = heights.rebuild?.(items, getKey) ?? { items };
        // A clear followed by a refill can occur before the next measurement.
        if (!data.items.length) {
          to -= from;
          from = 0;
        }
        changed(++revision);
      });

      try {
        watchEffectInternal(() => {
          changed();
          const items = data.items;
          const container = bottom.parentNode;
          if (!container) return;
          const length = items.length;
          const end = Math.min(length, to);
          offset = from >= length ? Math.max(0, length - to + from) : from;
          if (elements)
            elements(
              eachState as unknown as Parameters<ElementUpdate>[0],
              items,
              offset,
              end,
              heights.start,
              bottom,
              getKey,
              mapFn as (item: unknown) => Element,
              observe,
              release,
            );
          else if (!slide?.(eachState, items, offset, end, heights.start, bottom, getKey, rows!))
            controls!.reconcile(
              eachState,
              items.slice(offset, end),
              container,
              bottom,
              windowKey,
              rows!,
            );
          sizeEachSpacer(top, heights.prefix(offset));
          sizeEachSpacer(bottom, heights.prefix(length) - heights.prefix(end));
          heights.start = offset;
          schedule?.();
        });
      } catch (error) {
        disposeItems();
        throw error;
      }

      // Undefined while waiting for attachment, null after disposal.
      let cleanup: (() => void) | undefined | null;
      let pendingObserver: MutationObserver | undefined;
      const ownerCtx = getCurrentContext();

      const initialize = () => {
        const parentNode = top.parentNode;
        const doc = top.ownerDocument;
        const view = doc.defaultView;
        if (cleanup !== undefined || !parentNode || !view) return;
        if (!ownerCtx && !top.isConnected) {
          if (!pendingObserver && view.MutationObserver) {
            pendingObserver = new view.MutationObserver(initialize);
            pendingObserver.observe(parentNode, { childList: true });
            pendingObserver.observe(doc, { childList: true, subtree: true });
          }
          return;
        }
        const parent = top.parentElement ?? (parentNode as ShadowRoot).host;
        if (!parent) return;
        pendingObserver?.disconnect();
        pendingObserver = undefined;
        top = createEachSpacer(parent, host, top, controls);
        bottom = createEachSpacer(parent, host, bottom, controls);

        const scrollport = findEachScrollport(parent, view);
        const viewport = scrollport ?? view;
        let frame: number | undefined;
        const useFrame = !!view.requestAnimationFrame;

        const y = (node: Element) => node.getBoundingClientRect().top;
        let origin = 0;
        const updateRange = () => {
          frame = undefined;
          if (cleanup === null) return;
          const height = scrollport
            ? scrollport.clientHeight
            : view.innerHeight || EACH_WINDOW_INITIAL_HEIGHT;
          const length = data.items.length;
          const viewportTop = scrollport ? y(scrollport) + scrollport.clientTop : 0;
          const scroll = heights.measure ? (scrollport ? scrollport.scrollTop : view.scrollY) : 0;
          let distance = scroll - origin;
          let corrected;
          // A uniform slice ends at its predicted position relative to the
          // scrollport. Re-anchor when the list moves or the space changes.
          if (
            !heights.uniform ||
            y(bottom) !==
              viewportTop - distance + (heights.start + eachState.entries.length) * heights.estimate
          ) {
            distance = viewportTop - y(top);
            origin = scroll - distance;
            corrected = heights.measure?.(eachState, parent, view, observer, height);
          }
          if (!height) return;
          const start = Math.max(
            0,
            Math.min(length, Math.floor(heights.indexAt(distance))) - EACH_WINDOW_OVERSCAN,
          );
          // An empty list has no height exceptions. Retain enough capacity
          // for a refill even if the previous scroll offset was far away.
          const end = Math.min(
            length || Infinity,
            Math.ceil(heights.indexAt(length ? Math.max(0, distance + height) : height)) +
              EACH_WINDOW_OVERSCAN,
          );
          if (corrected || start !== from || end !== to) {
            from = start;
            to = end;
            changed(++revision);
          }
        };
        schedule = () => {
          frame ??= useFrame
            ? view.requestAnimationFrame(updateRange)
            : view.setTimeout(updateRange, 16);
        };
        const matchesRow = (e: ResizeObserverEntry) =>
          e.target.parentNode === parentNode &&
          e.borderBoxSize?.[0]?.blockSize === heights.estimate;
        observer =
          view.ResizeObserver &&
          new view.ResizeObserver((entries) => {
            // Border boxes exclude margins. Check the aggregate separately.
            if (heights.uniform && entries.every(matchesRow)) return;
            heights.uniform = false;
            schedule!();
          });
        viewport.addEventListener('scroll', schedule);
        view.addEventListener('resize', schedule);
        observer?.observe(parent);
        if (scrollport && scrollport !== parent) observer?.observe(scrollport);

        cleanup = () => {
          viewport.removeEventListener('scroll', schedule!);
          view.removeEventListener('resize', schedule!);
          observer?.disconnect();
          observer = undefined;
          if (frame !== undefined) {
            if (useFrame) view.cancelAnimationFrame(frame);
            else view.clearTimeout(frame);
          }
        };
        updateRange();
      };
      queueMicrotask(initialize);

      addDisposer(() => {
        pendingObserver?.disconnect();
        cleanup?.();
        cleanup = null;
        slide?.(eachState);
      });
      controls?.dispose(eachState, endMarker, rows!.release, () => {
        top.remove();
        bottom.remove();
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
  slide?: WindowSlide,
  direct?: DirectRow,
): typeof virtualEach {
  return windowRenderer(scoped, () => measuredHeights(height), host, visible, slide, direct);
}

/** @internal Strict client AOT. The containing host owns all display roots. */
export function elementEach(
  height: number,
  host: 'ul' | 'tbody' | undefined,
  visible: number,
  update: ElementUpdate,
): typeof virtualEach {
  return windowRenderer(
    undefined,
    () => measuredHeights(height),
    host,
    visible,
    undefined,
    undefined,
    update,
  );
}

/** @internal Strict client AOT. Dense arrays with stable unique keys and a
 * constant row stride need neither a full key pass nor row measurements. */
export function fixedEach(
  height: number,
  host?: 'ul' | 'tbody',
  visible?: number,
): typeof virtualEach {
  return windowRenderer(
    scoped,
    () => ({
      start: 0,
      estimate: height,
      prefix: (count) => count * height,
      indexAt: (offset) => offset / height,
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
export const virtualEach = /* @__PURE__ */ windowRenderer(scoped, () =>
  measuredHeights(EACH_WINDOW_ESTIMATED_ROW_HEIGHT, keyedSnapshot, sampleHeight),
);
