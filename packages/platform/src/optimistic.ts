// ---------------------------------------------------------------------------
// optimistic(action, options) — optimistic-update server-action wrapper.
// ADR 0049.
//
// Wraps a ServerAction (ADR 0012) with the standard write-side pattern:
//   1. apply(args)  — synchronous local mutation; returns rollback thunk
//   2. action.invoke(body, init)
//   3. on success — invalidates listed query keys
//   4. on failure (!isSuccess OR throw) — rollback() + onSettle
//
// Typed entry point: callers pass TArgs; the wrapper serializes via
// `body(args)`. Closes the SWR write side opened by query() (ADR 0048).
// ---------------------------------------------------------------------------

import { transaction, type Transaction } from '@purityjs/core/transaction';
import { invalidateQuery, type QueryKey } from './query.ts';
import type { ServerAction } from './server-action.ts';

export interface OptimisticOptions<TArgs> {
  /** Serialize typed args into the request body. */
  body: (args: TArgs) => BodyInit | null;
  /**
   * Apply optimistic local state synchronously before the request fires.
   * Receives `(args, tx)` from the enclosing {@link transaction}: prefer
   * `tx.optimistic()` / `tx.optimisticUpdate()` for layered state/store
   * mutations, or return a manual rollback thunk (`void` = no manual rollback).
   */
  apply?: (args: TArgs, tx: Transaction) => (() => void) | void;
  /**
   * Run after the response passes `isSuccess()`, while the enclosing
   * {@link transaction} is still open (and may be async, e.g. to read
   * `await response.json()`). Stage authoritative mutations via `tx.set()` /
   * `tx.update()` so they commit atomically inside the settlement batch when
   * `tx.optimistic()` / `tx.optimisticUpdate()` layers are removed and
   * `pendingTransactions()` drops; direct un-staged writes run immediately
   * before settlement. Receives `(args, response, tx)`.
   */
  commit?: (args: TArgs, response: Response, tx: Transaction) => void | Promise<void>;
  /**
   * Queries to invalidate when the response is treated as success.
   * Static array or a function of (args, response).
   */
  invalidates?: QueryKey[] | ((args: TArgs, response: Response) => QueryKey[] | void);
  /**
   * Called after settle. Receives `response` on resolve OR `error` on
   * reject — never both.
   */
  onSettle?: (args: TArgs, response: Response | undefined, error: unknown | undefined) => void;
  /** Extra RequestInit; function form lets it depend on args. */
  init?: RequestInit | ((args: TArgs) => RequestInit);
  /** Treat a Response as successful. Default: `(res) => res.ok`. */
  isSuccess?: (response: Response) => boolean;
}

export interface OptimisticAction<TArgs> {
  /** Same URL as the underlying serverAction. */
  url: string;
  /** Typed entry-point. Returns the underlying Response. */
  invoke(args: TArgs): Promise<Response>;
}

const FAILED = Symbol();

/**
 * Wrap a {@link ServerAction} with the standard optimistic-update +
 * invalidate-on-success + rollback-on-failure flow (ADR 0049), backed by
 * {@link transaction} (ADR 0059) so `pendingTransactions()` tracks in-flight
 * calls and `tx.optimistic()` / `tx.set()` / `tx.update()` compose cleanly.
 *
 * @example
 * ```ts
 * const saveUser = serverAction('/api/user', async (request) => {
 *   const body = await request.json();
 *   // ... server logic
 *   return new Response(JSON.stringify(result), { status: 200 });
 * });
 *
 * const updateUserName = optimistic<{ id: number; name: string }>(saveUser, {
 *   body: (args) => JSON.stringify(args),
 *   apply: ({ id, name }) => {
 *     const userQ = query({ key: ['user', id], fetcher });
 *     const prev = userQ.peek();
 *     userQ.mutate((cur) => (cur ? { ...cur, name } : cur));
 *     return () => userQ.mutate(prev);
 *   },
 *   invalidates: ({ id }) => [['user', id]],
 * });
 *
 * await updateUserName.invoke({ id: 42, name: 'New' });
 * ```
 */
export function optimistic<TArgs>(
  action: ServerAction,
  options: OptimisticOptions<TArgs>,
): OptimisticAction<TArgs> {
  const isSuccess = options.isSuccess ?? ((r: Response) => r.ok);

  return {
    url: action.url,
    async invoke(args: TArgs): Promise<Response> {
      // Compute the request payload FIRST. If `body`/`init` throws (a bad
      // serializer, a circular structure), we bail before opening a transaction
      // or applying any optimistic mutation — so a serialization error can't
      // strand the UI or bump pendingTransactions().
      const init = typeof options.init === 'function' ? options.init(args) : options.init;
      const body = options.body(args);

      let failedResponse: Response | undefined;
      let rollback: (() => void) | void;
      let applied = false;
      let rolledBack = false;
      const runRollback = (): void => {
        if (rolledBack || !rollback) return;
        rolledBack = true;
        try {
          rollback();
        } catch (err) {
          console.error('[purity] optimistic rollback threw:', err);
        }
      };
      const settle = (res?: Response, err?: unknown): void => {
        try {
          options.onSettle?.(args, res, err);
        } catch (e) {
          console.error('[purity] optimistic onSettle threw:', e);
        }
      };

      let response: Response;
      try {
        response = await transaction(async (tx) => {
          rollback = options.apply?.(args, tx);
          applied = true;
          if (rollback) tx.signal.addEventListener('abort', runRollback, { once: true });
          const signal = init?.signal
            ? typeof AbortSignal.any === 'function'
              ? AbortSignal.any([init.signal, tx.signal])
              : init.signal
            : tx.signal;
          const reqInit = init ? { ...init, signal } : { signal };
          try {
            const res = await action.invoke(body, reqInit);
            if (tx.signal.aborted) return res;

            let succeeded = false;
            try {
              succeeded = isSuccess(res);
            } catch (err) {
              console.error(
                '[purity] optimistic isSuccess threw; treating response as failure:',
                err,
              );
            }
            if (!succeeded) {
              failedResponse = res;
              throw FAILED;
            }
            if (options.commit) {
              const pending = options.commit(args, res, tx);
              if (pending && typeof (pending as PromiseLike<void>).then === 'function') {
                await pending;
              }
            }
            return res;
          } finally {
            if (rollback) tx.signal.removeEventListener('abort', runRollback);
          }
        });
      } catch (err) {
        if (err === FAILED) {
          runRollback();
          settle(failedResponse);
          return failedResponse!;
        }
        if (applied) {
          runRollback();
          settle(undefined, err);
        }
        throw err;
      }

      let keys: Iterable<QueryKey> | undefined;
      try {
        const raw =
          typeof options.invalidates === 'function'
            ? options.invalidates(args, response)
            : options.invalidates;
        if (raw) {
          if (typeof (raw as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function') {
            console.error(
              '[purity] optimistic invalidates returned a non-iterable; skipping:',
              raw,
            );
          } else {
            keys = raw as Iterable<QueryKey>;
          }
        }
      } catch (err) {
        console.error('[purity] optimistic invalidates threw:', err);
      }
      if (keys) {
        for (const k of keys) {
          try {
            invalidateQuery(k);
          } catch (err) {
            console.error('[purity] optimistic invalidateQuery threw for key; skipping:', err);
          }
        }
      }
      settle(response);
      return response;
    },
  };
}
