// ---------------------------------------------------------------------------
// Hydration runtime — deferred-template thunks + mode flag.
// ---------------------------------------------------------------------------

import { watch, watchEffectInternal } from '@purityjs/signals';
import {
  captureHydratingSuspense,
  setDSDHydrator,
  setIsHydratingHook,
  setWithHydrationHook,
} from '../hooks.ts';
import { installControlHydration } from '../control/hydrate.ts';
import { hydratePendingCustomElements } from './hydrate-elements.ts';

/** A reified `html\`\`` call captured during hydration; inflated against an SSR subtree. */
export interface DeferredTemplate {
  __purity_deferred__: true;
  strings?: TemplateStringsArray;
  hydrate?: HydrateFactory;
  create?: CompiledCreateFactory;
  values: unknown[];
}

/**
 * Compiles a JIT template on demand. `html` registers it when it captures a
 * deferred template, so apps built with AOT templates never load the parser.
 * @internal
 */
export interface JitCompiler {
  create(strings: TemplateStringsArray): CompiledCreateFactory;
  hydrate(strings: TemplateStringsArray): HydrateFactory;
}

let jit: JitCompiler | null = null;

/** @internal — called by the JIT `html` tag before it returns a deferred template. */
export function setJitCompiler(compiler: JitCompiler): void {
  jit = compiler;
}

export type CompiledCreateFactory = (
  values: unknown[],
  watchFn: typeof watch,
  materializeChild?: (value: unknown) => unknown,
) => Node | DocumentFragment;

/** A hydration walker emitted at build time or compiled on first JIT use. */
export type HydrateFactory = (
  values: unknown[],
  watchFn: typeof watch,
  root: Node,
  inflate: (
    deferred: DeferredTemplate,
    target: Node,
    skipFirstNode?: boolean,
    createIfEmpty?: boolean,
    startNode?: Node | null,
    endMarker?: Node,
  ) => void,
  check: ((node: Node | null, expected: string, detail?: string) => void) | undefined,
  inflateEach: (deferred: unknown, contNodes: Node[], closeMarker: Node) => void,
  inflateMatch: (deferred: unknown, contNodes: Node[], closeMarker: Node) => void,
  firstNode?: Node | null,
  supportsRanges?: boolean,
) => Node;

let hydrating = 0;
let domHydrationInstalled = false;

/** True while a `hydrate()` (or DSD-aware Custom Element) call is in progress. */
export function isHydrating(): boolean {
  return hydrating > 0;
}

/** @internal Install passive DSD & hydration hooks into `@purityjs/core/hooks`. */
export function enableDomHydration(): void {
  if (domHydrationInstalled) return;
  domHydrationInstalled = true;
  setIsHydratingHook(isHydrating);
  setWithHydrationHook(withHydration);
  installControlHydration();
  setDSDHydrator({
    hydrateShadow(shadow, renderInContext) {
      const adoptedBefore = shadow.adoptedStyleSheets?.length ?? 0;
      const renderResult = withHydration(renderInContext);
      const view = renderResult.result as unknown;
      if (isDeferred(view)) {
        const hasSSRStyle = (shadow.adoptedStyleSheets?.length ?? 0) > adoptedBefore;
        inflateDeferred(view, shadow, hasSSRStyle);
        if (hasSSRStyle && shadow.firstChild?.nodeName === 'STYLE') {
          shadow.firstChild.textContent = '';
        }
        return null;
      }
      while (shadow.firstChild) shadow.removeChild(shadow.firstChild);
      return renderResult.result;
    },
    hydrateNestedElements: hydratePendingCustomElements,
  });
}

/** Enter hydration mode. Refcounted so nested calls compose correctly. */
export function enterHydration(): void {
  enableDomHydration();
  hydrating++;
}

/**
 * Exit hydration mode. Defensive against underflow so a stray pop doesn't
 * wrap the counter into a "permanently on" state.
 */
export function exitHydration(): void {
  if (hydrating > 0) {
    hydrating--;
  } else if (warnMismatches) {
    console.warn(
      '[Purity] exitHydration() called without a matching enterHydration() — ' +
        'push/pop imbalance; ignoring to avoid wraparound.',
    );
  }
}

