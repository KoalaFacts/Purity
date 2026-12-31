// Client-only, no-build JIT: keep the hydration code generator outside apps
// that only mount fresh DOM. SSR/hydration apps must use ./jit instead.
import { watchEffectInternal, type watch } from '@purityjs/signals';
import { generateLinked, parse } from '@purityjs/compiler';
import { isHydratingPassive } from '../hooks.ts';
import type { CompiledCreateFactory } from '../runtime/hydrate-runtime.ts';
import { bindHelpers } from './compile.ts';

const compiledCache = new WeakMap<TemplateStringsArray, CompiledCreateFactory>();

/**
 * Compile a template when first used on a client-only page.
 * Never returns a deferred hydration template: use @purityjs/core/jit when
 * hydrating server-rendered DOM. AOT builds remove this JIT path entirely.
 */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Node | DocumentFragment {
  if (isHydratingPassive()) {
    throw new Error('[Purity] @purityjs/core/jit-client cannot hydrate; use @purityjs/core/jit.');
  }
  let factory = compiledCache.get(strings);
  if (!factory) {
    factory = bindHelpers(generateLinked(parse(strings))) as CompiledCreateFactory;
    compiledCache.set(strings, factory);
  }
  // Generated JIT bindings only call the single-effect overload.
  return factory(values, watchEffectInternal as typeof watch);
}
