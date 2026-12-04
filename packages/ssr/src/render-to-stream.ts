// ---------------------------------------------------------------------------
// renderToStream — progressive SSR via Suspense boundaries (ADR 0006 Phase 3).
//
// Returns a `ReadableStream<Uint8Array>` that emits, in order:
//
//   1. Optional doctype prefix.
//   2. The shell — the full SSR HTML with each `suspense()` boundary's
//      fallback inline (markers `<!--s:N--><!--/s:N-->` wrap the fallback).
//      Top-level resources still block the shell via the existing multi-pass
//      loop; only suspense-wrapped views are deferred. The shell ends with
//      a single inline `<script>` containing `__purity_swap` so subsequent
//      chunks can splice resolved boundaries in.
//   3. One chunk per deferred boundary (in declaration order):
//      `<template id="purity-s-N">RESOLVED_HTML</template>
//       <script>__purity_swap(N)</script>`
//      Each boundary renders in its own SSRRenderContext + multi-pass loop,
//      with its own `{ timeout }` budget if the user supplied one.
//   4. Optional `<script id="__purity_resources__">…</script>` cache prime
//      (top-level + already-resolved entries; per-boundary resource emit is
//      Phase 6 second-half, deferred per the ADR).
//
// The buffered `renderToString` stays unchanged — apps that don't need
// progressive flush keep using it.
// ---------------------------------------------------------------------------

import {
  PURITY_SWAP_SOURCE,
  type SSRRevealGroup,
  cancelSSRBoundary,
  nextSSRBoundaryDeadline,
  popSSRRenderContext,
  pushSSRRenderContext,
} from '@purityjs/core/ssr-bridge';
import { valueToHtml } from './runtime.ts';
import { createRenderContext, createRenderSession, isSSRPending } from './render-session.ts';
import { boundaryDeadline } from './boundary-deadline.ts';
import { ensureSSRComponentRendererInstalled } from './component.ts';
import { renderCancellation } from './render-cancellation.ts';
import { SSRTimeoutError } from './timeout-error.ts';
import { buildResourceScript, serializeResourceScriptPayload } from './resource-script.ts';
import { snapshotRenderOptions, validateRenderOptions } from './render-options.ts';

const DEFAULT_TIMEOUT = 5000;
const MAX_PASSES = 10;

export interface RenderToStreamOptions {
  /**
   * Maximum ms to wait for any single boundary's resources before falling
   * back to its `fallback()` HTML. Distinct from the global response
   * budget — each boundary gets its own clock so a slow boundary can't
   * stall siblings. Default 5000.
   */
  timeout?: number;
  /**
   * Inline a JSON snapshot of resolved resources from the shell into the
   * output. Per-boundary resource entries are NOT serialised here — that
   * lands in Phase 6 second-half (per ADR 0006 plan).
   */
  serializeResources?: boolean;
  /** Optional doctype prefix (e.g. `'<!doctype html>'`). */
  doctype?: string;
  /**
   * Strict-CSP nonce. Emitted as `nonce="…"` on every inline `<script>` we
   * write — the swap helper, each per-boundary swap call, and the
   * resource-cache priming payload. Same alphabet rule as renderToString:
   * `[A-Za-z0-9+/=_-]+`.
   */
  nonce?: string;
  /**
   * Cancel mid-stream. When the signal fires we close the controller and
   * drop any in-flight boundary renders. Useful for client-disconnect
   * cleanup at the adapter layer.
   */
  signal?: AbortSignal;
  /**
   * The incoming HTTP `Request` that triggered this render. Exposed to
   * shell + per-boundary components via `getRequest()` so they can read
   * URL / headers / method / cookies and branch SSR output per-request.
   * Standard Web Platform `Request` — works on Node 18+, Bun, Deno,
   * Cloudflare Workers, and Vercel Edge. ADR 0009.
   */
  request?: Request;
  /**
   * Decides when deferred `suspense()` views start and in which order their
   * chunks are written. By default views render one after another and chunks
   * follow declaration order (ADR 0006). `boundaryConcurrency(n)` from the
   * opt-in `@purityjs/ssr/concurrency` entry renders up to n at once and
   * writes each chunk as its view settles (ADR 0062).
   */
  boundaries?: BoundaryScheduler;
}

