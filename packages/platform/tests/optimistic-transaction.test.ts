// @vitest-environment jsdom
// ADR 0049 + ADR 0059 slice 3 — optimistic() wired onto transaction() & store().

import { disposeScope, popContext, pushContext, type Scope, state, watch } from '@purityjs/signals';
import { store } from '@purityjs/core/store';
import { pendingTransactions } from '@purityjs/core/transaction';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { optimistic, serverAction } from '../src/actions.ts';
import { _resetQueryCache, query } from '../src/query.ts';
import { _clearActionRegistry } from '../src/server-action.ts';
import { _resetBfcacheRestoreSignal } from '../src/browser-signals/bfcache-restore-signal.ts';
import { _resetOnlineSignal } from '../src/browser-signals/online-signal.ts';
import { _resetPageVisibilitySignal } from '../src/browser-signals/page-visibility-signal.ts';

const tick = (): Promise<void> => new Promise<void>((r) => queueMicrotask(r));
const drain = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await tick();
};

function deferred<T = Response>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeAction(
  url: string,
  respond: (body: BodyInit | null, init?: RequestInit) => Response | Promise<Response>,
) {
  const a = serverAction(url, async () => new Response('unused'));
  (a as { invoke: (body?: BodyInit | null, init?: RequestInit) => Promise<Response> }).invoke =
    async (body, init) => respond(body ?? null, init);
  return a;
}

beforeEach(() => {
  _resetQueryCache();
  _resetPageVisibilitySignal();
  _resetOnlineSignal();
  _resetBfcacheRestoreSignal();
  _clearActionRegistry();
});

afterEach(() => {
  _resetQueryCache();
  _resetPageVisibilitySignal();
  _resetOnlineSignal();
  _resetBfcacheRestoreSignal();
  _clearActionRegistry();
});

