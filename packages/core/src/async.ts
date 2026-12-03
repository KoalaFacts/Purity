// ---------------------------------------------------------------------------
// Purity async derivation (`@purityjs/core/async`, ADR 0054)
//
// asyncCompute(fn, options?) feeds a Promise-returning or AsyncIterable
// computation into ordinary synchronous compute() chains. Unresolved reads
// throw PendingError, which downstream computes cache and rethrow like any
// other error, so no `undefined` or Promise reaches application code.
// Passing `{ key }` enables SSR priming through `@purityjs/ssr` and
// synchronous client hydration continuity.
// ---------------------------------------------------------------------------

import { compute, getCurrentContext, state } from '@purityjs/signals';
import { ENABLE_SSR } from './hooks.ts';
import { consumeHydrationValue } from './ssr/hydration-cache.ts';
import { getSSRRenderContext, type SSRRenderContext } from './ssr/state.ts';

const ASYNC_HYDRATION_PREFIX = '__purity_async__:';

/** Thrown by reading an {@link asyncCompute} value that has never settled. */
export class PendingError extends Error {
  /**
   * The unresolved {@link asyncCompute} value whose read threw this error;
   * `loading()` waits on its `pending()` before rendering again.
   */
  declare source?: AsyncComputed<unknown>;
  constructor(source?: AsyncComputed<unknown>) {
    super('[Purity] async value is not ready yet');
    this.name = 'PendingError';
    this.source = source;
  }
}

/** True when `err` is the {@link PendingError} of an unresolved async value. */
export function isPending(err: unknown): err is PendingError {
  return err instanceof PendingError;
}

/** Passed to each {@link asyncCompute} run. */
export interface AsyncComputeInfo {
  /** Aborted when a newer run starts or the value is disposed. */
  signal: AbortSignal;
}

/** Options configuring SSR priming and hydration adoption for {@link asyncCompute}. */
export interface AsyncComputeOptions {
  /**
   * Stable hydration key (static string or reactive getter). When provided,
   * SSR awaits the value across render passes, serializes it under
   * `__purity_async__:<key>`, and `hydrate()` adopts it synchronously with
   * zero client refetches.
   *
   * Static string keys are for computations without reactive dependencies:
   * during hydration, adopting the primed value skips the initial `fn` run
   * so no client fetch fires. Computations that read reactive signals must
   * pass a reactive key getter (`() => ...`) covering those dependencies so
   * SSR keys stay unique per input and key changes trigger client refetches.
   */
  key?: string | (() => string);
}