/**
 * Runs deferred boundary views. `jobs` yields one `[id, start]` pair per
 * boundary, lazily: pulling the next pair is what makes the stream start that
 * boundary's bookkeeping, and calling `start()` renders its view. The
 * scheduler yields each `[id, result]` when it should be written. Pulling
 * from `jobs` only after the stream asks for the next result keeps consumer
 * backpressure in force.
 */
export type BoundaryScheduler = <T>(
  jobs: IterableIterator<[id: number, start: () => Promise<T>]>,
) => AsyncIterable<[id: number, result: T]>;

// ADR 0006: one view at a time, chunks in declaration order.
const inOrder: BoundaryScheduler = async function* (jobs) {
  for (const [id, start] of jobs) yield [id, await start()];
};

/** Shell metadata available before a streaming response is sent. */
export interface RenderToStreamResponse {
  body: ReadableStream<Uint8Array>;
  head: string;
  status?: number;
  headers?: Headers;
}

/**
 * Render a Purity component to a streaming HTTP response.
 *
 * @example
 * ```ts
 * const stream = renderToStream(App, { doctype: '<!doctype html>' });
 * return new Response(stream, { headers: { 'content-type': 'text/html' } });
 * ```
 */
export function renderToStream(
  component: () => unknown,
  options: RenderToStreamOptions = {},
): ReadableStream<Uint8Array> {
  const schedule = options.boundaries ?? inOrder;
  options = snapshotRenderOptions(options, 'stream');
  validateRenderOptions(options, 'renderToStream');
  return createStream(
    (signal) => renderShell(component, options.timeout ?? DEFAULT_TIMEOUT, options.request, signal),
    options,
    schedule,
  );
}

/**
 * Finish the shell before returning its HTTP metadata and the progressive body.
 * A loader's Web Response rejects this promise unchanged, so an adapter can
 * return redirects or custom bodies before sending HTML headers.
 */
export async function renderToStreamResponse(
  component: () => unknown,
  options: RenderToStreamOptions = {},
): Promise<RenderToStreamResponse> {
  const schedule = options.boundaries ?? inOrder;
  options = snapshotRenderOptions(options, 'stream');
  validateRenderOptions(options, 'renderToStreamResponse');
  const cancellation = renderCancellation(options.request, options.signal);
  let shell: ShellResult;
  try {
    shell = await renderShell(
      component,
      options.timeout ?? DEFAULT_TIMEOUT,
      options.request,
      cancellation.signal,
    );
    cancellation.signal.throwIfAborted();
  } catch (error) {
    cancellation.abort(error);
    throw error;
  } finally {
    cancellation.finish();
  }
  const result: RenderToStreamResponse = {
    body: createStream(() => Promise.resolve(shell), options, schedule),
    head: shell.head,
  };
  if (shell.status !== undefined) result.status = shell.status;
  if (shell.headers && [...shell.headers].length > 0) result.headers = new Headers(shell.headers);
  return result;
}