/**
 * Run `fn` with hydration mode entered (or paused when `active` is `false`),
 * guaranteeing the counter is restored even if `fn` throws.
 */
export function withHydration<T>(fn: () => T, active = true): T {
  if (!active) {
    const prev = hydrating;
    hydrating = 0;
    try {
      return fn();
    } finally {
      hydrating = prev;
    }
  }
  enterHydration();
  try {
    return fn();
  } finally {
    exitHydration();
  }
}

/**
 * Force the hydration counter back to zero. Intended for crash-recovery.
 * @internal
 */
export function resetHydration(): number {
  const prev = hydrating;
  hydrating = 0;
  return prev;
}

export function isDeferred(v: unknown): v is DeferredTemplate {
  if (v == null || typeof v !== 'object') return false;
  const o = v as {
    __purity_deferred__?: unknown;
    strings?: unknown;
    hydrate?: unknown;
    values?: unknown;
  };
  return (
    o.__purity_deferred__ === true &&
    Array.isArray(o.values) &&
    (Array.isArray(o.strings) || typeof o.hydrate === 'function')
  );
}

/** Capture an AOT template without invoking the runtime parser or code generator. */
export function makeCompiledDeferred(
  create: CompiledCreateFactory,
  hydrate: HydrateFactory,
  values: unknown[],
): DeferredTemplate {
  return Object.freeze({ __purity_deferred__: true, create, hydrate, values });
}

/** Run an AOT DOM factory, or defer its precompiled walker during hydration. */
export function renderCompiledTemplate(
  create: CompiledCreateFactory,
  hydrate: HydrateFactory,
  values: unknown[],
): Node | DocumentFragment {
  return isHydrating()
    ? (makeCompiledDeferred(create, hydrate, values) as unknown as Node)
    : create(values, watch);
}

/** @internal Generated AOT factories use only single-callback effects. */
export function renderCompiledTemplateAot(
  create: (
    values: unknown[],
    effect: typeof watchEffectInternal,
    materializeChild?: (value: unknown) => unknown,
  ) => Node | DocumentFragment,
  hydrate: HydrateFactory,
  values: unknown[],
): Node | DocumentFragment {
  return isHydrating()
    ? (makeCompiledDeferred(create as CompiledCreateFactory, hydrate, values) as unknown as Node)
    : create(values, watchEffectInternal);
}

// A nested slot can fail before the enclosing route finishes adoption.
// Its nearest live match owner handles this specific failure locally.
export class HydrationRangeMismatch extends Error {}

const SUSPENSE_MARKER = /^\/?s:\d+$/;

/**
 * Inflate a DeferredTemplate against the SSR-rendered subtree in `target`.
 * @internal
 */
export function inflateDeferred(
  deferred: DeferredTemplate,
  target: Node,
  skipFirstNode = false,
  createIfEmpty = false,
  startNode?: Node | null,
  endMarker?: Node,
): Node {
  let firstNode = startNode === undefined ? target.firstChild : startNode;
  // Plain hydration owns only this range. Streaming still needs its markers.
  if (!captureHydratingSuspense && (startNode === undefined || endMarker)) {
    let node = firstNode;
    while (node && node !== endMarker) {
      const next = node.nextSibling;
      if (node.nodeType === 8 && SUSPENSE_MARKER.test((node as Comment).data)) {
        if (node === firstNode) firstNode = next;
        (node as ChildNode).remove();
      }
      node = next;
    }
  }
  if (skipFirstNode && firstNode?.nodeName === 'STYLE') firstNode = firstNode.nextSibling;
  if (!firstNode && (deferred.create || createIfEmpty)) {
    target.appendChild(createDeferred(deferred));
    return target;
  }
  const fn = deferred.hydrate ?? jit!.hydrate(deferred.strings!);
  return fn(
    deferred.values,
    watch,
    target,
    inflateDeferred,
    endMarker
      ? (node, expected, detail) => {
          // A delayed walk can no longer fall back to mounting the root.
          // Signal its owner before a binding can escape into a sibling.
          hydrationCheck?.(node, expected, detail);
          if (!node || node === endMarker || !matchesCursor(node, expected)) {
            throw new HydrationRangeMismatch('[Purity] Hydration range mismatch');
          }
        }
      : hydrationCheck,
    inflateControl,
    inflateControl,
    firstNode,
    true,
  );
}

