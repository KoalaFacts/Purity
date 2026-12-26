// ---------------------------------------------------------------------------
// Purity CSR Template Runtime (`@purityjs/core/csr-runtime`)
//
// Lean DOM-only runtime helpers imported by client-first AOT templates
// (`purity()` default `hydratable: false`). Zero hydration walker, zero
// deferred-template machinery, zero SSR code.
// ---------------------------------------------------------------------------

import { getCurrentComponent } from '@purityjs/signals';
import { replaceRoots } from '../control/nodes.ts';
import { slotNodesReplaced } from '../hooks.ts';

/** @internal Single-callback effect used by generated client templates. */
export { untracked, watchEffectInternal } from '@purityjs/signals';

/**
 * Shared lazy `<template>` cloner (`__purity_tmpl__`).
 *
 * Parses `html` into an `<HTMLTemplateElement>` on first render, runs optional
 * one-time comment-placeholder-to-Text conversion (`prep`), and caches either
 * the single root `Element` (`singleRoot === 1`, avoiding an outer
 * `DocumentFragment` wrapper allocation on every clone) or the template's
 * `DocumentFragment` (`content`).
 */
export function template(
  html: string,
  singleRoot?: 0 | 1,
  prep?: (content: DocumentFragment) => void,
): () => Node {
  let root: Node | undefined;
  return () => {
    if (!root) {
      const t = document.createElement('template');
      t.innerHTML = html;
      if (prep) prep(t.content);
      root = singleRoot ? t.content.firstChild! : t.content;
    }
    return root.cloneNode(true);
  };
}

/**
 * Shared URL protocol validator (`__purity_url__`) for URL-bearing attributes
 * (`href`, `src`, `action`, `formaction`, `poster`, etc.).
 * Coerces `v` to a string once so stateful `toString()` objects cannot swap to
 * an executable scheme (`javascript:`, `vbscript:`, non-raster `data:`) on a
 * second read.
 */
export function safeUrl(v: unknown): unknown {
  if (v == null || v === false) return v;
  if (v === true) return '';
  const s = String(v);
  // eslint-disable-next-line no-control-regex
  const p = s.replace(/[\u0000-\u0020\u007f]/g, '');
  if (
    /^(?:javascript|vbscript):/i.test(p) ||
    (/^data:/i.test(p) && !/^data:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon);base64,/i.test(p))
  ) {
    throw new Error('[Purity] Unsafe URL binding');
  }
  return s;
}

/**
 * Collect the leaf values of `v` into `out` (`__purity_fl__`), calling a
 * function item once and flattening arrays. `seen` is allocated on the first
 * array, so values without arrays stay allocation-free.
 */
export function flattenValue(v: unknown, out: unknown[], seen: WeakSet<object> | null): unknown[] {
  if (typeof v === 'function') v = (v as () => unknown)();
  if (v == null || v === false) return out;
  if (Array.isArray(v)) {
    if (seen === null) seen = new WeakSet<object>();
    if (seen.has(v)) return out;
    seen.add(v);
    for (let i = 0; i < v.length; i++) flattenValue(v[i], out, seen);
  } else {
    out.push(v);
  }
  return out;
}

type Inflate = (deferred: never, target: Node, skipFirstNode: boolean, create: boolean) => unknown;

function slotText(value: unknown): string {
  return value == null || value === false ? '' : String(value);
}

/** @internal AOT text slots never replace their Text node or materialize children. */
export function writeText(node: Text, value: unknown): Text {
  return updateText(node, slotText(value));
}

function updateText(node: Text, text: string): Text {
  if (node.data !== text) node.data = text;
  return node;
}

/**
 * Render a slot value (`__purity_sw__`) and return what the slot now holds.
 * `cur` is a Text node or the Node list a previous call returned.
 */
export function swapSlot(
  cur: ChildNode | ChildNode[],
  v: unknown,
  inflate?: Inflate,
): ChildNode | ChildNode[] {
  // Scalar text never needs a leaf array. Arrays and deferred nodes still
  // normalize in source order, coercing each non-node exactly once.
  let text = '';
  let nodes: unknown[] | undefined;
  if (v != null && typeof v === 'object') {
    const leaves = Array.isArray(v) ? flattenValue(v, [], null) : [v];
    for (let i = 0; i < leaves.length; i++) {
      let y = leaves[i] as { __purity_deferred__?: boolean };
      if (inflate && y.__purity_deferred__ === true) {
        const f = document.createDocumentFragment();
        inflate(y as never, f, false, true);
        leaves[i] = y = f as never;
      }
      if (y instanceof Node) nodes = leaves;
      else text += leaves[i] = String(y);
    }
  } else text = slotText(v);
  if (!nodes && (cur as Text).nodeType === 3) return updateText(cur as Text, text);
  const next: ChildNode[] = [];
  if (nodes) {
    for (const y of nodes) {
      if (!(y instanceof Node)) next.push(document.createTextNode(y as string));
      else if (y.nodeType === 11) for (let c = y.firstChild; c; c = c.nextSibling) next.push(c);
      else next.push(y as ChildNode);
    }
  }
  if (!next.length) next.push(document.createTextNode(nodes ? '' : text));
  const old = Array.isArray(cur) ? cur : [cur];
  const last = old[old.length - 1];
  const parent = last.parentNode;
  if (parent) {
    const anchor = last.nextSibling;
    const keep = new Set(next);
    for (const node of old) if (!keep.has(node)) node.remove();
    const f = document.createDocumentFragment();
    for (const node of next) f.appendChild(node);
    parent.insertBefore(f, anchor);

    const component = getCurrentComponent();
    let root = component;
    while (root && root._rootContainer == null) root = root.parent ?? null;
    if (root && parent === root._rootContainer) {
      const replaced = new Set(old);
      for (let owner = component; owner; owner = owner.parent ?? null) {
        if (owner.nodes) owner.nodes = replaceRoots(owner.nodes, replaced, next) ?? owner.nodes;
      }
    }
    slotNodesReplaced?.(old, next);
  }
  return next.length === 1 ? next[0] : next;
}
