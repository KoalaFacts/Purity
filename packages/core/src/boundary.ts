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
import { ENABLE_SSR, isHydratingPassive, type RawTextSpan } from './hooks.ts';
import { HostedContext } from './hosted-context.ts';
import type { CustomHydrator } from './runtime/hydrate-runtime.ts';
import { getSSRRenderContext, ssrMarkup } from './ssr/state.ts';

/** Fallback view: receives the error and a `reset()` that renders the view again. */
export type ErrorFallback = (error: unknown, reset: () => void) => unknown;

type HydrateHelpers = {
  inflate: Parameters<CustomHydrator>[2];
  isDef: Parameters<CustomHydrator>[3];
  enter: Parameters<CustomHydrator>[4];
  exit: Parameters<CustomHydrator>[5];
  inflateMatch: Parameters<CustomHydrator>[6];
  inflateEach: Parameters<CustomHydrator>[7];
};

function parseSSRErrorBoundary(contNodes: Node[]): {
  side: 'v' | 'f' | null;
  inner: Node[];
  boundaryNodes: Node[];
} {
  let side: 'v' | 'f' | null = null;
  const inner: Node[] = [];
  const boundaryNodes: Node[] = [];
  let i = 0;
  while (i < contNodes.length) {
    const n = contNodes[i]!;
    if (n.nodeType === 8) {
      const d = (n as Comment).data;
      if (d === 'eb:v' || d === 'eb:f') {
        side = d[3] as 'v' | 'f';
        boundaryNodes.push(n);
        i++;
        break;
      }
    }
    i++;
  }
  if (side === null) return { side: null, inner: contNodes.slice(), boundaryNodes };
  let depth = 1;
  while (i < contNodes.length) {
    const n = contNodes[i]!;
    if (n.nodeType === 8) {
      const d = (n as Comment).data;
      if (d === 'eb:v' || d === 'eb:f' || d === 'eb') depth++;
      else if (d === '/eb' && --depth === 0) {
        boundaryNodes.push(n);
        i++;
        break;
      }
    }
    inner.push(n);
    i++;
  }
  return { side, inner, boundaryNodes };
}

const detachNodes = (nodes: Node[]): void => {
  for (let i = 0; i < nodes.length; i++) nodes[i]!.parentNode?.removeChild(nodes[i]!);
};

const adoptInto = (
  content: unknown,
  nodes: Node[],
  before: Node,
  h: HydrateHelpers,
  isActive: () => boolean,
): Node[] => {
  if (h.isDef(content)) {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < nodes.length; i++) frag.appendChild(nodes[i]!);
    h.inflate(content, frag, false, nodes.length === 0);
    if (!isActive()) return [];
    const inserted = Array.from(frag.childNodes);
    before.parentNode!.insertBefore(frag, before);
    return inserted;
  }
  if (content && typeof content === 'object') {
    const obj = content as {
      __purity_deferred_match__?: unknown;
      __purity_deferred_each__?: unknown;
    };
    if (obj.__purity_deferred_match__ === true || obj.__purity_deferred_each__ === true) {
      for (let i = 0; i < nodes.length; i++) before.parentNode!.insertBefore(nodes[i]!, before);
      (obj.__purity_deferred_each__ === true ? h.inflateEach : h.inflateMatch)(
        content,
        nodes,
        before,
      );
      return isActive() ? nodes.slice() : [];
    }
  }
  if (
    content != null &&
    !(content instanceof Node) &&
    nodes.length === 1 &&
    nodes[0]!.nodeType === 3 &&
    (nodes[0] as Text).data === String(content)
  ) {
    before.parentNode!.insertBefore(nodes[0]!, before);
    return [nodes[0]!];
  }
  detachNodes(nodes);
  if (content == null) return [];
  const node = content instanceof Node ? content : document.createTextNode(String(content));
  const out = node instanceof DocumentFragment ? Array.from(node.childNodes) : [node];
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

  const clear = (): void => {
    const prev = current;
    current = null;
    if (prev) unmountContext(prev);
    detachNodes(shownNodes);
    shownNodes = [];
    // Detached markers have no siblings; ChildNode.remove() is a no-op there.
    for (let node = start.nextSibling; node && node !== end; node = start.nextSibling) {
      (node as ChildNode).remove();
    }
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
      if (!skipInsert && content != null) {
        const node = content instanceof Node ? content : document.createTextNode(String(content));
        shownNodes = node instanceof DocumentFragment ? Array.from(node.childNodes) : [node];
        end.parentNode!.insertBefore(node, end);
      }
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
    clear();
    let shown: ComponentContext | null = null;
    // Only the fallback that is still shown can reset; a stale reset is a no-op.
    const reset = (): void => {
      if (disposed || current !== shown) return;
      clear();
      renderView();
    };
    const fbOwner = pushAttempt(null);
    shown = fbOwner;
    let content: unknown;
    let adopted = false;
    let fbFailed = false;
    let fbErr: unknown;
    try {
      if (adoptNodes && h) {
        h.enter();
        try {
          content = fallback(error, reset);
        } finally {
          h.exit();
        }
        if (current === fbOwner) {
          shownNodes = adoptInto(content, adoptNodes, end, h, () => current === fbOwner);
          adopted = true;
        }
      } else {
        content = fallback(error, reset);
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
        h.enter();
        try {
          content = view();
        } finally {
          h.exit();
        }
        if (current === attempt) {
          shownNodes = adoptInto(content, inner, end, h, () => current === attempt);
          adopted = true;
        }
      } else {
        content = view();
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

  if (isHydratingPassive()) {
    attachDisposer();
    const _h: CustomHydrator = (
      contNodes,
      closeMarker,
      inflate,
      isDef,
      enter,
      exit,
      inflateMatch,
      inflateEach,
    ) => {
      const boundary = parseSSRErrorBoundary(contNodes);
      const p = closeMarker.parentNode!;
      p.insertBefore(start, closeMarker);
      p.insertBefore(end, closeMarker);
      detachNodes(boundary.boundaryNodes);
      renderView(boundary.side, boundary.inner, {
        inflate,
        isDef,
        enter,
        exit,
        inflateMatch,
        inflateEach,
      });
    };
    return { __purity_deferred_match__: true, _h } as unknown as DocumentFragment;
  }

  const fragment = document.createDocumentFragment();
  fragment.appendChild(start);
  fragment.appendChild(end);
  renderView();
  attachDisposer();
  return fragment;
}

function noop(): void {}
