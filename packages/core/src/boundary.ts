// ---------------------------------------------------------------------------
// errorBoundary(view, fallback) — error fallback with reset & SSR hydration
// (ADR 0056)
//
// Opt-in entry `@purityjs/core/boundary`. Errors from the view's render and
// from later scheduled runs of its watches/effects (a template binding reading
// a computed that throws, for example) replace the view's DOM with
// `fallback(error, reset)`. While that fallback is shown, `reset()` disposes it
// and renders the view again. A throwing fallback goes to the next outer
// boundary or the component's `onError` chain. Event-handler errors are not
// caught. During SSR, marks which branch rendered (`<!--eb:v-->` / `<!--eb:f-->`)
// so `hydrate()` adopts the surviving DOM and activates recovery.
// ---------------------------------------------------------------------------

import {
  ComponentContext,
  disposeScope,
  getCurrentComponent,
  getCurrentContext,
  popContext,
  pushContext,
} from '@purityjs/signals';
import { scheduleMountCallbacks, unmountContext } from './component.ts';
import { ENABLE_SSR, isHydratingPassive, type RawTextSpan, withHydrationHook } from './hooks.ts';
import { HostedContext } from './hosted-context.ts';
import type { DeferredTemplate, HydrateFactory } from './runtime/hydrate-runtime.ts';
import { getSSRRenderContext, ssrMarkup } from './ssr/state.ts';

/** Fallback view: receives the error and a `reset()` that renders the view again. */
export type ErrorFallback = (error: unknown, reset: () => void) => unknown;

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

/**
 * Render `view`; if it throws while rendering, or one of its watches throws
 * later, replace its DOM with `fallback(error, reset)`.
 *
 * On the server the view renders inside `try`/`catch` with `<!--eb:v-->` or
 * `<!--eb:f-->` markers so `hydrate()` adopts the rendered side and keeps
 * reactive recovery active on the client.
 */
