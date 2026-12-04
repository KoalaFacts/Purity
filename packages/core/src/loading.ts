// ---------------------------------------------------------------------------
// loading(view, fallback) & reveal(view, options) — client/SSR loading boundary
// with sibling reveal coordination and in-place hydration adoption
// (ADR 0057, SV2-004)
// ---------------------------------------------------------------------------

import {
  ComponentContext,
  disposeScope,
  getCurrentComponent,
  getCurrentContext,
  popContext,
  pushContext,
  watch,
} from '@purityjs/signals';
import { isPending } from './async.ts';
import { scheduleMountCallbacks, unmountContext } from './component.ts';
import { ENABLE_SSR, isHydratingPassive, type RawTextSpan, withHydrationHook } from './hooks.ts';
import { HostedContext } from './hosted-context.ts';
import type { DeferredTemplate, HydrateFactory } from './runtime/hydrate-runtime.ts';
import { getSSRRenderContext, type SSRRevealGroup, ssrMarkup } from './ssr/state.ts';

/** Order in which sibling `loading()` boundaries under `reveal()` appear. */
export type RevealOrder = 'forwards' | 'backwards' | 'together';

/** Fallback visibility policy for waiting boundaries under `reveal()`. */
export type RevealTail = 'collapsed' | 'hidden';

/** Options controlling `reveal()` coordination order and waiting fallbacks. */
export interface RevealOptions {
  order?: RevealOrder;
  tail?: RevealTail;
}

interface RevealEntry {
  state: 'init' | 'pending' | 'ready' | 'done';
  revealNow(): void;
  showFallback(): void;
  hideFallback(): void;
}

interface RevealGroup {
  entries: RevealEntry[];
  initializing: boolean;
  flush(): void;
}

type HydrateHelpers = {
  inflate: Parameters<HydrateFactory>[3];
  inflateMatch: Parameters<HydrateFactory>[6];
  inflateEach: Parameters<HydrateFactory>[5];
};

const runWithHydration = <T>(fn: () => T, active: boolean): T =>
  withHydrationHook ? withHydrationHook(fn, active) : fn();

const detachNodes = (nodes: Node[]): void => {
  for (let i = 0; i < nodes.length; i++) nodes[i]!.parentNode?.removeChild(nodes[i]!);
};

const insertContent = (content: unknown, before: Node): Node[] => {
  if (content == null) return [];
  const node = content instanceof Node ? content : document.createTextNode(String(content));
  const out = node instanceof DocumentFragment ? [...node.childNodes] : [node];
  before.parentNode!.insertBefore(node, before);
  return out;
};

let activeReveal: RevealGroup | null = null;

function withRevealScope<T>(scope: RevealGroup | null, fn: () => T): T {
  const prev = activeReveal;
  activeReveal = scope;
  try {
    return fn();
  } finally {
    activeReveal = prev;
  }
}

/**
 * Coordinate when sibling `loading()` boundaries inside `view` reveal their
 * settled views and how waiting fallbacks are shown.
 *
 * Sibling coordination runs after `view` finishes evaluating (and after its
 * `hydrate()` pass when hydrating). Nested `loading()` calls inside a boundary's
 * own view/fallback belong only to any inner `reveal()`.
 */
