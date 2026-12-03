// Consumer of the built `@purityjs/platform` declarations (SV2-014).
import type { Transaction } from '@purityjs/core/transaction';
import {
  type OptimisticAction,
  type OptimisticOptions,
  type ServerAction,
  optimistic,
  serverAction,
} from '@purityjs/platform/actions';

const save = serverAction('/api/save', async (request: Request) => {
  const body: string = await request.text();
  return new Response(body, { status: 201 });
});
const action: ServerAction = save;
const url: string = save.url;
const pending: Promise<Response> = save.invoke(JSON.stringify({ ok: true }), { method: 'POST' });

const optOpts: OptimisticOptions<{ id: number; title: string }> = {
  body: ({ id, title }) => JSON.stringify({ id, title }),
  apply: (_args, tx: Transaction) => {
    void tx.signal;
    return () => {};
  },
  commit: (_args, res: Response, tx: Transaction) => {
    void [res.ok, tx.signal];
  },
};
const updateTitle: OptimisticAction<{ id: number; title: string }> = optimistic(save, optOpts);
const optPending: Promise<Response> = updateTitle.invoke({ id: 1, title: 'ok' });

// @ts-expect-error handlers must return a Response
serverAction('/api/bad', async () => ({ status: 200, body: 'oops' }));
// @ts-expect-error handlers must return a Response, not undefined
serverAction('/api/none', async () => undefined);
// @ts-expect-error the URL is a string
serverAction(42, async () => new Response());
// @ts-expect-error invoke() bodies are BodyInit
save.invoke({ ok: true });
// @ts-expect-error optimistic invoke() enforces TArgs
updateTitle.invoke({ id: 'one', title: 'ok' });
// @ts-expect-error optimistic body must return BodyInit | null
optimistic<{ id: number }>(save, { body: (a) => a.id });

void [action, url, pending, optPending];