describe('optimistic() backed by transaction() (SV2-007 slice 3)', () => {
  it('tracks pendingTransactions() across invoke() and drops in the commit batch', async () => {
    const title = state('v0');
    const updatedAt = state('t0');
    const frames: string[] = [];
    const stop = watch(() => {
      frames.push(`${title()}:${updatedAt()}:${pendingTransactions()}`);
    });

    const gate = deferred();
    const act = makeFakeAction('/save-article', () => gate.promise);
    const save = optimistic<{ title: string }>(act, {
      body: (args) => JSON.stringify(args),
      apply: ({ title: next }, tx) => {
        tx.optimistic(title, next);
      },
      commit: async (_args, res, tx) => {
        const data = (await res.json()) as { title: string; updatedAt: string };
        tx.set(title, data.title);
        tx.set(updatedAt, data.updatedAt);
      },
    });

    const pending = save.invoke({ title: 'draft' });
    await tick();
    expect(pendingTransactions()).toBe(1);
    expect(title.peek()).toBe('draft');

    gate.resolve(
      new Response(JSON.stringify({ title: 'Published', updatedAt: 't1' }), { status: 200 }),
    );
    const res = await pending;
    expect(res.status).toBe(200);
    await tick();

    expect(pendingTransactions()).toBe(0);
    expect(frames).toEqual(['v0:t0:0', 'draft:t0:1', 'Published:t1:0']);
    stop();
  });

  it('commits store() updates via tx.optimisticUpdate() + tx.update() and invalidates on success', async () => {
    let queryFetches = 0;
    query({
      key: ['doc', 1],
      fetcher: async () => {
        queryFetches++;
        return { id: 1, title: 'server' };
      },
    });
    await drain();
    expect(queryFetches).toBe(1);

    const [doc, updateDoc] = store({ title: 'Initial', updatedAt: 't0' });
    const frames: string[] = [];
    const stop = watch(() => {
      frames.push(`${doc.title}|${doc.updatedAt}|${pendingTransactions()}`);
    });

    const gate = deferred();
    const act = makeFakeAction('/save-doc', () => gate.promise);
    const saveDoc = optimistic<{ title: string }>(act, {
      body: (args) => JSON.stringify(args),
      apply: ({ title }, tx) => {
        tx.optimisticUpdate(updateDoc, (d) => {
          d.title = title;
        });
      },
      commit: (_args, _res, tx) => {
        tx.update(updateDoc, (d) => {
          d.title = 'Committed';
          d.updatedAt = 't2';
        });
      },
      invalidates: [['doc', 1]],
    });

    const run = saveDoc.invoke({ title: 'Optimistic' });
    await tick();
    expect(doc.title).toBe('Optimistic');
    expect(doc.updatedAt).toBe('t0');
    expect(pendingTransactions()).toBe(1);

    gate.resolve(new Response('ok', { status: 200 }));
    await run;
    await drain();

    expect(frames).toEqual(['Initial|t0|0', 'Optimistic|t0|1', 'Committed|t2|0']);
    expect(queryFetches).toBe(2);
    stop();
  });

  it('rolls back tx.optimistic() / tx.optimisticUpdate() and drops pending on HTTP 500 without throwing', async () => {
    const sig = state('base');
    const [doc, updateDoc] = store({ title: 'base-doc' });
    const gate = deferred();
    const act = makeFakeAction('/fail-500', () => gate.promise);
    let rollbackCount = 0;
    let settled: [Response | undefined, unknown] = [undefined, undefined];

    const actWrap = optimistic<string>(act, {
      body: (v) => v,
      apply: (v, tx) => {
        tx.optimistic(sig, v);
        tx.optimisticUpdate(updateDoc, (d) => {
          d.title = v;
        });
        return () => {
          rollbackCount++;
        };
      },
      commit: (_args, _res, tx) => {
        tx.set(sig, 'should-not-run');
      },
      onSettle: (_args, res, err) => {
        settled = [res, err];
      },
    });

    const run = actWrap.invoke('draft');
    expect(sig.peek()).toBe('draft');
    expect(doc.title).toBe('draft');
    expect(pendingTransactions()).toBe(1);

    gate.resolve(new Response('err', { status: 500 }));
    const res = await run;
    expect(res.status).toBe(500);
    expect(pendingTransactions()).toBe(0);
    expect(sig.peek()).toBe('base');
    expect(doc.title).toBe('base-doc');
    expect(rollbackCount).toBe(1);
    expect(settled[0]?.status).toBe(500);
    expect(settled[1]).toBeUndefined();
  });

  it('rolls back when network rejects or commit() throws', async () => {
    const sig = state('base');
    const [doc, updateDoc] = store({ title: 'base' });
    const act = makeFakeAction('/ok-then-commit-throw', () => new Response('ok', { status: 200 }));
    let manualRollback = 0;

    const actWrap = optimistic<string>(act, {
      body: (v) => v,
      apply: (v, tx) => {
        tx.optimistic(sig, v);
        tx.optimisticUpdate(updateDoc, (d) => {
          d.title = v;
        });
        tx.set(sig, 'staged-discarded');
        return () => {
          manualRollback++;
        };
      },
      commit: () => {
        throw new Error('bad payload');
      },
    });

    await expect(actWrap.invoke('tentative')).rejects.toThrow('bad payload');
    expect(pendingTransactions()).toBe(0);
    expect(sig.peek()).toBe('base');
    expect(doc.title).toBe('base');
    expect(manualRollback).toBe(1);
  });

  it('stacks overlapping optimistic() invokes cleanly over signal and store', async () => {
    const count = state(0);
    const [doc, updateDoc] = store({ count: 0 });
    const g1 = deferred();
    const g2 = deferred();
    let call = 0;
    const act = makeFakeAction('/inc', () => (++call === 1 ? g1.promise : g2.promise));

    const inc = optimistic<number>(act, {
      body: (n) => String(n),
      apply: (n, tx) => {
        tx.optimistic(count, n);
        tx.optimisticUpdate(updateDoc, (d) => {
          d.count += n;
        });
      },
      commit: (n, _res, tx) => {
        tx.set(count, n * 10);
        tx.update(updateDoc, (d) => {
          d.count += n;
        });
      },
    });

    const r1 = inc.invoke(1);
    const r2 = inc.invoke(2);
    expect(pendingTransactions()).toBe(2);
    expect(count.peek()).toBe(2);
    expect(doc.count).toBe(3);

    g1.resolve(new Response('ok', { status: 200 }));
    await r1;
    expect(pendingTransactions()).toBe(1);
    // r2 overlay stays on top for signal (2) and store base(1)+r2(2)=3.
    expect(count.peek()).toBe(2);
    expect(doc.count).toBe(3);

    g2.resolve(new Response('ok', { status: 200 }));
    await r2;
    expect(pendingTransactions()).toBe(0);
    expect(count.peek()).toBe(20);
    expect(doc.count).toBe(3);
  });

  it('aborts request, rolls back tx + manual rollback once, and rejects on owner disposal', async () => {
    const sig = state('idle');
    const [doc, updateDoc] = store({ status: 'idle' });
    let capturedSignal: AbortSignal | undefined;
    let manualRollbacks = 0;
    let settled: [Response | undefined, unknown] = [undefined, undefined];
    const gate = deferred();

    const act = makeFakeAction('/slow', (_body, init) => {
      capturedSignal = init?.signal ?? undefined;
      return gate.promise;
    });
    const save = optimistic<string>(act, {
      body: (s) => s,
      apply: (s, tx) => {
        tx.optimistic(sig, s);
        tx.optimisticUpdate(updateDoc, (d) => {
          d.status = s;
        });
        return () => {
          manualRollbacks++;
        };
      },
      onSettle: (_args, res, err) => {
        settled = [res, err];
      },
    });

    const scope: Scope = { disposers: null } as Scope;
    pushContext(scope);
    const req = save.invoke('saving');
    popContext();

    expect(pendingTransactions()).toBe(1);
    expect(sig.peek()).toBe('saving');
    expect(doc.status).toBe('saving');
    expect(capturedSignal?.aborted).toBe(false);

    disposeScope(scope);
    expect(capturedSignal?.aborted).toBe(true);
    expect(pendingTransactions()).toBe(0);
    expect(sig.peek()).toBe('idle');
    expect(doc.status).toBe('idle');

    await expect(req).rejects.toMatchObject({ name: 'AbortError' });
    expect(manualRollbacks).toBe(1);
    expect(settled[0]).toBeUndefined();
    expect((settled[1] as Error | undefined)?.name).toBe('AbortError');

    gate.resolve(new Response('late', { status: 200 }));
    await drain();
    expect(manualRollbacks).toBe(1);
    expect(sig.peek()).toBe('idle');
    expect(doc.status).toBe('idle');
  });
});
