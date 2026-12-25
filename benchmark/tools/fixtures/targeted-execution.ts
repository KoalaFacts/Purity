import { each, hydrate, mount, state, when } from '@purityjs/core';
import { html } from '@purityjs/core/jit';
import { store } from '@purityjs/core/store';
import { asyncRoute, type LoaderContext } from '@purityjs/router';
import { createRowSelection } from './row-selection.ts';
import { selectionCost, selectionLifecycle } from './selection-scenarios.ts';

declare global {
  interface Window {
    rowsProbe: {
      selectionCost: typeof selectionCost;
      selectionLifecycle: typeof selectionLifecycle;
    };
  }
}
window.rowsProbe = { selectionCost, selectionLifecycle };

// Same row bindings in all three modes. Only the source of selection changes.
type Mode = 'shared' | 'store' | 'owned';
async function selection(size: number, mode: Mode) {
  const rows = state(Array.from({ length: size }, (_, i) => ({ id: i + 1, label: state('row') })));
  const current = state(0);
  const [selected, update] = store<Record<number, boolean>>({});
  const live = createRowSelection();
  const table = document.createElement('table');
  const body = table.createTBody();
  document.body.append(table);
  let classes = 0,
    ids = 0,
    labels = 0,
    keys = 0,
    writes = 0;
  const app = mount(
    () =>
      each(
        rows,
        (item) => {
          const flag = mode === 'owned' ? live.subscribe(item().id) : undefined;
          return html`<tr class=${() => {
            classes++;
            const id = item().id;
            const active = flag ? flag() : mode === 'store' ? selected[id] : current() === id;
            return active ? 'danger' : '';
          }}><td>${() => {
            ids++;
            return String(item().id);
          }}</td><td>${() => {
            labels++;
            return item().label();
          }}</td></tr>`;
        },
        (row) => {
          keys++;
          return row.id;
        },
      ),
    body,
  );
  const observer = new MutationObserver((records) => {
    writes += records.length;
  });
  observer.observe(body, { subtree: true, attributeFilter: ['class'] });
  const first = body.rows[0];
  const second = body.rows[1];
  async function select(next: number) {
    classes = ids = labels = keys = writes = 0;
    if (mode === 'owned') live.select(next);
    else {
      const old = current.peek();
      if (mode === 'store' && old !== next)
        update((draft) => {
          if (old) delete draft[old];
          draft[next] = true;
        });
      current(next);
    }
    await Promise.resolve();
    writes += observer.takeRecords().length;
    const active = Array.from(
      body.querySelectorAll('tr.danger'),
      (row) => row.firstChild?.textContent,
    );
    return { classes, ids, labels, keys, writes, active };
  }
  const initial = await select(1);
  const change = await select(2);
  const repeat = await select(2);
  const stable =
    body.rows.length === size &&
    !!first &&
    !!second &&
    body.rows[0] === first &&
    body.rows[1] === second;
  const mountedKeys = live.size;
  const pair = rows.peek().slice(0, 2);
  rows([pair[1], pair[0]]);
  await Promise.resolve();
  const reordered =
    body.rows[0] === second && body.rows[1] === first && second.classList.contains('danger');
  rows([]);
  await Promise.resolve();
  const cleared = await select(1);
  const remaining = body.rows.length;
  const clearedKeys = live.size;
  rows(pair);
  await Promise.resolve();
  const restored =
    body.rows.length === 2 &&
    body.rows[0].classList.contains('danger') &&
    !body.rows[1].classList.contains('danger');
  const restoredKeys = live.size;
  observer.disconnect();
  app.unmount();
  table.remove();
  return {
    initial,
    change,
    repeat,
    stable,
    reordered,
    cleared,
    remaining,
    restored,
    mountedKeys,
    clearedKeys,
    restoredKeys,
    afterUnmount: live.size,
  };
}

export type Placement = 'root' | 'wrapped' | 'when' | 'each' | 'row when' | 'row each';

function adopt(placement: Placement) {
  const root = document.querySelector('#app')!;
  const button = root.querySelector('button');
  const seen = { loads: 0, views: 0, clicks: 0 };
  hydrate(root, () => {
    const view = asyncRoute(
      {
        pattern: '/items/:id',
        filePath: 'items/[id].ts',
        layouts: [],
        hasLoader: true,
        importFn: async () => ({
          loader: ({ params }: LoaderContext) => {
            seen.loads++;
            return params.id;
          },
          default: (_: unknown, id: string) => {
            seen.views++;
            const render = () => html`<button @click=${() => seen.clicks++}>${id}</button>`;
            if (placement === 'when') return when(() => true, render);
            if (placement === 'each') return each([id], render);
            if (placement === 'row when') return each([id], () => when(() => true, render));
            if (placement === 'row each') return each([id], () => each([id], render));
            return render();
          },
        }),
      },
      { id: '42' },
      { request: () => new Request('https://example.test/items/42') },
    );
    return placement === 'wrapped' ? html`<div>${view}</div>` : (view as Node);
  });
  return () => ({ ...seen, original: button === root.querySelector('button') });
}

declare global {
  interface Window {
    probe: { selection: typeof selection; adopt: typeof adopt };
    readRoute: ReturnType<typeof adopt>;
  }
}
window.probe = { selection, adopt };
