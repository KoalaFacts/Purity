// Consumer of the built `@purityjs/core` declarations (SV2-014).
import { type AsyncComputeOptions, asyncCompute, isPending } from '@purityjs/core/async';
import { type ErrorFallback, errorBoundary } from '@purityjs/core/boundary';
import { from } from '@purityjs/core/from';
import {
  type RevealOptions,
  type RevealOrder,
  type RevealTail,
  loading as loadingBoundary,
  reveal,
} from '@purityjs/core/loading';
import {
  type ReconcileOptions,
  type StoreOptions,
  type StoreView,
  reconcile,
  store,
} from '@purityjs/core/store';
import { pendingTransactions, transaction } from '@purityjs/core/transaction';
import { enableStreamingHydration, hydrateStream } from '@purityjs/core/streaming';
import {
  type ResourceAccessor,
  type SlotAccessor,
  component,
  each,
  resource,
  slot,
  state,
} from '@purityjs/core';

import { type Equal, expectType } from './expect';

// component(): typed props and slots.
const Greeting = component<{ name: string; count?: number }, { footer: void; row: { id: number } }>(
  'x-greeting',
  (props, slots) => {
    const name: string = props.name;
    const count: number | undefined = props.count;
    const footer: Node | null = slots.footer();
    const row: Node | null = slots.row({ id: 1 });
    // @ts-expect-error props are typed
    const wrong: number = props.name;
    // @ts-expect-error unknown props are rejected
    void props.missing;
    // @ts-expect-error an exposed slot needs its argument
    slots.row();
    // @ts-expect-error exposed slot arguments are typed
    slots.row({ id: 'one' });
    void [name, count, footer, row, wrong];
    return document.createElement('div');
  },
);
Greeting({ name: 'Ada' });
Greeting({ name: 'Ada', count: 2 });
// @ts-expect-error a required prop is required
Greeting({});
// @ts-expect-error prop types are enforced at the call site
Greeting({ name: 1 });

const plain: SlotAccessor = slot();
const exposed: SlotAccessor<{ open: boolean }> = slot<{ open: boolean }>('item');
exposed({ open: true });
// @ts-expect-error a plain slot takes no argument
plain({ open: true });

// resource(): fetcher-only and source-keyed overloads.
const user = resource(async () => ({ id: 1 }));
expectType<Equal<typeof user, ResourceAccessor<{ id: number }>>>();
const id = state<number | null>(1);
const byId = resource(id, async (key, info) => {
  const n: number = key;
  const signal: AbortSignal = info.signal;
  void signal;
  return { id: n };
});
const current: { id: number } | undefined = byId();
const loading: boolean = byId.loading();
user.mutate({ id: 2 });
user.mutate((prev) => ({ id: (prev?.id ?? 0) + 1 }));
// @ts-expect-error a resource value may be undefined before it resolves
const eager: { id: number } = user();
// @ts-expect-error mutate() keeps the resource type
user.mutate({ id: '2' });
// @ts-expect-error the source key is non-nullable inside the fetcher
resource(id, async (key: null) => key);

// each(): item and key types flow from the list.
const rows = state([{ id: 1, label: 'a' }]);
each(
  rows,
  (row) => {
    const label: string = row().label;
    return label;
  },
  (row) => row.id,
);
each(rows, (row) => {
  // @ts-expect-error row accessors keep the item type
  const n: number = row().label;
  return String(n);
});

// asyncCompute() and store() from their opt-in entries.
const total = asyncCompute(async () => 42);
expectType<Equal<ReturnType<typeof total>, number>>();
try {
  const value: number = total();
  void value;
} catch (err) {
  const pending: boolean = isPending(err);
  void pending;
}
// @ts-expect-error async results unwrap the promise
const asString: string = total();
// AsyncIterable results (ADR 0054 slice 2) unwrap to the yielded type.
const ticks = asyncCompute(async function* () {
  yield 1;
});
expectType<Equal<ReturnType<typeof ticks>, number>>();
const syncValue = asyncCompute(() => 'x');
expectType<Equal<ReturnType<typeof syncValue>, string>>();
const asyncOpts: AsyncComputeOptions = { key: 'k' };
const keyedAsync = asyncCompute(async () => 7, asyncOpts);
const reactiveKeyAsync = asyncCompute(async () => true, { key: () => 'flag' });
expectType<Equal<ReturnType<typeof keyedAsync>, number>>();
expectType<Equal<ReturnType<typeof reactiveKeyAsync>, boolean>>();
// @ts-expect-error key option must be a string or getter returning string
asyncCompute(async () => 1, { key: 123 });

