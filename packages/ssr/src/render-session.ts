import type { SSRRenderContext } from '@purityjs/core/ssr-bridge';
import { boundaryDeadline } from './boundary-deadline.ts';

// One session per string render, stream shell or streamed boundary. Only the
// boundary marker namespace is shared between a shell and its boundaries.
type RenderSession = Required<
  Pick<
    SSRRenderContext,
    | 'resolvedData'
    | 'resolvedErrors'
    | 'resolvedDataByKey'
    | 'resolvedErrorsByKey'
    | 'boundaryStartTimes'
    | 'boundaryDeadlines'
    | 'timedOutBoundaries'
    | 'boundaryAborts'
    | 'pendingResources'
    | 'boundaryIds'
  >
>;

export function createRenderSession(boundaryIds = new Map<string, number>()): RenderSession {
  return {
    resolvedData: [],
    resolvedErrors: [],
    // Resource keys such as __proto__ must remain ordinary cache keys.
    resolvedDataByKey: Object.create(null),
    resolvedErrorsByKey: Object.create(null),
    boundaryStartTimes: new Map(),
    boundaryDeadlines: new Map(),
    timedOutBoundaries: new Set(),
    boundaryAborts: new Map(),
    pendingResources: new Map(),
    boundaryIds,
  };
}

// Fresh counters and pending work per pass; cached values/deadlines survive
// retries. Mode-specific fields stay with the caller, including their absence.
export function createRenderContext(
  session: RenderSession,
  request: Request | undefined,
  signal: AbortSignal | undefined,
): SSRRenderContext {
  return {
    pendingPromises: [],
    resolvedData: session.resolvedData,
    resolvedErrors: session.resolvedErrors,
    resolvedDataByKey: session.resolvedDataByKey,
    resolvedErrorsByKey: session.resolvedErrorsByKey,
    resourceCounter: 0,
    suspenseCounter: 0,
    islandCounter: 0,
    boundaryStartTimes: session.boundaryStartTimes,
    boundaryDeadlines: session.boundaryDeadlines,
    timedOutBoundaries: session.timedOutBoundaries,
    pendingResources: session.pendingResources,
    boundaryIds: session.boundaryIds,
    request,
    signal,
  };
}

/** Copy optional HTTP status/headers metadata onto an output object. */
export function copyRouteMeta(
  target: { status?: number; headers?: Headers },
  src: { status?: number; headers?: Headers } | undefined,
): void {
  if (!src) return;
  if (src.status !== undefined) target.status = src.status;
  if (src.headers && [...src.headers].length > 0) target.headers = new Headers(src.headers);
}

/** True when `PendingError` should pause only for an SSR pass retry. */
export function isSSRPending(err: unknown, ctx: SSRRenderContext, before = 0): boolean {
  const pending =
    err != null &&
    typeof err === 'object' &&
    (err as { name?: unknown }).name === 'PendingError' &&
    ctx.pendingPromises.length > before;
  if (pending) ctx.pendingUnwound = true;
  return pending;
}

/** Invoke a boundary `onError` hook without letting hook errors abort rendering. */
export function reportSuspenseError(
  onError: ((err: unknown, info: { boundaryId: number; phase: string }) => void) | undefined,
  boundaryId: number,
  err: unknown,
  phase: string,
): void {
  if (!onError) return;
  try {
    onError(err, { boundaryId, phase });
  } catch (hookErr) {
    console.error(
      `[Purity] suspense() onError hook threw (boundary ${boundaryId}, phase ${phase}):`,
      hookErr,
    );
  }
}

/** Race pending SSR promises against the next deadline and optional abort signal. */
export async function awaitPass(
  ctx: SSRRenderContext,
  deadline: number,
  signal: AbortSignal | undefined,
  onTimeout: (id: number | undefined) => void,
  rejectOnAbort = false,
): Promise<void> {
  let clearDeadline: (() => void) | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const waits: Promise<unknown>[] = [
      Promise.all(ctx.pendingPromises).then(
        () => {},
        () => {},
      ),
      new Promise<void>((resolve) => {
        clearDeadline = boundaryDeadline(ctx, deadline, (id) => {
          onTimeout(id);
          resolve();
        });
      }),
    ];
    if (signal) {
      waits.push(
        new Promise<void>((resolve, reject) => {
          onAbort = () => (rejectOnAbort ? reject(signal.reason) : resolve());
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
}
