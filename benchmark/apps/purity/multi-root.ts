import { each, mount, onDispose, state, watch } from '@purityjs/core';

interface RowItem {
  id: string;
  label: string;
}

const rows = state<RowItem[]>([
  { id: 'A', label: 'A' },
  { id: 'B', label: 'B' },
  { id: 'C', label: 'C' },
]);

const disposed: Record<string, number> = {};
(window as Window & { __multiRootDisposed?: Record<string, number> }).__multiRootDisposed =
  disposed;

const root = document.getElementById('multi-root')!;
const lastAction = document.getElementById('last-action')!;

const handle = mount(
  () =>
    each(
      () => rows(),
      (item, _initialIndex, pos) => {
        const key = item().id;
        const fragment = document.createDocumentFragment();
        const label = document.createElement('b');
        label.dataset.key = key;
        const input = document.createElement('input');
        input.dataset.key = key;
        input.value = key;
        input.setAttribute('aria-label', `Row ${key}`);
        const action = document.createElement('button');
        action.type = 'button';
        action.dataset.action = key;
        action.textContent = `Act ${key}`;
        action.addEventListener('click', () => {
          const current = item();
          lastAction.textContent = `${current.id}:${current.label}@${pos()}`;
        });
        watch(() => {
          label.textContent = `${item().label}@${pos()}`;
        });
        onDispose(() => {
          disposed[key] = (disposed[key] ?? 0) + 1;
        });
        fragment.append(label, input, action);
        return fragment;
      },
      (item) => item.id,
    ),
  root,
);

function pickRow(id: string): RowItem {
  return rows().find((row) => row.id === id) ?? { id, label: id };
}

document.getElementById('prepend')!.addEventListener('click', () => {
  rows([{ id: 'P', label: 'P' }, ...rows()]);
});
document.getElementById('replace')!.addEventListener('click', () => {
  rows(rows().map((row) => ({ id: row.id, label: `${row.id}-v2` })));
});
document.getElementById('rotate')!.addEventListener('click', () => {
  rows([pickRow('C'), pickRow('P'), pickRow('A'), pickRow('B')]);
});
document.getElementById('reverse')!.addEventListener('click', () => {
  rows([...rows()].reverse());
});
document.getElementById('insert')!.addEventListener('click', () => {
  rows([
    { id: 'X', label: 'X' },
    pickRow('B'),
    pickRow('C'),
    pickRow('A'),
    { id: 'Y', label: 'Y' },
  ]);
});
document.getElementById('unmount')!.addEventListener('click', () => {
  handle.unmount();
});
