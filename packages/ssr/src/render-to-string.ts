// ---------------------------------------------------------------------------
// renderToString — convert a Purity component into an HTML string.
//
// Renders are async because PR 5 introduced the resource-awaiting two-pass
// loop:
//   1. push an SSRRenderContext, run the component, capture pending promises
//      created by `resource()` calls.
//   2. if any are pending, await them, increment a pass counter, repeat
//      until the render produces no new pending promises (quiescent) or
//      `timeout` ms elapse.
//   3. serialize resolved resource values into a `<script id="…">` JSON
//      payload appended to the output so the client hydrator can prime its
//      cache and skip the first refetch.
// ---------------------------------------------------------------------------

import { popSSRRenderContext, pushSSRRenderContext } from '@purityjs/core/ssr-bridge';
import { valueToHtml } from './runtime.ts';
import {
  awaitPass,
  createRenderContext,
  createRenderSession,
  isSSRPending,
} from './render-session.ts';
import { ensureSSRComponentRendererInstalled } from './component.ts';
import { buildResourceScript } from './resource-script.ts';
import { renderCancellation } from './render-cancellation.ts';
import { SSRTimeoutError } from './timeout-error.ts';
import { snapshotRenderOptions, validateRenderOptions } from './render-options.ts';

export interface RenderToStringOptions {
  /** Maximum ms to wait for pending resources during render. Default 5000. */
  timeout?: number;
  /**
   * Inline a JSON snapshot of resolved resources into the output so the
   * client hydrator can prime its cache. Default true. The script tag is
   * `<script type="application/json" id="__purity_resources__">…</script>`.
   */
  serializeResources?: boolean;
  /** Optional doctype prefix (e.g. `'<!doctype html>'`). */
  doctype?: string;
  /**
   * Strict-CSP nonce. Emitted as `nonce="…"` on the
   * `<script id="__purity_resources__">` tag so a `Content-Security-
   * Policy: script-src 'nonce-…'` header lets the cache-priming payload
   * execute under strict CSP. Generate per-request and put the same
   * value in your CSP header. Validated against `[A-Za-z0-9+/=_-]+`
   * (base64 + URL-safe characters) so it can't escape the attribute.
   */
  nonce?: string;
  /**
   * When true, return `{ body, head }` so the caller can splice the
   * `head()`-collected HTML into the document `<head>` section of their
   * shell template. The `body` field is identical to the legacy string
   * return; only the return shape changes. Default false — apps that
   * don't call `head()` keep the simpler string return. ADR 0008.
   */
  extractHead?: boolean;
  /**
   * Return `{ body, status?, headers? }` so a custom HTTP adapter can send
   * metadata set by route loaders. `extractHead: true` includes these fields
   * as well. Default false.
   */
  extractResponse?: boolean;
  /**
   * The incoming HTTP `Request` that triggered this render. Exposed to
   * components via `getRequest()` so they can read URL / headers /
   * method / cookies and branch SSR output per-request. Standard Web
   * Platform `Request` — works on Node 18+, Bun, Deno, Cloudflare
   * Workers, and Vercel Edge. Omit for ad-hoc renders that don't
   * correspond to a real request (static pre-render, tests). ADR 0009.
   */
  request?: Request;
  /**
   * Cancel an in-flight render. When the signal aborts (caller hung up,
   * HTTP client disconnected, fastify request closed, …) the next race
   * loses immediately and the returned promise rejects with the
   * signal's `reason` (an `AbortError` `DOMException` when none was
   * supplied to `AbortController.abort()`). Without this, a render
   * that's blocked on a slow fetcher keeps awaiting up to `timeout`ms
   * even though no one is listening — burning CPU / open sockets on
   * the server. Mirrors `renderToStream`'s `signal` option.
   *
   * The supplied Request.signal also cancels the render. Pending
   * resource fetchers receive cancellation and discard late cache writes.
   */
  signal?: AbortSignal;
}

/** Return shape for {@link renderToString} when `extractResponse: true`. */
export interface RenderToStringWithResponse {
  body: string;
  /** Set by `routeData()` in an SSR route loader, when supplied. */
  status?: number;
  /** Set by `routeData()` in an SSR route loader, when supplied. */
  headers?: Headers;
}

/** Return shape for {@link renderToString} when `extractHead: true`. */
export interface RenderToStringWithHead extends RenderToStringWithResponse {
  head: string;
}

const DEFAULT_TIMEOUT = 5000;
const MAX_PASSES = 10;

/**
 * Render a Purity component to an HTML string, awaiting any in-flight
 * resources up to the configured timeout.
 *
 * @example
 * ```ts
 * import { renderToString, html } from '@purityjs/ssr';
 *
 * const out = await renderToString(() => html`<h1>Hi</h1>`, {
 *   doctype: '<!doctype html>',
 * });
 * ```
 */
export function renderToString(
  component: () => unknown,
  options: RenderToStringOptions & { extractHead: true },
): Promise<RenderToStringWithHead>;
export function renderToString(
  component: () => unknown,
  options: RenderToStringOptions & { extractResponse: true },
): Promise<RenderToStringWithResponse>;
export function renderToString(
  component: () => unknown,
  options?: RenderToStringOptions,
): Promise<string>;
export async function renderToString(
  component: () => unknown,
  options: RenderToStringOptions = {},
): Promise<string | RenderToStringWithResponse | RenderToStringWithHead> {
  ensureSSRComponentRendererInstalled();
  options = snapshotRenderOptions(options);
  validateRenderOptions(options, 'renderToString');
  const cancellation = renderCancellation(options.request, options.signal);
  try {
    return await renderString(component, options, cancellation.signal);
  } catch (error) {
    cancellation.abort(error);
    throw error;
  } finally {
    cancellation.finish();
  }
}