function createDeferred(deferred: DeferredTemplate): Node | DocumentFragment {
  const create = deferred.create ?? jit!.create(deferred.strings!);
  return create(deferred.values, watch, materializeDeferredValue);
}

function materializeDeferredValue(value: unknown, seen: WeakSet<object> | null = null): unknown {
  if (isDeferred(value)) return createDeferred(value);
  if (!Array.isArray(value)) return value;
  seen ??= new WeakSet<object>();
  if (seen.has(value)) return [];
  seen.add(value);
  return value.flatMap((item: unknown) => materializeDeferredValue(item, seen));
}

// Captured controls carry their own adoption routine. Root and nested walkers
// can use the same dispatch without importing unused control implementations.
export function inflateControl(control: unknown, nodes: Node[], close: Node | null): void {
  (control as { inflate: typeof inflateControl }).inflate(control, nodes, close);
}

let warnMismatches = false;
let rewriteText = false;
let hydrationCheck: typeof checkHydrationCursor | undefined;

/** Enable console.warn diagnostics for hydration mismatches. Off by default. */
export function enableHydrationWarnings(): void {
  warnMismatches = true;
  hydrationCheck = checkHydrationCursor;
}

/** Disable console.warn diagnostics for hydration mismatches. */
export function disableHydrationWarnings(): void {
  warnMismatches = false;
  if (!rewriteText) hydrationCheck = undefined;
}

/** True if hydration warnings are currently enabled. @internal */
export function hydrationWarningsEnabled(): boolean {
  return warnMismatches;
}

/** Opt in to rewriting SSR static-text-node content when it diverges from AST text. */
export function enableHydrationTextRewrite(): void {
  rewriteText = true;
  hydrationCheck = checkHydrationCursor;
}

/** Disable text-rewrite hydration mode (the default). */
export function disableHydrationTextRewrite(): void {
  rewriteText = false;
  if (!warnMismatches) hydrationCheck = undefined;
}

/** True if hydration text-rewrite is currently enabled. @internal */
export function hydrationTextRewriteEnabled(): boolean {
  return rewriteText;
}

type ExpectedKind = 'open' | 'text' | 'comment' | string;

// The same structural check protects range boundaries and powers opt-in
// diagnostics. Format node details only when reporting a mismatch.
function matchesCursor(node: Node, expected: ExpectedKind): boolean {
  if (node.nodeType === 1) return node.nodeName.toLowerCase() === expected;
  if (node.nodeType === 3) return expected === 'text';
  return (
    node.nodeType === 8 && (expected === 'open' ? node.nodeValue === '[' : expected === 'comment')
  );
}

/** @internal */
export function checkHydrationCursor(
  node: Node | null,
  expected: ExpectedKind,
  detail?: string,
): void {
  if (node && matchesCursor(node, expected)) {
    if (node.nodeType === 3 && detail !== undefined && node.nodeValue !== detail) {
      const text = node.nodeValue;
      if (rewriteText) node.nodeValue = detail;
      if (warnMismatches) {
        console.warn(
          `[Purity] Hydration mismatch — text content differs: expected ${JSON.stringify(detail)}, ` +
            `got ${JSON.stringify(text)}. SSR text was ${rewriteText ? 'rewritten' : 'preserved'}.`,
        );
      }
    }
    return;
  }
  let actual: string;
  if (!node) {
    actual = '<null>';
  } else if (node.nodeType === 8) {
    actual = `<!--${node.nodeValue}-->`;
  } else if (node.nodeType === 3) {
    const text = (node as Text).data;
    actual = `text(${JSON.stringify(text.length > 30 ? `${text.slice(0, 30)}…` : text)})`;
  } else if (node.nodeType === 1) {
    actual = `<${node.nodeName.toLowerCase()}>`;
  } else {
    actual = `nodeType(${node.nodeType})`;
  }
  console.warn(
    `[Purity] Hydration mismatch — expected ${formatExpected(expected)}, got ${actual}. Check that the server and client templates agree.`,
  );
}

function formatExpected(expected: ExpectedKind): string {
  if (expected === 'open') return '<!--[--> (expression-slot open marker)';
  if (expected === 'text') return 'text node';
  if (expected === 'comment') return 'comment node';
  return `<${expected}>`;
}