export function reveal<T>(view: () => T, options?: RevealOptions): T {
  if (ENABLE_SSR) {
    const ssrCtx = getSSRRenderContext();
    if (ssrCtx) {
      if (!ssrCtx.streamingMode) return view();
      const group: SSRRevealGroup = {
        order: options?.order ?? 'forwards',
        tail: options?.tail,
        memberIds: [],
      };
      const stack = (ssrCtx.revealGroupStack ??= []);
      (ssrCtx.revealGroups ??= []).push(group);
      stack.push(group);
      try {
        return view();
      } finally {
        stack.pop();
      }
    }
  }

  const order: RevealOrder = options?.order ?? 'forwards';
  const tail = options?.tail;
  const entries: RevealEntry[] = [];
  let flushing = false;
  let dirty = false;

  const group: RevealGroup = {
    entries,
    initializing: true,
    flush(): void {
      if (group.initializing || entries.some((e) => e.state === 'init')) return;
      if (flushing) {
        dirty = true;
        return;
      }
      flushing = true;
      try {
        do {
          dirty = false;
          const n = entries.length;
          const step = order === 'backwards' ? -1 : 1;
          const startIdx = order === 'backwards' ? n - 1 : 0;

          if (order !== 'together' || !entries.some((e) => e.state === 'pending')) {
            for (let i = startIdx; i >= 0 && i < n; i += step) {
              const e = entries[i]!;
              if (e.state === 'done') continue;
              if (e.state === 'pending') break;
              e.state = 'done';
              e.revealNow();
            }
          }

          let shownCollapsed = false;
          for (let i = startIdx; i >= 0 && i < n; i += step) {
            const e = entries[i]!;
            if (e.state === 'done') continue;
            if (tail === 'hidden' || (tail === 'collapsed' && shownCollapsed)) {
              e.hideFallback();
            } else {
              e.showFallback();
              shownCollapsed = true;
            }
          }
        } while (dirty);
      } finally {
        flushing = false;
      }
    },
  };

  try {
    return withRevealScope(group, view);
  } finally {
    group.initializing = false;
    group.flush();
  }
}

/**
 * Render `view`; while its first render reads an unresolved `asyncCompute()`
 * value, show `fallback()` instead and render `view` again when the value
 * settles.
 *
 * On the server the view renders inside `try`/`catch` with `<!--ld:v-->` or
 * `<!--ld:f-->` markers so `hydrate()` adopts the rendered side in place and
 * preserves client loading coordination.
 */
