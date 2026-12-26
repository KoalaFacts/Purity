// ---------------------------------------------------------------------------
// Purity Compiler — JIT compiled html`` tag
//
// First call: parse → AST → codegen → new Function() → cached
// Subsequent calls: run cached function directly. Zero overhead.
// ---------------------------------------------------------------------------

import { watchEffectInternal, type watch } from '@purityjs/signals';
import { generateHydrateLinked, generateLinked, parse } from '@purityjs/compiler';
import {
  type CompiledCreateFactory,
  type DeferredTemplate,
  type HydrateFactory,
  isHydrating,
  type JitCompiler,
  setJitCompiler,
} from '../runtime/hydrate-runtime.ts';
import { flattenValue, safeUrl, swapSlot, template } from '../runtime/csr-runtime.ts';

// Generated code references the value helpers as free names; bind them here.
export const bindHelpers = (code: string) =>
  // Only source produced by the validated Purity generator is evaluated.
  // codeql[js/code-injection] — codegen.ts validates all names and literals.
  new Function(
    '__purity_fl__',
    '__purity_sw__',
    '__purity_tmpl__',
    '__purity_url__',
    `return ${code}`,
  )(flattenValue, swapSlot, template, safeUrl);

interface CacheEntry {
  ast: ReturnType<typeof parse>;
  client?: CompiledCreateFactory;
  hydrate?: HydrateFactory;
}

const compiledCache = new WeakMap<TemplateStringsArray, CacheEntry>();

function getOrInitEntry(strings: TemplateStringsArray): CacheEntry {
  let entry = compiledCache.get(strings);
  if (!entry) {
    entry = { ast: parse(strings) };
    compiledCache.set(strings, entry);
  }
  return entry;
}

function ensureClient(strings: TemplateStringsArray): CompiledCreateFactory {
  const entry = getOrInitEntry(strings);
  return (entry.client ??= bindHelpers(generateLinked(entry.ast)));
}

function ensureHydrate(strings: TemplateStringsArray): HydrateFactory {
  const entry = getOrInitEntry(strings);
  return (entry.hydrate ??= bindHelpers(generateHydrateLinked(entry.ast)));
}

const jitCompiler: JitCompiler = { create: ensureClient, hydrate: ensureHydrate };

/**
 * Capture a JIT template during hydration. Only these deferreds need the
 * compiler to inflate, so registering it here rather than at module load
 * keeps the parser out of bundles that never use the JIT tag (a top-level
 * call would survive tree-shaking).
 */
export function makeDeferred(strings: TemplateStringsArray, values: unknown[]): DeferredTemplate {
  setJitCompiler(jitCompiler);
  // Freeze the carrier so the brand can't be flipped off and the strings/
  // values references can't be hot-swapped after capture. The arrays
  // themselves are shared by reference (the tag-array is interned by V8;
  // values is the caller's array) — freezing only the carrier is cheap and
  // closes the brand-bypass surface.
  return Object.freeze({ __purity_deferred__: true, strings, values });
}

/**
 * Tagged template literal for creating DOM. JIT compiled on first use, then cached.
 *
 * Supports all binding types:
 * - `${value}` — static text/node
 * - `${() => signal()}` — reactive text (auto-updates)
 * - `@event=${handler}` — event listener
 * - `:prop=${value}` — one-way prop binding
 * - `::prop=${signal}` — two-way binding (input, checkbox, select)
 * - `?attr=${bool}` — boolean attribute
 * - `.prop=${value}` — DOM property
 *
 * @example
 * ```ts
 * // Static:
 * html`<p>Hello World</p>`
 *
 * // Reactive text:
 * html`<p>Count: ${() => count()}</p>`
 *
 * // Events + binding:
 * html`
 *   <input ::value=${text} placeholder="Type here" />
 *   <button @click=${() => count(v => v + 1)} ?disabled=${() => !valid()}>
 *     Save
 *   </button>
 * `
 *
 * // Nesting:
 * html`<div>${html`<span>Nested</span>`}</div>`
 *
 * // Lists and conditionals:
 * html`
 *   ${when(() => ok(), () => html`<p>Yes</p>`)}
 *   ${each(() => items(), (item) => html`<li>${() => item()}</li>`)}
 * `
 * ```
 *
 * @returns DOM Node or DocumentFragment. During `hydrate()` returns a
 * DeferredTemplate object instead — inflated against the SSR DOM by the
 * hydrator. The deferred return is internal: user code that treats the
 * result as a DOM Node is hydration-safe because it only stores the value
 * in a slot, where the hydrate factory recognizes and inflates it.
 */
export function html(strings: TemplateStringsArray, ...values: unknown[]): DocumentFragment | Node {
  if (isHydrating()) {
    return makeDeferred(strings, values) as unknown as Node;
  }
  // Generated JIT bindings only call the single-effect overload.
  return ensureClient(strings)(values, watchEffectInternal as typeof watch);
}

// Re-export hydration helpers for callers (hydrate(), Custom Element
// connectedCallback) that need to toggle the mode without importing the
// hydrate-runtime module directly.
export {
  disableHydrationTextRewrite,
  disableHydrationWarnings,
  enableHydrationTextRewrite,
  enableHydrationWarnings,
  enterHydration,
  exitHydration,
  isDeferred,
  isHydrating,
} from '../runtime/hydrate-runtime.ts';
export type { DeferredTemplate } from '../runtime/hydrate-runtime.ts';