export interface AsyncComputed<T> {
  /**
   * The latest settled value (tracked). Throws {@link PendingError} before the
   * first settlement and rethrows the latest run's rejection.
   */
  (): T;
  /** True while the latest run has not settled (tracked). */
  pending(): boolean;
  /** Abort the in-flight run and stop reacting. Also runs on scope disposal. */
  dispose(): void;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Derive a value from an async computation. `fn` is tracked like `compute()`
 * until it returns; a change to a tracked read starts a new run and aborts the
 * previous one. Only the latest run can become current. After a first value
 * settles, later runs keep returning it while they are in flight.
 *
 * Pass `{ key }` to prime resolved data on the server (`renderToString` /
 * `renderToStream`) and resume with 0 client refetches on `hydrate()`.
 */
export function asyncCompute<T>(
  fn: (info: AsyncComputeInfo) => T | PromiseLike<T> | AsyncIterable<T>,
  options?: AsyncComputeOptions,
): AsyncComputed<T> {
  const keyOpt = options?.key;
  let latest = 0;
  let settledRun = 0;
  let current: Outcome<T> | null = null;
  let controller: AbortController | null = null;
  let disposed = false;
  let hydratedChecked = false;
  // Bumped when an async run settles, outside any pull.
  const settled = state(0);

  const settle = (run: number, result: Outcome<T>): void => {
    // An equal value keeps the retained outcome object, so the outcome
    // compute's equality cut-off does not re-run downstream readers.
    if (!(current?.ok && result.ok && Object.is(current.value, result.value))) current = result;
    settledRun = run;
  };

  const runner = compute((): number => {
    if (disposed) return latest;
    const rawKey =
      keyOpt !== undefined ? (typeof keyOpt === 'function' ? keyOpt() : keyOpt) : undefined;
    if (!hydratedChecked) {
      hydratedChecked = true;
      if (rawKey !== undefined) {
        const cached = consumeHydrationValue(ASYNC_HYDRATION_PREFIX + rawKey);
        if (cached !== undefined) {
          const run = ++latest;
          settle(run, { ok: true, value: cached as T });
          return run;
        }
      }
    }
    controller?.abort();
    const ctrl = (controller = new AbortController());
    const run = ++latest;
    let result: T | PromiseLike<T> | AsyncIterable<T>;
    try {
      result = fn({ signal: ctrl.signal });
    } catch (error) {
      // An unresolved upstream async value keeps this run pending; the
      // upstream settlement re-runs fn through the tracked read.
      if (!isPending(error)) settle(run, { ok: false, error });
      return run;
    }
    const finish = (outcome: Outcome<T>): unknown =>
      run !== latest || disposed || (settle(run, outcome), settled(settled.peek() + 1));
    // An async fn or iterable that read an unresolved upstream stays pending,
    // like the synchronous PendingError path; the upstream settlement re-runs it.
    const fail = (error: unknown): unknown => isPending(error) || finish({ ok: false, error });
    if (typeof (result as PromiseLike<T> | null)?.then === 'function') {
      // Promise.resolve: a thenable that calls back synchronously still
      // settles after the current pull, never inside it.
      Promise.resolve(result as PromiseLike<T>).then((value) => finish({ ok: true, value }), fail);
    } else if ((result as AsyncIterable<T> | null)?.[Symbol.asyncIterator]) {
      // Each yielded value becomes current. The first next() runs inside this
      // pull, so reads before a generator's first await are tracked. A
      // superseded or disposed run stops at its next value and closes the
      // iterator (break -> return()); fn's signal stops an in-flight wait sooner.
      (async () => {
        for await (const value of result as AsyncIterable<T>) {
          if (run !== latest || disposed) break;
          finish({ ok: true, value });
        }
      })().catch(fail);
    } else {
      settle(run, { ok: true, value: result as T });
    }
    return run;
  });

  // Readers depend on the outcome, not on run starts: a new run that keeps
  // the retained outcome returns the same object, so the equality cut-off
  // stops it from re-running downstream derivations with stale input.
  const outcome = compute((): Outcome<T> | null => {
    runner();
    settled();
    return current;
  });

  const resolveSSR = (ssrCtx: SSRRenderContext, wantPending: boolean): T | boolean => {
    const parentSignal = ssrCtx.signal ?? ssrCtx.request?.signal;
    parentSignal?.throwIfAborted();
    const rawKey = typeof keyOpt === 'function' ? keyOpt() : keyOpt!;
    const asyncKey = ASYNC_HYDRATION_PREFIX + rawKey;
    const { resolvedDataByKey, resolvedErrorsByKey } = ssrCtx;

    if (asyncKey in resolvedDataByKey) {
      if (resolvedErrorsByKey[asyncKey] !== undefined) {
        if (wantPending) return false;
        throw resolvedErrorsByKey[asyncKey];
      }
      return wantPending ? false : (resolvedDataByKey[asyncKey] as T);
    }

    const idStack = ssrCtx.boundaryIdStack ?? [];
    const pendingKey = JSON.stringify([asyncKey, ...idStack]);
    const pendingMap = (ssrCtx.pendingResources ??= new Map());
    const pendingList = ssrCtx.pendingPromises;
    const existing = pendingMap.get(pendingKey);
    if (existing) {
      if (!pendingList.includes(existing)) pendingList.push(existing);
      if (wantPending) return true;
      throw new PendingError(read);
    }

    const timedOut = ssrCtx.timedOutBoundaries;
    const boundaryAborts = (ssrCtx.boundaryAborts ??= new Map());
    const boundaries = [...idStack];
    const ctrl = new AbortController();
    const abort = (reason: unknown) => ctrl.abort(reason);
    const forwardAbort = () => ctrl.abort(parentSignal?.reason);
    const cleanup = () => {
      parentSignal?.removeEventListener('abort', forwardAbort);
      for (const id of boundaries) {
        const set = boundaryAborts.get(id);
        set?.delete(abort);
        if (set?.size === 0) boundaryAborts.delete(id);
      }
    };
    for (const id of boundaries) {
      let set = boundaryAborts.get(id);
      if (!set) boundaryAborts.set(id, (set = new Set()));
      set.add(abort);
    }
    parentSignal?.addEventListener('abort', forwardAbort, { once: true });
    if (parentSignal?.aborted) forwardAbort();
    if (boundaries.some((id) => timedOut?.has(id))) {
      ctrl.abort(new DOMException('Suspense boundary ended', 'AbortError'));
    }
    const isCancelled = (): boolean =>
      ctrl.signal.aborted ||
      parentSignal?.aborted === true ||
      boundaries.some((id) => timedOut?.has(id) === true);

    let result: T | PromiseLike<T> | AsyncIterable<T>;
    try {
      ctrl.signal.throwIfAborted();
      result = fn({ signal: ctrl.signal });
    } catch (err) {
      cleanup();
      if (!isPending(err) && !isCancelled()) {
        resolvedErrorsByKey[asyncKey] = err;
        resolvedDataByKey[asyncKey] = undefined;
      }
      throw err;
    }

    const isThenable = typeof (result as PromiseLike<T> | null)?.then === 'function';
    const isIterable =
      !isThenable && Boolean((result as AsyncIterable<T> | null)?.[Symbol.asyncIterator]);
    if (!isThenable && !isIterable) {
      cleanup();
      if (!isCancelled()) resolvedDataByKey[asyncKey] = result;
      return wantPending ? false : (result as T);
    }

    const promise = new Promise<void>((resolve) => {
      const done = () => {
        ctrl.signal.removeEventListener('abort', onAbort);
        cleanup();
        if (pendingMap.get(pendingKey) === promise) pendingMap.delete(pendingKey);
        resolve();
      };
      const onAbort = () => done();
      ctrl.signal.addEventListener('abort', onAbort, { once: true });

      const runAsync = isIterable
        ? (async () => {
            const it = (result as AsyncIterable<T>)[Symbol.asyncIterator]();
            try {
              const step = await it.next();
              if (step.done) {
                if (!isCancelled()) {
                  resolvedErrorsByKey[asyncKey] = new PendingError(read);
                  resolvedDataByKey[asyncKey] = undefined;
                }
                return;
              }
              if (!isCancelled()) resolvedDataByKey[asyncKey] = step.value;
            } finally {
              await it.return?.().catch(() => {});
            }
          })()
        : Promise.resolve(result as PromiseLike<T>).then((value) => {
            if (!isCancelled()) resolvedDataByKey[asyncKey] = value;
          });

      runAsync.then(done, (err) => {
        if (!isCancelled() && !isPending(err)) {
          resolvedErrorsByKey[asyncKey] = err;
          resolvedDataByKey[asyncKey] = undefined;
        }
        done();
      });
    });

    pendingMap.set(pendingKey, promise);
    pendingList.push(promise);
    if (wantPending) return true;
    throw new PendingError(read);
  };

  const read = (() => {
    const ssrCtx = ENABLE_SSR && keyOpt !== undefined ? getSSRRenderContext() : null;
    if (ssrCtx) return resolveSSR(ssrCtx, false) as T;
    const result = outcome();
    if (result === null) throw new PendingError(read);
    if (result.ok) return result.value;
    throw result.error;
  }) as AsyncComputed<T>;

  read.pending = () => {
    const ssrCtx = ENABLE_SSR && keyOpt !== undefined ? getSSRRenderContext() : null;
    if (ssrCtx) return resolveSSR(ssrCtx, true) as boolean;
    const run = runner();
    settled();
    return !disposed && settledRun !== run;
  };

  read.dispose = () => {
    if (disposed) return;
    disposed = true;
    controller?.abort();
    controller = null;
  };

  const ctx = getCurrentContext();
  if (ctx) (ctx.disposers ??= []).push(read.dispose);

  return read;
}