const storeOpts: StoreOptions = { key: undefined };
const [withStrKey] = store({ a: 1 }, { key: 'k' });
const [view, update] = store({ todos: [{ id: 1, done: false, text: 'a' }] }, storeOpts);
expectType<
  Equal<
    typeof view.todos,
    readonly { readonly id: number; readonly done: boolean; readonly text: string }[]
  >
>();
const done: boolean = view.todos[0]!.done;
update((draft) => {
  draft.todos.push({ id: 2, done: true, text: 'b' });
  const snap = { todos: [{ id: 1, done: true, text: 'a' }] };
  const opts: ReconcileOptions = { key: 'id', merge: false };
  reconcile(draft, snap);
  reconcile(draft.todos, snap.todos, opts);
  reconcile(draft, view);
  // @ts-expect-error wrong snapshot shape is rejected
  reconcile(draft, { todos: [{ id: 1, done: 'yes', text: 'a' }] });
  // @ts-expect-error non-array snapshot for an array target is rejected
  reconcile(draft.todos, { todos: [] });
});
const typedView: StoreView<{ todos: { id: number; done: boolean; text: string }[] }> = view;
// @ts-expect-error store key option must be string or undefined
store({ a: 1 }, { key: 123 });
// @ts-expect-error store views are read-only
view.todos[0]!.done = true;
update((draft) => {
  // @ts-expect-error the draft keeps the store's shape
  draft.todos.push({ id: 3, done: 'yes', text: 'c' });
});

// Transactions (ADR 0059): the result type, tracked pending count, and store draft helpers.
const saved = transaction(async (tx) => {
  tx.update(update, (d) => {
    d.todos.push({ id: 3, done: false, text: 'c' });
  });
  tx.optimisticUpdate(update, (d) => {
    d.todos[0]!.done = true;
  });
  tx.update(update, (d) => {
    // @ts-expect-error store draft shape is enforced on tx.update
    d.todos.push({ id: 4, done: 'nope', text: 'd' });
  });
  tx.optimisticUpdate(update, (d) => {
    // @ts-expect-error store draft shape is enforced on tx.optimisticUpdate
    d.todos[0]!.done = 'nope';
  });
  return 1;
});
expectType<Equal<typeof saved, Promise<number>>>();
expectType<Equal<ReturnType<typeof pendingTransactions>, number>>();
// @ts-expect-error the pending count takes no arguments
pendingTransactions(saved);

// External sources (ADR 0060 slice 2): the initial value removes `undefined`.
const price = from<number>((set) => {
  set(1);
  return () => {};
});
expectType<Equal<typeof price, () => number | undefined>>();
const seeded = from<number>(() => {}, 0);
expectType<Equal<typeof seeded, () => number>>();
// @ts-expect-error set() takes the source's value type
from<number>((set) => set('one'));
// @ts-expect-error the unsubscribe result must be a function
from<number>(() => 1);

// Error boundaries (ADR 0056).
const fb: ErrorFallback = (_err, reset) => {
  reset();
  return null;
};
const eb: DocumentFragment = errorBoundary(() => 'ok', fb);
// @ts-expect-error reset takes no arguments
const badFb: ErrorFallback = (_e, reset) => reset(1);
// @ts-expect-error fallback argument is required
errorBoundary(() => 'ok');

// Loading boundaries & reveal() coordination (ADR 0057).
const revealOrder: RevealOrder = 'together';
const revealTail: RevealTail = 'collapsed';
const revealOpts: RevealOptions = { order: revealOrder, tail: revealTail };
const lb: DocumentFragment = reveal(
  () =>
    loadingBoundary(
      () => 'ok',
      () => 'wait',
    ),
  revealOpts,
);
// @ts-expect-error invalid reveal order is rejected
reveal(() => 'ok', { order: 'sideways' });
// @ts-expect-error invalid reveal tail is rejected
reveal(() => 'ok', { tail: 'visible' });
// @ts-expect-error loading() fallback argument is required
loadingBoundary(() => 'ok');

// Opt-in incremental streaming hydration (ADR 0063).
enableStreamingHydration();
enableStreamingHydration(false);
const streamMount = hydrateStream(document.createElement('div'), () =>
  document.createElement('div'),
);
// @ts-expect-error hydrateStream component must return Node | DocumentFragment
hydrateStream(document.createElement('div'), () => 'ok');
streamMount.unmount();

void [current, loading, eager, asString, done, typedView, withStrKey, eb, badFb, lb];