function createStream(
  getShell: (signal: AbortSignal) => Promise<ShellResult>,
  options: RenderToStreamOptions,
  schedule: BoundaryScheduler,
): ReadableStream<Uint8Array> {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;
  const serialize = options.serializeResources ?? true;
  const prefix = options.doctype ?? '';
  const nonce = options.nonce;
  const cancellation = renderCancellation(options.request, options.signal);
  const signal = cancellation.signal;
  const request = options.request;
  const encoder = new TextEncoder();
  const bufferBytes = 64 * 1024;
  let cancelled = false;
  const workAbort = new AbortController();
  let onAbort: (() => void) | undefined;
  let pendingBoundaries: ShellResult['boundaries'] | undefined;
  let activeShell: ShellResult | undefined;
  type DeferredBoundary = NonNullable<
    ShellResult['boundaries'] extends Map<number, infer V> ? V : never
  >;
  interface ActiveRevealGroup {
    order: SSRRevealGroup['order'];
    memberIds: number[];
    settled: Map<number, BoundaryResult | null>;
    cursor: number;
  }
  const pendingQueue: Array<[number, DeferredBoundary]> = [];
  const activeRevealGroups = new Set<ActiveRevealGroup>();
  const memberToGroup = new Map<number, ActiveRevealGroup>();
  // finish() aborts the internal scope after success too; only a consumer or
  // external signal cancellation should suppress the final close or error.
  const isAborted = (): boolean => cancelled;

  function finish(): void {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    workAbort.abort();
    cancellation.finish();
    pendingBoundaries?.clear();
    pendingQueue.length = 0;
    memberToGroup.clear();
    for (const group of activeRevealGroups) group.settled.clear();
    activeRevealGroups.clear();
    if (activeShell) releaseShellResources(activeShell);
  }

  function* encodeChunks(text: string): Generator<Uint8Array> {
    // UTF-8 needs at most three bytes per UTF-16 code unit, including lone
    // surrogates. Keep the exact-sized fast path for small output.
    if (text.length <= Math.floor(bufferBytes / 3)) {
      yield encoder.encode(text);
      return;
    }
    for (let offset = 0; offset < text.length;) {
      // Bound the input window too, avoiding repeated copies of the remaining
      // string. Never cut a valid surrogate pair at the window's end.
      let end = Math.min(text.length, offset + bufferBytes);
      if (end < text.length) {
        const last = text.charCodeAt(end - 1);
        const next = text.charCodeAt(end);
        if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
      }
      // Each yield owns its buffer: reusing it would mutate chunks that the
      // consumer still holds. encodeInto stops before an incomplete scalar.
      const bytes = new Uint8Array(Math.min(bufferBytes, (end - offset) * 3));
      const { read, written } = encoder.encodeInto(text.slice(offset, end), bytes);
      offset += read;
      yield bytes.subarray(0, written);
    }
  }

  function buildShellOutput(shell: ShellResult): string {
    let head = prefix + shell.html;
    if (serialize) {
      head += buildResourceScript(shell.resolvedData, shell.resolvedDataByKey, nonce);
    }
    // Inject the swap helper once, immediately after the shell.
    if (shell.boundaries.size > 0) head += scriptTag(PURITY_SWAP_SOURCE, nonce);
    // The snapshot is now in the wire string. Deferred boundaries have
    // separate caches; existing resource accessors retain their own values.
    releaseShellResources(shell);
    shell.html = '';
    return head;
  }

  async function* produce(): AsyncGenerator<Uint8Array, void> {
    try {
      // ----- Shell render --------------------------------------------------
      // Multi-pass loop for top-level resources; suspense() defers its
      // view via streamingBoundaries instead of awaiting inline.
      const shell = await getShell(workAbort.signal);
      activeShell = shell;
      pendingBoundaries = shell.boundaries;
      if (isAborted()) return;

      // The encoder owns the assembled string only while draining the shell.
      yield* encodeChunks(buildShellOutput(shell));

      // ----- Boundary chunks ----------------------------------------------
      // Enqueue root boundaries and drain nested children + reveal groups.
      const enqueueBoundaries = (
        boundaries: ShellResult['boundaries'],
        groups: SSRRevealGroup[],
      ): void => {
        for (let i = 0; i < groups.length; i++) {
          const g = groups[i]!;
          const memberIds = g.order === 'backwards' ? [...g.memberIds].reverse() : [...g.memberIds];
          const active: ActiveRevealGroup = {
            order: g.order,
            memberIds,
            settled: new Map(),
            cursor: 0,
          };
          activeRevealGroups.add(active);
          for (let j = 0; j < memberIds.length; j++) memberToGroup.set(memberIds[j]!, active);
        }
        if (boundaries.size > 0) {
          pendingQueue.unshift(...boundaries);
          boundaries.clear();
        }
      };

      const releaseSettled = (
        id: number,
        result: BoundaryResult | null,
      ): Array<[number, BoundaryResult | null]> => {
        const group = memberToGroup.get(id);
        if (!group) return [[id, result]];
        group.settled.set(id, result);
        const ready: Array<[number, BoundaryResult | null]> = [];
        if (group.order === 'together') {
          if (group.settled.size < group.memberIds.length) return ready;
          for (let i = 0; i < group.memberIds.length; i++) {
            const memberId = group.memberIds[i]!;
            ready.push([memberId, group.settled.get(memberId)!]);
            memberToGroup.delete(memberId);
          }
          group.settled.clear();
          activeRevealGroups.delete(group);
          return ready;
        }
        while (group.cursor < group.memberIds.length) {
          const nextId = group.memberIds[group.cursor]!;
          if (!group.settled.has(nextId)) break;
          const nextRes = group.settled.get(nextId)!;
          group.settled.delete(nextId);
          memberToGroup.delete(nextId);
          ready.push([nextId, nextRes]);
          group.cursor++;
        }
        if (group.cursor === group.memberIds.length) activeRevealGroups.delete(group);
        return ready;
      };

      enqueueBoundaries(shell.boundaries, shell.revealGroups);

      // Dynamic pull-driven iterator so nested child boundaries enqueued when a
      // parent settles can be pulled within the active schedule() pass.
      const jobs: IterableIterator<[number, () => Promise<BoundaryResult | null>]> = {
        next(): IteratorResult<[number, () => Promise<BoundaryResult | null>]> {
          while (pendingQueue.length > 0) {
            if (isAborted()) return { value: undefined, done: true };
            const [id, boundary] = pendingQueue.shift()!;
            // Defense-in-depth: validate integer boundary id before emitting
            // `<script>__purity_swap(N)`.
            if (!Number.isSafeInteger(id) || id < 0) {
              console.error(
                `[Purity] renderToStream: refusing to emit chunk for non-integer boundary id ${String(
                  id,
                )}; skipping.`,
              );
              continue;
            }
            return {
              value: [
                id,
                () =>
                  renderBoundary(
                    id,
                    boundary,
                    timeout,
                    request,
                    workAbort.signal,
                    shell.boundaryIds,
                  ),
              ],
              done: false,
            };
          }
          return { value: undefined, done: true };
        },
        [Symbol.iterator]() {
          return jobs;
        },
      };

      while (pendingQueue.length > 0 && !isAborted()) {
        for await (const [id, result] of schedule(jobs)) {
          if (isAborted()) break;
          for (const [emitId, emitResult] of releaseSettled(id, result)) {
            if (isAborted()) break;
            // null signals "boundary couldn't produce content; leave fallback."
            if (emitResult === null) continue;
            if (/<\/template[\s>/]/i.test(emitResult.html)) {
              console.error(
                `[Purity] renderToStream: boundary ${emitId} HTML contained </template>; ` +
                  'refusing to emit chunk to prevent <template> breakout. Leaving shell fallback in place.',
              );
              continue;
            }
            let chunk = `<template id="purity-s-${emitId}">${emitResult.html}</template>`;
            if (serialize) {
              const cache = buildBoundaryResourceScript(
                emitId,
                emitResult.resolvedDataByKey,
                nonce,
              );
              if (cache) chunk += cache;
            }
            chunk += scriptTag(`__purity_swap(${emitId});`, nonce);
            yield* encodeChunks(chunk);
            if (emitResult.boundaries.size > 0) {
              enqueueBoundaries(emitResult.boundaries, emitResult.revealGroups);
            }
          }
        }
      }
    } catch (error) {
      workAbort.abort(error);
      if (!isAborted()) throw error;
    } finally {
      finish();
    }
  }

  const output = produce();
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        onAbort = () => {
          cancelled = true;
          workAbort.abort(signal.reason);
          controller.close();
          finish();
          void output.return(undefined);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      },
      async pull(controller) {
        // Only advance the producer when the stream has room. In particular,
        // do not start the next boundary while queued output is backpressured.
        try {
          const next = await output.next();
          if (isAborted()) return;
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (error) {
          if (!isAborted()) controller.error(error);
        }
      },
      cancel(reason) {
        cancelled = true;
        workAbort.abort(reason);
        // Detach immediately, including when the generator has never started
        // or is suspended at a yield rather than awaiting a cancellable resource.
        finish();
        return output.return(undefined).then(() => undefined);
      },
    },
    // One queued transport chunk, each capped at 64 KiB by encodeChunks().
    { highWaterMark: 1 },
  );
}