export function errorBoundary(view: () => unknown, fallback: ErrorFallback): DocumentFragment {
  if (ENABLE_SSR && getSSRRenderContext()) {
    const spans: RawTextSpan[] = [];
    let side = 'v';
    let out: unknown;
    try {
      out = view();
    } catch (error) {
      side = 'f';
      out = fallback(error, noop);
    }
    const prefix = `<!--eb:${side}-->`;
    return ssrMarkup.markSSRHtml(
      `${prefix}${ssrMarkup.valueToHtml(out, spans, prefix.length)}<!--/eb-->`,
      spans,
    ) as unknown as DocumentFragment;
  }

  const start = document.createComment('eb');
  const end = document.createComment('/eb');
  const parent = getCurrentComponent();
  const owner = getCurrentContext();
  let current: ComponentContext | null = null;
  let shownNodes: Node[] = [];
  let disposed = false;

  const clear = (keepNodes = false): void => {
    const prev = current;
    current = null;
    if (prev) unmountContext(prev);
    if (!keepNodes) {
      detachNodes(shownNodes);
      // Detached markers have no siblings; ChildNode.remove() is a no-op there.
      for (let node = start.nextSibling; node && node !== end; node = start.nextSibling) {
        (node as ChildNode).remove();
      }
    }
    shownNodes = [];
  };

  // Each attempt (view or fallback) gets its own owner whose error parent is
  // the surrounding component, so a fallback failure escapes this boundary.
  // It forwards host fields to that component, so slot(), css(), internals(),
  // custom states and form hooks inside the boundary see the real host.
  const pushAttempt = (handle: ((error: unknown) => void) | null): ComponentContext => {
    const attempt = parent
      ? (new HostedContext(parent) as ComponentContext)
      : new ComponentContext();
    attempt.parent = parent;
    if (handle) attempt.errorHandlers = [handle];
    current = attempt;
    pushContext(attempt);
    return attempt;
  };

  // Insert the attempt's content (unless already adopted in place), or, when
  // the attempt was replaced while it rendered (a nested failure or a reset
  // from inside the fallback), release what it registered after teardown.
  const show = (attempt: ComponentContext, content: unknown, skipInsert = false): void => {
    if (current === attempt) {
      if (!skipInsert) shownNodes = insertContent(content, end);
      attempt._isMounted = true;
      scheduleMountCallbacks(attempt);
      return;
    }
    const children = attempt.children;
    attempt.children = null;
    if (children) for (let i = 0; i < children.length; i++) unmountContext(children[i]);
    attempt.mounted = null;
    disposeScope(attempt);
  };

  const finishAdopt = (
    attempt: ComponentContext,
    content: unknown,
    nodes: Node[],
    h: HydrateHelpers,
  ): boolean => {
    if (current !== attempt) {
      detachNodes(nodes);
      return true;
    }
    const collect = (): void => {
      if (current !== attempt) return;
      shownNodes = [];
      for (let n = start.nextSibling; n && n !== end; n = n.nextSibling) shownNodes.push(n);
    };
    const hostParent = end.parentNode!;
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
        if (empty && current === attempt) hostParent.insertBefore(frag, end);
        collect();
        return true;
      }
      if (obj.__purity_deferred_match__ === true || obj.__purity_deferred_each__ === true) {
        (obj.__purity_deferred_each__ === true ? h.inflateEach : h.inflateMatch)(
          content,
          nodes,
          end,
        );
        collect();
        return true;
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
      return true;
    }
    detachNodes(nodes);
    shownNodes = insertContent(content, end);
    return true;
  };

  const fail = (
    failed: ComponentContext,
    error: unknown,
    adoptNodes?: Node[],
    h?: HydrateHelpers,
  ): void => {
    // A stale attempt (already replaced or disposed) has nothing left to show.
    if (disposed || current !== failed) {
      if (adoptNodes) detachNodes(adoptNodes);
      return;
    }
    clear(!!adoptNodes);
    let shown: ComponentContext | null = null;
    // Only the fallback that is still shown can reset; a stale reset is a no-op.
    const reset = (): void => {
      if (disposed || current !== shown) return;
      clear();
      runWithHydration(renderView, false);
    };
    const fbOwner = pushAttempt(null);
    shown = fbOwner;
    let content: unknown;
    let adopted = false;
    let fbFailed = false;
    let fbErr: unknown;
    try {
      if (adoptNodes && h) {
        content = runWithHydration(() => fallback(error, reset), true);
        adopted = finishAdopt(fbOwner, content, adoptNodes, h);
      } else {
        content = runWithHydration(() => fallback(error, reset), false);
      }
    } catch (fallbackError) {
      fbFailed = true;
      fbErr = fallbackError;
    } finally {
      popContext();
    }
    if (fbFailed) {
      if (adoptNodes) detachNodes(adoptNodes);
      if (current === shown) clear();
      if (parent) parent._handleError(fbErr);
      else throw fbErr;
      return;
    }
    show(shown, adopted ? null : content, adopted);
  };

  const renderView = (side?: 'v' | 'f' | null, inner?: Node[], h?: HydrateHelpers): void => {
    let attempt: ComponentContext | null = null;
    const handle = (error: unknown): void => fail(attempt!, error);
    attempt = pushAttempt(handle);
    let content: unknown = null;
    let adopted = false;
    let viewFailed = false;
    let viewErr: unknown;
    try {
      if (side === 'v' && h && inner) {
        content = runWithHydration(view, true);
        adopted = finishAdopt(attempt, content, inner, h);
      } else {
        content = runWithHydration(view, false);
        if (inner) detachNodes(inner);
      }
    } catch (error) {
      viewFailed = true;
      viewErr = error;
    } finally {
      popContext();
    }
    if (viewFailed) {
      // After a nested failure already replaced this attempt, the render's own
      // throw is a consequence of it; show() releases the attempt's late work.
      if (current === attempt) {
        if (side === 'f' && inner && h) fail(attempt, viewErr, inner, h);
        else {
          if (inner) detachNodes(inner);
          fail(attempt, viewErr);
        }
        return;
      }
      if (inner) detachNodes(inner);
      show(attempt, null, true);
      return;
    }
    show(attempt, adopted ? null : content, adopted);
  };

  const attachDisposer = (): void => {
    if (owner) {
      (owner.disposers ??= []).push(() => {
        disposed = true;
        clear();
        start.remove();
        end.remove();
      });
    }
  };

  const mountLive = (): DocumentFragment => {
    const fragment = document.createDocumentFragment();
    fragment.appendChild(start);
    fragment.appendChild(end);
    renderView();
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
          if (d === '/eb') break;
          if (d === 'eb:v' || d === 'eb:f') {
            side = d[3] as 'v' | 'f';
            depth = 1;
            inner.length = 0;
            boundaryNodes.push(n);
          } else {
            inner.push(n);
          }
        } else if (d === 'eb:v' || d === 'eb:f' || d === 'eb') {
          depth++;
          inner.push(n);
        } else if (d === '/eb' && --depth === 0) {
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
      renderView(side, inner, { inflate, inflateMatch, inflateEach });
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

function noop(): void {}