async function renderString(
  component: () => unknown,
  options: RenderToStringOptions,
  signal: AbortSignal,
): Promise<string | RenderToStringWithResponse | RenderToStringWithHead> {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;
  const serialize = options.serializeResources ?? true;
  const prefix = options.doctype ?? '';
  const nonce = options.nonce;
  const extractHead = options.extractHead === true;
  const extractResponse = options.extractResponse === true;
  const request = options.request;
  // Fail fast if the caller is already gone — no point pushing a context
  // or invoking the user component. Mirrors fetch's pre-flight abort
  // check. `signal.reason` defaults to a DOMException('…','AbortError')
  // when AbortController.abort() is called without an argument.
  if (signal?.aborted) {
    throw abortReason(signal);
  }
  const start = Date.now();

  const session = createRenderSession();
  const { resolvedData, resolvedDataByKey } = session;
  // head() collector. Reset per pass so later passes don't double-count;
  // we capture the final pass's value when the render becomes quiescent.
  let lastHead: string[] | undefined;

  let html = '';
  for (let pass = 0, unwinds = 0, prevKeys = 0; pass < MAX_PASSES && unwinds < 256;) {
    signal.throwIfAborted();
    const ctx = createRenderContext(session, request, signal);
    ctx.boundaryAborts = session.boundaryAborts;
    ctx.head = [];
    pushSSRRenderContext(ctx);
    try {
      html = valueToHtml(component());
    } catch (err) {
      if (!isSSRPending(err, ctx)) throw err;
    } finally {
      // Pop in a finally so a synchronous throw inside the user component
      // doesn't escape the pass boundary with the context still on the
      // stack — that would leak into the next renderToString call on the
      // same event loop turn and crash with stale `resolvedData`.
      popSSRRenderContext();
    }
    lastHead = ctx.head;

    // Abort observed mid-render (a sibling fetch triggered the signal
    // while the synchronous render was running). Bail before we award
    // resources to a render no one is listening for.
    if (signal?.aborted) {
      throw abortReason(signal);
    }

    if (ctx.pendingPromises.length === 0) {
      // Quiescent — no pending fetches triggered during this pass.
      const cache = serialize ? buildResourceScript(resolvedData, resolvedDataByKey, nonce) : '';
      const body = prefix + html + cache;
      if (extractHead || extractResponse) {
        const result: RenderToStringWithResponse | RenderToStringWithHead = extractHead
          ? { body, head: (lastHead ?? []).join('') }
          : { body };
        if (ctx.routeResponse?.status !== undefined) result.status = ctx.routeResponse.status;
        if (ctx.routeResponse && [...ctx.routeResponse.headers].length > 0) {
          result.headers = new Headers(ctx.routeResponse.headers);
        }
        return result;
      }
      return body;
    }

    const remaining = timeout - (Date.now() - start);
    if (remaining <= 0) {
      throw new SSRTimeoutError(
        'render',
        timeout,
        `[Purity] renderToString timed out after ${timeout}ms with ` +
          `${ctx.pendingPromises.length} pending resource(s).`,
      );
    }

    // Find the soonest live boundary deadline. If it falls inside the
    // remaining global budget, we race against it and mark the boundary
    // timed-out when it fires — letting the next pass render its
    // fallback while the rest of the page keeps progressing.
    let timedOut = false;
    await awaitPass(ctx, start + timeout, signal, (id) => {
      if (id === undefined) timedOut = true;
    });
    if (signal.aborted) throw abortReason(signal);
    if (timedOut) {
      throw new SSRTimeoutError(
        'render',
        timeout,
        `[Purity] renderToString timed out after ${timeout}ms while ` +
          'awaiting pending resources.',
      );
    }
    // A boundary timer cancels its resources before the next fallback pass.
    const keys = Object.keys(resolvedDataByKey).length;
    if (ctx.pendingUnwound && keys > prevKeys) unwinds++;
    else pass++;
    prevKeys = keys;
  }

  throw new Error(
    `[Purity] renderToString did not converge within ${MAX_PASSES} passes — ` +
      'a resource is likely creating new resources on every pass.',
  );
}

// Normalise the AbortSignal's reason into something throwable. Modern
// runtimes (Node 18+, Bun, Deno, browsers) populate `signal.reason` with
// a `DOMException('…','AbortError')` when `AbortController.abort()` is
// called without an argument, or whatever value the caller passed. If
// `reason` is missing (very old runtimes) we synthesise one so the
// rejection still has `name === 'AbortError'` for the standard
// `err.name === 'AbortError'` consumer pattern.
function abortReason(signal: AbortSignal): unknown {
  const reason = signal.reason;
  if (reason !== undefined) return reason;
  // Synthesised fallback.
  if (typeof DOMException === 'function') {
    return new DOMException('renderToString aborted', 'AbortError');
  }
  const err = new Error('renderToString aborted');
  (err as Error & { name: string }).name = 'AbortError';
  return err;
}