function releaseShellResources(shell: ShellResult): void {
  shell.resolvedData.length = 0;
  for (const key of Object.keys(shell.resolvedDataByKey)) delete shell.resolvedDataByKey[key];
}

function collapseBoundaryBody(html: string, id: number): string {
  const open = `<!--s:${id}-->`;
  const close = `<!--/s:${id}-->`;
  const start = html.indexOf(open);
  if (start === -1) return html;
  const bodyStart = start + open.length;
  const end = html.indexOf(close, bodyStart);
  if (end === -1) return html;
  return `${html.slice(0, bodyStart)}${html.slice(end)}`;
}

function finalizeRevealGroups(
  html: string,
  groups: SSRRevealGroup[] | undefined,
  boundaries: ShellResult['boundaries'],
): { html: string; groups: SSRRevealGroup[] } {
  if (!groups?.length) return { html, groups: [] };
  const active: SSRRevealGroup[] = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]!;
    const seen = new Set<number>();
    const memberIds: number[] = [];
    for (let j = 0; j < g.memberIds.length; j++) {
      const id = g.memberIds[j]!;
      if (!seen.has(id) && boundaries.has(id)) {
        seen.add(id);
        memberIds.push(id);
      }
    }
    if (g.tail === 'collapsed' && memberIds.length > 1) {
      const collapseIds = g.order === 'backwards' ? memberIds.slice(0, -1) : memberIds.slice(1);
      for (let j = 0; j < collapseIds.length; j++)
        html = collapseBoundaryBody(html, collapseIds[j]!);
    }
    if (memberIds.length > 1) active.push({ order: g.order, tail: g.tail, memberIds });
  }
  return { html, groups: active };
}

