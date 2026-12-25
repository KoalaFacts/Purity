import { each, mount, state, type StateAccessor } from '@purityjs/core';
import { html } from '@purityjs/core/jit';
import { createRowSelection } from './row-selection.ts';

export async function selectionLifecycle() {
  const ids = state([1, 2]);
  const index = createRowSelection();
  function view(selection: ReturnType<typeof createRowSelection>) {
    const host = document.createElement('div');
    document.body.append(host);
    const app = mount(
      () =>
        each(
          ids,
          (item) => {
            const selected = selection.subscribe(item());
            return html`<label class=${() => (selected() ? 'active' : '')}>${() => String(item())}<input /></label>`;
          },
          (id) => id,
        ),
      host,
    );
    return {
      input: host.querySelector('input')!,
      active: () => Array.from(host.querySelectorAll('.active'), (row) => row.textContent),
      dispose() {
        app.unmount();
        host.remove();
      },
    };
  }
  const first = view(index);
  const second = view(index);
  const independent = view(createRowSelection());
  index.select(1);
  await Promise.resolve();
  const readers = [first.active(), second.active(), independent.active()];
  first.dispose();
  independent.dispose();
  const input = second.input;
  input.focus();
  input.value = 'draft';
  input.setSelectionRange(1, 4);
  index.select(2);
  await Promise.resolve();
  const remaining = second.active();
  const hasFocus = () =>
    document.activeElement === input &&
    input.value === 'draft' &&
    input.selectionStart === 1 &&
    input.selectionEnd === 4;
  const focused = hasFocus();
  ids([2, 1]);
  await Promise.resolve();
  const focusedAfterSwap = hasFocus();
  const sizes = [];
  for (let page = 1; page <= 20; page++) {
    ids(Array.from({ length: 100 }, (_, i) => page * 100 + i));
    await Promise.resolve();
    sizes.push(index.size);
    if (second.active().length) throw new Error('Selection carried over to unrelated IDs');
  }
  ids([2]);
  await Promise.resolve();
  const reused = second.active();
  index.select(undefined);
  await Promise.resolve();
  const deselected = second.active();
  second.dispose();
  return {
    readers,
    remaining,
    focused,
    focusedAfterSwap,
    sizes,
    reused,
    deselected,
    released: index.size,
  };
}

// Identical production bindings, no counters or observers. Timed mounts exclude
// data creation and paint. The heap sample includes data creation.
export function selectionCost(size: number, mode: 'shared' | 'owned') {
  const rows = state<{ id: number; label: StateAccessor<string> }[]>([]);
  const index = mode === 'owned' ? createRowSelection() : undefined;
  const current = state(0);
  const select = index ? index.select : current;
  const table = document.createElement('table');
  const body = table.createTBody();
  document.body.append(table);
  const app = mount(
    () =>
      each(
        rows,
        (item) => {
          const flag = index?.subscribe(item().id);
          return html`<tr class=${() => ((flag ? flag() : current() === item().id) ? 'danger' : '')}><td>${() => String(item().id)}</td><td>${() => item().label()}</td></tr>`;
        },
        (row) => row.id,
      ),
    body,
  );
  let offset = 0;
  async function fill() {
    const data = Array.from({ length: size }, (_, i) => ({
      id: offset + i + 1,
      label: state('row'),
    }));
    const start = performance.now();
    rows(data);
    await Promise.resolve();
    const elapsed = performance.now() - start;
    if (body.rows.length !== size) throw new Error('Row mount failed');
    return elapsed;
  }
  async function clear() {
    const start = performance.now();
    rows([]);
    await Promise.resolve();
    const elapsed = performance.now() - start;
    if (body.rows.length || index?.size) throw new Error('Rows retained after clear');
    offset += size;
    return elapsed;
  }
  async function cycle() {
    const mountMs = await fill();
    select(offset + 1);
    await Promise.resolve();
    const start = performance.now();
    const switches = 101;
    for (let i = 0; i < switches; i++) {
      select(offset + 2 - (i % 2));
      await Promise.resolve();
    }
    const switchUs = ((performance.now() - start) * 1000) / switches;
    const second = body.rows[1];
    if (body.querySelectorAll('.danger').length !== 1 || !second.classList.contains('danger'))
      throw new Error('Incorrect final selection');
    const swap = performance.now();
    const copy = rows.peek().slice();
    [copy[1], copy[998]] = [copy[998], copy[1]];
    rows(copy);
    await Promise.resolve();
    const swapMs = performance.now() - swap;
    if (body.rows[998] !== second) throw new Error('Swap replaced row');
    return { mountMs, switchUs, swapMs, clearMs: await clear() };
  }
  return {
    cycle,
    fill,
    clear,
    dispose() {
      app.unmount();
      table.remove();
    },
  };
}
