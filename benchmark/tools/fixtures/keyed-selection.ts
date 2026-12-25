import { batch, each, mount, state } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

const selectedId = state(0);
type Row = { id: number; label: () => string };

function table(data: Row[]) {
  const rows = state(data);
  const element = document.createElement('table');
  const body = element.createTBody();
  document.body.append(element);
  const app = mount(
    () =>
      each(
        rows,
        (item) =>
          html`<tr class=${() => (selectedId() === item().id ? 'danger' : '')}><td>${() => String(item().id)}</td><td>${() => item().label()}</td></tr>`,
        (row) => row.id,
      ),
    body,
  );
  return {
    rows,
    body,
    active: () =>
      Array.from(body.querySelectorAll('tr.danger'), (tr) => tr.firstChild!.textContent),
    dispose() {
      app.unmount();
      element.remove();
    },
  };
}

async function probe(size: number) {
  selectedId(0);
  let ids = 0,
    labels = 0,
    writes = 0;
  function row(id: number, text = 'row') {
    const value = state(text);
    return {
      rename: value,
      get id() {
        ids++;
        return id;
      },
      label() {
        labels++;
        return value();
      },
    };
  }
  const data = Array.from({ length: size }, (_, i) => row(i + 1));
  const { rows, body, active, dispose } = table(data);
  const first = body.rows[0],
    second = body.rows[1];
  const observer = new MutationObserver((records) => {
    writes += records.length;
  });
  observer.observe(body, { subtree: true, attributeFilter: ['class'] });

  async function select(next: number, via?: number) {
    observer.takeRecords();
    ids = labels = writes = 0;
    if (via === undefined) selectedId(next);
    else
      batch(() => {
        selectedId(via);
        selectedId(next);
      });
    await Promise.resolve();
    writes += observer.takeRecords().length;
    return { ids, labels, writes, active: active() };
  }
  const initial = await select(1);
  const change = await select(2);
  const repeat = await select(2);
  const batched = await select(1, 3);
  const labelCell = second.cells[1];
  ids = labels = writes = 0;
  data[1].rename('edited');
  await Promise.resolve();
  const edit = {
    ids,
    labels,
    writes: writes + observer.takeRecords().length,
    active: active(),
    retained: body.rows[1] === second && second.cells[1] === labelCell,
    text: labelCell.textContent,
  };
  observer.disconnect();
  const mounted = body.rows.length;
  rows([data[1], data[0]]);
  await Promise.resolve();
  const reordered =
    body.rows[0] === second && body.rows[1] === first && first.className === 'danger';
  rows([data[1], row(1, 'updated')]);
  await Promise.resolve();
  const replaced =
    body.rows[1] === first &&
    first.cells[1].textContent === 'updated' &&
    first.className === 'danger';
  rows([data[1]]);
  await Promise.resolve();
  const removed = !first.isConnected && !active().length;
  rows([data[1], data[0]]);
  await Promise.resolve();
  const restored = active();

  // Reconciliation can run before or after the selection watcher in one flush.
  batch(() => {
    selectedId(3);
    rows([data[1], data[2]]);
  });
  await Promise.resolve();
  const selectionFirst = active();
  batch(() => {
    rows([data[1], data[0]]);
    selectedId(1);
  });
  await Promise.resolve();
  const listFirst = active();

  // Same source and overlapping keys, different list lifetimes.
  const sibling = table([data[0], data[1]]);
  selectedId(2);
  await Promise.resolve();
  const both = [active(), sibling.active()];
  rows([]);
  await Promise.resolve();
  selectedId(1);
  await Promise.resolve();
  const cleared = [active(), sibling.active()];
  rows([data[1], data[0]]);
  await Promise.resolve();
  const reinserted = active();
  // Retain the detached elements long enough to detect stale direct writes,
  // even when the new selection path never evaluates the old getters.
  for (const tr of body.rows) observer.observe(tr, { attributeFilter: ['class'] });
  dispose();
  observer.takeRecords();
  writes = 0;
  selectedId(2);
  await Promise.resolve();
  const survivor = sibling.active();
  const staleWrites = writes + observer.takeRecords().length;
  for (const tr of sibling.body.rows) observer.observe(tr, { attributeFilter: ['class'] });
  sibling.dispose();
  const released = await select(1);
  observer.disconnect();
  return {
    mounted,
    initial,
    change,
    repeat,
    batched,
    edit,
    reordered,
    replaced,
    removed,
    restored,
    selectionFirst,
    listFirst,
    both,
    cleared,
    reinserted,
    survivor,
    staleWrites,
    released,
  };
}

// The timing and heap probes use ordinary row data without instrumentation.
function trial(size: number) {
  const { rows, body, dispose } = table([]);
  async function fill() {
    selectedId(0);
    const data = Array.from({ length: size }, (_, i) => ({ id: i + 1, label: state('row') }));
    const start = performance.now();
    rows(data);
    await Promise.resolve();
    const mountMs = performance.now() - start;
    if (body.rows.length !== size) throw new Error('Incomplete mount');
    return mountMs;
  }
  async function clear() {
    rows([]);
    await Promise.resolve();
    if (body.rows.length) throw new Error('Rows survived clear');
  }
  async function cycle() {
    const mountMs = await fill();
    selectedId(1);
    await Promise.resolve();
    const start = performance.now();
    const count = 101;
    for (let i = 0; i < count; i++) {
      selectedId(2 - (i % 2));
      await Promise.resolve();
    }
    const switchUs = ((performance.now() - start) * 1000) / count;
    if (body.rows[1].className !== 'danger' || body.querySelectorAll('.danger').length !== 1)
      throw new Error('Incorrect selection');
    await clear();
    return { mountMs, switchUs };
  }
  return { fill, clear, cycle, dispose };
}

declare global {
  interface Window {
    keyedSelection: { probe: typeof probe; trial: typeof trial };
  }
}

window.keyedSelection = { probe, trial };