interface ShellResult {
  html: string;
  head: string;
  status?: number;
  headers?: Headers;
  resolvedData: unknown[];
  resolvedDataByKey: Record<string, unknown>;
  boundaryIds: Map<string, number>;
  boundaries: Map<
    number,
    {
      view: () => unknown;
      fallback: () => unknown;
      deadline?: number;
      onError?: (err: unknown, info: { boundaryId: number; phase: string }) => void;
    }
  >;
  revealGroups: SSRRevealGroup[];
}

async function renderShell(
  component: () => unknown,
  timeout: number,
  request: Request | undefined,
  signal: AbortSignal | undefined,
): Promise<ShellResult> {
  ensureSSRComponentRendererInstalled();
  const start = Date.now();
  const session = createRenderSession();
  const { resolvedData, resolvedDataByKey, boundaryIds } = session;
  const inlineBoundaries = new Set<number>();
  const streamingBoundaries: ShellResult['boundaries'] = new Map();

  let html = '';
  // Discovery of synchronous inline boundaries does not consume async passes.
  for (let pass = 0, unwinds = 0; pass < MAX_PASSES && unwinds < 256;) {
    if (signal?.aborted) throw signal.reason;
    // Reset the registered boundary set on each pass — only the LAST pass's
    // suspense() registrations describe the true wire order. (Earlier-pass
    // registrations come from the same suspense() calls and would just
    // duplicate entries.)
    streamingBoundaries.clear();
    const inlineCount = inlineBoundaries.size;

    const ctx = createRenderContext(session, request, signal);
    ctx.streamingMode = true;
    ctx.streamingBoundaries = streamingBoundaries;
    ctx.inlineBoundaries = inlineBoundaries;
    if (inlineBoundaries.size > 0) ctx.boundaryAborts = session.boundaryAborts;
    ctx.head = [];
    pushSSRRenderContext(ctx);
    try {
      html = valueToHtml(component());
    } catch (err) {
      if (!isSSRPending(err, ctx)) throw err;
    } finally {
      popSSRRenderContext();
    }

    if (signal?.aborted) throw signal.reason;
    if (ctx.pendingPromises.length === 0) {
      if (inlineBoundaries.size !== inlineCount) {
        if (Date.now() - start >= timeout)
          throw new SSRTimeoutError('shell', timeout, '[Purity] renderToStream shell timed out.');
        continue;
      }
      if (ctx.hiddenBoundaries) {
        const visible = new Set(
          Array.from(html.matchAll(/<!--s:(\d+)-->/g), (match) => Number(match[1])),
        );
        for (const id of ctx.hiddenBoundaries) if (!visible.has(id)) streamingBoundaries.delete(id);
      }
      const finalized = finalizeRevealGroups(html, ctx.revealGroups, streamingBoundaries);
      return {
        html: finalized.html,
        head: (ctx.head ?? []).join(''),
        status: ctx.routeResponse?.status,
        headers: ctx.routeResponse?.headers,
        resolvedData,
        resolvedDataByKey,
        boundaryIds,
        boundaries: streamingBoundaries,
        revealGroups: finalized.groups,
      };
    }

    const remaining = timeout - (Date.now() - start);
    if (remaining <= 0) {
      throw new SSRTimeoutError(
        'shell',
        timeout,
        `[Purity] renderToStream shell timed out after ${timeout}ms with ` +
          `${ctx.pendingPromises.length} pending top-level resource(s). ` +
          'Wrap slow data in suspense() to keep the shell streaming.',
      );
    }

    let timedOut = false;
    const prevResolvedKeys = Object.keys(resolvedDataByKey).length;
    // Clear the loser timer so it doesn't stay armed (and keep the event
    // loop alive) for `remaining` ms after the resources already settled.
    // try/finally so the clear happens even when Promise.all rejects —
    // the post-await clear was previously skipped on the throw path.
    let clearDeadline: (() => void) | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const waits: Promise<unknown>[] = [
        Promise.all(ctx.pendingPromises),
        new Promise<void>((resolve) => {
          clearDeadline = boundaryDeadline(ctx, start + timeout, (id) => {
            timedOut = id === undefined;
            resolve();
          });
        }),
      ];
      if (signal) {
        waits.push(
          new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();
          }),
        );
      }
      await Promise.race(waits);
    } finally {
      clearDeadline?.();
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
    if (timedOut) {
      throw new SSRTimeoutError(
        'shell',
        timeout,
        `[Purity] renderToStream shell timed out after ${timeout}ms while ` +
          'awaiting top-level resources.',
      );
    }
    if (ctx.pendingUnwound && Object.keys(resolvedDataByKey).length > prevResolvedKeys) {
      unwinds++;
    } else {
      pass++;
    }
  }

  throw new Error(
    `[Purity] renderToStream shell did not converge within ${MAX_PASSES} passes — ` +
      'a top-level resource is likely creating new resources on every pass.',
  );
}