export function loading(view: () => unknown, fallback: () => unknown): DocumentFragment {
  if (ENABLE_SSR && getSSRRenderContext()) {
    const spans: RawTextSpan[] = [];
    let side = 'v';
    let out: unknown;
    try {
      out = view();
    } catch (error) {
      if (!isPending(error)) throw error;
      side = 'f';
      out = fallback();
    }
    const prefix = `<!--ld:${side}-->`;
    return ssrMarkup.markSSRHtml(
      `${prefix}${ssrMarkup.valueToHtml(out, spans, prefix.length)}<!--/ld-->`,
      spans,
    ) as unknown as DocumentFragment;
  }

  const start = document.createComment('ld');
  const end = document.createComment('/ld');
  const parent = getCurrentComponent();
  const owner = getCurrentContext();
  const group = activeReveal;

  // The owner of what is currently mounted in the DOM.
  let current: ComponentContext | null = null;
  let shownNodes: Node[] = [];
  let showingFallback = false;
  let stop: (() => void) | null = null;
  let disposed = false;
  let staged: [ComponentContext, unknown] | null = null;
  let pendingAdopt: { inner: Node[]; h: HydrateHelpers } | null = null;

  const release = (ctx: ComponentContext): void => {
    unmountContext(ctx);
    ctx.mounted = null;
    disposeScope(ctx);
  };

  const clear = (keepNodes = false): void => {
    const prev = current;
    current = null;
    if (prev) release(prev);
    if (!keepNodes) {
      detachNodes(shownNodes);
      for (let node = start.nextSibling; node && node !== end; node = start.nextSibling) {
        (node as ChildNode).remove();
      }
    }
    shownNodes = [];
  };

  const dropPendingAdopt = (): void => {
    if (pendingAdopt) {
      detachNodes(pendingAdopt.inner);
      pendingAdopt = null;
    }
  };

  // Renders in a fresh owner isolated from any enclosing reveal() group.
  const run = (render: () => unknown): [ComponentContext, unknown] => {
    const ctx = parent ? (new HostedContext(parent) as ComponentContext) : new ComponentContext();
    ctx.parent = parent;
    pushContext(ctx);
    let rendered = false;
    try {
      const content = withRevealScope(null, render);
      rendered = true;
      return [ctx, content];
    } finally {
      popContext();
      if (!rendered) release(ctx);
    }
  };

  const mountOwner = (ctx: ComponentContext): void => {
    ctx._isMounted = true;
    scheduleMountCallbacks(ctx);
  };

  const show = ([ctx, content]: [ComponentContext, unknown]): void => {
    clear();
    current = ctx;
    shownNodes = insertContent(content, end);
    mountOwner(ctx);
  };

  const finishAdopt = (
    ctx: ComponentContext,
    content: unknown,
    nodes: Node[],
    h: HydrateHelpers,
  ): void => {
    clear(true);
    current = ctx;
    const hostParent = end.parentNode!;
    const collect = (): void => {
      if (current !== ctx) return;
      shownNodes = [];
      for (let n = start.nextSibling; n && n !== end; n = n.nextSibling) shownNodes.push(n);
    };
    if (content && typeof content === 'object') {
      const obj = content as Partial<DeferredTemplate> & {
        __purity_deferred_match__?: unknown;
        __purity_deferred_each__?: unknown;
      };
      if (obj.__purity_deferred__ === true) {
        const empty = nodes.length === 0;
        const frag = empty ? document.createDocumentFragment() : hostParent;
        (
          h.inflate as (
            d: DeferredTemplate,
            t: Node,
            s?: boolean,
            c?: boolean,
            st?: Node | null,
          ) => void
        )(obj as DeferredTemplate, frag, false, empty, empty ? undefined : nodes[0]);
        if (empty && current === ctx) hostParent.insertBefore(frag, end);
        collect();
        mountOwner(ctx);
        return;
      }
      if (obj.__purity_deferred_match__ === true || obj.__purity_deferred_each__ === true) {
        (obj.__purity_deferred_each__ === true ? h.inflateEach : h.inflateMatch)(
          content,
          nodes,
          end,
        );
        collect();
        mountOwner(ctx);
        return;
      }
    }
    if (
      content != null &&
      !(content instanceof Node) &&
      nodes.length === 1 &&
      nodes[0]!.nodeType === 3 &&
      (nodes[0] as Text).data === String(content)
    ) {
      shownNodes = [nodes[0]!];
      mountOwner(ctx);
      return;
    }
    detachNodes(nodes);
    shownNodes = insertContent(content, end);
    mountOwner(ctx);
  };

  const entry: RevealEntry = {
    state: isHydratingPassive() ? 'init' : 'done',
    revealNow(): void {
      const ready = staged;
      staged = null;
      showingFallback = false;
      dropPendingAdopt();
      if (ready) show(ready);
    },
    showFallback(): void {
      if (showingFallback) return;
      if (pendingAdopt) {
        const pa = pendingAdopt;
        pendingAdopt = null;
        let rendered: [ComponentContext, unknown];
        try {
          rendered = run(() => runWithHydration(fallback, true));
        } catch (err) {
          detachNodes(pa.inner);
          throw err;
        }
        showingFallback = true;
        finishAdopt(rendered[0], rendered[1], pa.inner, pa.h);
        return;
      }
      showingFallback = true;
      show(run(() => runWithHydration(fallback, false)));
    },
    hideFallback(): void {
      dropPendingAdopt();
      if (!showingFallback) return;
      showingFallback = false;
      clear();
    },
  };
  group?.entries.push(entry);

  const attempt = (side?: 'v' | 'f' | null, inner?: Node[], h?: HydrateHelpers): void => {
    const adoptingView = side === 'v' && h && inner;
    let rendered: [ComponentContext, unknown];
    try {
      rendered = run(() => runWithHydration(view, Boolean(adoptingView)));
      if (adoptingView) {
        finishAdopt(rendered[0], rendered[1], inner, h);
        entry.state = 'done';
        group?.flush();
        return;
      }
    } catch (error) {
      if (adoptingView) clear();
      if (!isPending(error)) {
        if (inner) detachNodes(inner);
        entry.state = 'done';
        group?.flush();
        throw error;
      }
      if (side === 'f' && h && inner) {
        pendingAdopt = { inner, h };
      } else if (inner) {
        detachNodes(inner);
      }
      entry.state = 'pending';
      if (group) group.flush();
      else entry.showFallback();

      const source = error.source;
      // Without a live source (a hand-made PendingError, or a disposed
      // value) nothing will settle: the fallback stays.
      if (!source?.pending()) return;
      let first = true;
      stop = watch(() => {
        if (source.pending() || first) {
          first = false;
          return;
        }
        queueMicrotask(retry);
      });
      return;
    }

    dropPendingAdopt();
    if (inner) detachNodes(inner);
    if (group) {
      if (staged) release(staged[0]);
      staged = rendered;
      entry.state = 'ready';
      group.flush();
    } else {
      showingFallback = false;
      show(rendered);
    }
  };

  const retry = (): void => {
    stop?.();
    stop = null;
    if (disposed) return;
    try {
      attempt();
    } catch (error) {
      if (staged) {
        release(staged[0]);
        staged = null;
      }
      dropPendingAdopt();
      showingFallback = false;
      entry.state = 'done';
      group?.flush();
      clear();
      try {
        if (!parent) throw error;
        parent._handleError(error);
      } catch (unhandled) {
        console.error('[Purity] loading() view threw:', unhandled);
      }
    }
  };

  const attachDisposer = (): void => {
    if (owner) {
      (owner.disposers ??= []).push(() => {
        disposed = true;
        stop?.();
        stop = null;
        if (staged) {
          release(staged[0]);
          staged = null;
        }
        dropPendingAdopt();
        clear();
        start.remove();
        end.remove();
        if (entry.state !== 'done') {
          entry.state = 'done';
          group?.flush();
        }
      });
    }
  };

  const mountLive = (): DocumentFragment => {
    const fragment = document.createDocumentFragment();
    fragment.appendChild(start);
    fragment.appendChild(end);
    attempt();
    return fragment;
  };

  if (isHydratingPassive()) {
    attachDisposer();
    const hydrate: HydrateFactory = (
      _values,
      _watch,
      target,
      inflate,
      _check,
      inflateEach,
      inflateMatch,
      firstNode,
    ) => {
      const inner: Node[] = [];
      const boundaryNodes: Node[] = [];
      let side: 'v' | 'f' | null = null;
      let depth = 0;
      for (let n = firstNode ?? null; n; n = n.nextSibling) {
        const d = n.nodeType === 8 ? (n as Comment).data : '';
        if (!side) {
          if (d === '/ld') break;
          if (d === 'ld:v' || d === 'ld:f') {
            side = d[3] as 'v' | 'f';
            depth = 1;
            inner.length = 0;
            boundaryNodes.push(n);
          } else {
            inner.push(n);
          }
        } else if (d === 'ld:v' || d === 'ld:f' || d === 'ld') {
          depth++;
          inner.push(n);
        } else if (d === '/ld' && --depth === 0) {
          boundaryNodes.push(n);
          break;
        } else {
          inner.push(n);
        }
      }
      const anchor = boundaryNodes[0] ?? firstNode ?? null;
      const endAnchor = boundaryNodes[1] ?? (inner.length ? inner.at(-1)!.nextSibling : anchor);
      target.insertBefore(start, anchor);
      target.insertBefore(end, endAnchor);
      detachNodes(boundaryNodes);
      attempt(side, inner, { inflate, inflateMatch, inflateEach });
      return target;
    };
    return {
      __purity_deferred__: true,
      values: [],
      hydrate,
      create: mountLive,
    } as unknown as DocumentFragment;
  }

  const fragment = mountLive();
  attachDisposer();
  return fragment;
}