interface BoundaryResult {
  html: string;
  resolvedData: unknown[];
  resolvedDataByKey: Record<string, unknown>;
  boundaries: ShellResult['boundaries'];
  revealGroups: SSRRevealGroup[];
}

async function renderBoundary(
  boundaryId: number,
  boundary: ShellResult['boundaries'] extends Map<number, infer V> ? V : never,
  timeout: number,
  request: Request | undefined,
  signal: AbortSignal,
  boundaryIds: Map<string, number>,
): Promise<BoundaryResult | null> {
  const start = Date.now();
  const session = createRenderSession(boundaryIds);
  const { resolvedData, resolvedDataByKey, boundaryDeadlines } = session;
  const inlineBoundaries = new Set<number>();
  const childBoundaries: ShellResult['boundaries'] = new Map();
  // View deadlines retain the shell's first-encounter clock. Fallbacks
  // have the remaining renderer budget and never inherit a canceled view.
  const renderDeadline = start + timeout;
  const viewDeadline = Math.min(renderDeadline, boundary.deadline ?? Infinity);
  // Zero and -1 are private operation groups in this boundary-local context;
  // nested suspense() IDs are positive and share the stream's marker namespace.
  boundaryDeadlines.set(0, viewDeadline);
  boundaryDeadlines.set(-1, renderDeadline);

  const reportError = (err: unknown, phase: string): void => {
    if (boundary.onError) {
      try {
        boundary.onError(err, { boundaryId, phase });
      } catch (hookErr) {
        console.error(
          `[Purity] suspense() onError hook threw (boundary ${boundaryId}, phase ${phase}):`,
          hookErr,
        );
      }
    }
  };
  const timeoutErr = () => new DOMException('Suspense boundary timed out', 'TimeoutError');

  let html = '';
  let viewTimedOut = false;
  for (let pass = 0, unwinds = 0; pass < MAX_PASSES && unwinds < 256;) {
    if (signal.aborted) return null;
    childBoundaries.clear();
    const inlineCount = inlineBoundaries.size;
    const deadlineExpired = !viewTimedOut && Date.now() >= viewDeadline;
    if (deadlineExpired) {
      reportError(undefined, 'timeout');
      viewTimedOut = true;
    }
    const ctx = createRenderContext(session, request, signal);
    ctx.boundaryAborts = session.boundaryAborts;
    ctx.boundaryPath = `stream:${boundaryId}/${viewTimedOut ? 'fallback' : 'view'}`;
    ctx.boundaryIdStack = [viewTimedOut ? -1 : 0];
    if (!viewTimedOut) {
      ctx.streamingMode = true;
      ctx.streamingBoundaries = childBoundaries;
      ctx.inlineBoundaries = inlineBoundaries;
    }
    if (deadlineExpired) {
      cancelSSRBoundary(ctx, 0, timeoutErr());
    }
    pushSSRRenderContext(ctx);
    let viewThrewAndExhausted = false;
    let viewThrewNeedsRetry = false;
    try {
      html = valueToHtml(viewTimedOut ? boundary.fallback() : boundary.view());
    } catch (err) {
      if (!viewTimedOut && isSSRPending(err, ctx)) {
        // Keyed asyncCompute() started an SSR fetch and threw PendingError;
        // await ctx.pendingPromises below and retry on the next pass.
      } else {
        reportError(err, viewTimedOut ? 'fallback' : 'view');
        if (viewTimedOut) {
          cancelSSRBoundary(ctx, -1, err);
          // Fallback also threw inside the boundary. Return null so the
          // streaming loop skips this boundary's chunk — the shell already
          // rendered (its own pass-1 call to) the fallback, and replacing
          // it with empty content would wipe what the user can see.
          console.error(
            `[Purity] renderToStream: boundary ${boundaryId} fallback threw; ` +
              'leaving the shell fallback in place.',
            err,
          );
          viewThrewAndExhausted = true;
        } else {
          console.error(
            `[Purity] renderToStream: boundary ${boundaryId} view threw; ` +
              'rendering fallback for this boundary.',
            err,
          );
          // Mark the boundary as cancelled so any resource() registered
          // inside view() before the throw — whose fetcher is still in
          // flight — has its `.then()` short-circuit instead of writing
          // into the boundary-scoped `resolvedDataByKey` we'd otherwise
          // serialize alongside the retry's fallback chunk. Mirrors the
          // sync-SSR fix in `control.ts` so streaming and non-streaming
          // agree on what "this boundary's resources are stale" means.
          cancelSSRBoundary(ctx, 0, err);
          viewTimedOut = true;
          viewThrewNeedsRetry = true;
        }
      }
    } finally {
      // Single pop point. The previous code popped inside the catch
      // before `return null` / `continue`, AND popped again in finally —
      // a double-pop on every boundary throw. SSRRenderContext is a
      // single-slot module-global, so a double-pop nulled the outer
      // render's slot (or, with a future fix to stack-ify it, would
      // pop the parent's frame off too).
      popSSRRenderContext();
    }
    if (signal.aborted) return null;
    if (viewThrewAndExhausted) return null;
    if (viewThrewNeedsRetry) {
      pass++;
      continue;
    }

    if (ctx.pendingPromises.length === 0) {
      if (!viewTimedOut) {
        if (inlineBoundaries.size !== inlineCount) {
          if (Date.now() >= viewDeadline) {
            cancelSSRBoundary(ctx, 0, timeoutErr());
            reportError(undefined, 'timeout');
            viewTimedOut = true;
            pass++;
          }
          continue;
        }
        if (ctx.hiddenBoundaries) {
          const visible = new Set(
            Array.from(html.matchAll(/<!--s:(\d+)-->/g), (match) => Number(match[1])),
          );
          for (const id of ctx.hiddenBoundaries) if (!visible.has(id)) childBoundaries.delete(id);
        }
        const finalized = finalizeRevealGroups(html, ctx.revealGroups, childBoundaries);
        return {
          html: finalized.html,
          resolvedData,
          resolvedDataByKey,
          boundaries: childBoundaries,
          revealGroups: finalized.groups,
        };
      }
      return {
        html,
        resolvedData,
        resolvedDataByKey,
        boundaries: new Map(),
        revealGroups: [],
      };
    }

    const nearest = nextSSRBoundaryDeadline(ctx);
    const deadline = Math.min(renderDeadline, nearest?.deadline ?? Infinity);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const id = nearest?.id ?? (viewTimedOut ? -1 : 0);
      cancelSSRBoundary(ctx, id, timeoutErr());
      if (id > 0) {
        pass++;
        continue;
      }
      if (viewTimedOut) {
        // Fallback's resources timed out too. Same reasoning as the
        // catch-block null return above — leave the shell fallback in
        // place rather than wipe it with an empty swap.
        return null;
      }
      reportError(undefined, 'timeout');
      viewTimedOut = true;
      pass++;
      continue;
    }

    let expiredId: number | undefined;
    let raceTimedOut = false;
    let clearDeadline: (() => void) | undefined;
    let onAbort: (() => void) | undefined;
    const prevResolvedKeys = Object.keys(resolvedDataByKey).length;
    try {
      await Promise.race([
        Promise.all(ctx.pendingPromises),
        new Promise<void>((resolve) => {
          clearDeadline = boundaryDeadline(ctx, renderDeadline, (id) => {
            raceTimedOut = true;
            expiredId = id;
            if (id === undefined) cancelSSRBoundary(ctx, viewTimedOut ? -1 : 0, timeoutErr());
            resolve();
          });
        }),
        new Promise<void>((resolve) => {
          onAbort = resolve;
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
        }),
      ]);
    } finally {
      // try/finally so the clear runs even when Promise.all rejects.
      clearDeadline?.();
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
    if (signal.aborted) return null;
    if (raceTimedOut) {
      if (expiredId !== undefined && expiredId > 0) {
        pass++;
        continue;
      }
      // viewTimedOut means we're already in the fallback pass and IT
      // timed out too — return null so the loop skips the chunk and the
      // shell fallback survives.
      if (viewTimedOut) return null;
      reportError(undefined, 'timeout');
      viewTimedOut = true;
    }
    if (ctx.pendingUnwound && Object.keys(resolvedDataByKey).length > prevResolvedKeys) {
      unwinds++;
    } else {
      pass++;
    }
  }

  // Didn't converge — give up gracefully and leave the shell fallback in
  // place. Returning null tells the streaming loop to skip this
  // boundary's chunk entirely so the swap can't wipe what the shell
  // already rendered.
  console.error(
    `[Purity] renderToStream: boundary ${boundaryId} did not converge within ${MAX_PASSES} passes; ` +
      'leaving shell fallback in place.',
  );
  return null;
}

// Per-boundary cache prime — only emitted when at least one keyed resource
// resolved during the boundary's render. The script id is
// `__purity_resources_N__` where N matches the boundary's `<!--s:N-->`
// marker; the client merges all such scripts into the global keyed cache
// during `hydrate()` priming.
function buildBoundaryResourceScript(
  boundaryId: number,
  keyed: Record<string, unknown>,
  nonce: string | undefined,
): string {
  const keys = Object.keys(keyed);
  if (keys.length === 0) return '';
  return serializeResourceScriptPayload({ keyed }, `__purity_resources_${boundaryId}__`, nonce);
}

function scriptTag(body: string, nonce: string | undefined): string {
  const nonceAttr = nonce ? ` nonce="${nonce}"` : '';
  return `<script${nonceAttr}>${body}</script>`;
}
