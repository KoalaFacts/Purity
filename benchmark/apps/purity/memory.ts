import { each, mount, state } from '@purityjs/core';
import { virtualEach } from '@purityjs/core/virtual';
import { html } from '@purityjs/core/jit';

type Scenario = 'keyed' | 'virtual';

interface Row {
  id: number;
  label: string;
}

interface MemoryProbe {
  clearMounted(count: number): Promise<void>;
  refillAndUnmount(): Promise<void>;
  runBatch(scenario: Scenario, cycles: number, retain?: boolean): Promise<void>;
  retained(): { hosts: number; rows: number; states: number };
  reset(): void;
}

declare global {
  interface Window {
    __purityMemoryProbe: MemoryProbe;
  }
}

const hostRefs: WeakRef<Element>[] = [];
const rowRefs: WeakRef<Element>[] = [];
const stateRefs: WeakRef<Function>[] = [];
const positiveControl: { host: Element; row: Element; items: Function }[] = [];

function buildRows(count: number): Row[] {
  const rows = new Array<Row>(count);
  for (let i = 0; i < count; i++) rows[i] = { id: i, label: `Row ${i}` };
  return rows;
}

async function runCycle(scenario: Scenario, retain: boolean): Promise<void> {
  const host = document.createElement('div');
  host.style.cssText = 'height:240px;overflow-y:auto';
  document.body.appendChild(host);

  const items = state(buildRows(scenario === 'virtual' ? 1000 : 100));
  const mounted = mount(() => {
    const renderRows = scenario === 'virtual' ? virtualEach : each;
    const fragment = renderRows(
      () => items(),
      (item) => html`<div class="row">${() => item().label}</div>`,
      (item) => item.id,
    );
    if (!(fragment instanceof DocumentFragment)) throw new Error('Expected a browser list');
    return fragment;
  }, host);
  await Promise.resolve();

  if (scenario === 'virtual') {
    const count = host.querySelectorAll('.row').length;
    if (!count || count >= 100) throw new Error(`Expected a virtual window, got ${count} rows`);
    host.scrollTop = host.scrollHeight;
    host.dispatchEvent(new Event('scroll'));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  } else {
    items([...items()].reverse());
    await Promise.resolve();
  }

  const firstRow = host.querySelector('.row');
  if (!firstRow) throw new Error(`${scenario} did not render a row`);
  hostRefs.push(new WeakRef(host));
  rowRefs.push(new WeakRef(firstRow));
  stateRefs.push(new WeakRef(items));
  mounted.unmount();
  host.remove();
  if (retain) positiveControl.push({ host, row: firstRow, items });
}

// Keep both the mount handle and the data source live across forced GC.
// An unmount-only test cannot see an obsolete initial root snapshot.
let finishClear: (() => Promise<void>) | undefined;
window.__purityMemoryProbe = {
  async clearMounted(count) {
    const host = document.createElement('div');
    document.body.append(host);
    const rows = state(buildRows(count));
    const app = mount(
      () =>
        each(
          rows,
          (item) => html`<div class="row">${() => item().label}</div>`,
          (row) => row.id,
        ),
      host,
    );
    if (host.children.length !== count) throw new Error('Incomplete initial list');
    for (const row of host.children) rowRefs.push(new WeakRef(row));
    rows([]);
    await Promise.resolve();
    if (host.childElementCount) throw new Error('Rows survived clear');
    finishClear = async () => {
      rows(buildRows(2));
      await Promise.resolve();
      if (host.textContent !== 'Row 0Row 1') throw new Error('List did not refill');
      app.unmount();
      if (host.firstChild) throw new Error('List survived unmount');
      host.remove();
    };
  },
  async refillAndUnmount() {
    if (!finishClear) throw new Error('Missing live mount');
    await finishClear();
    finishClear = undefined;
  },
  async runBatch(scenario, cycles, retain = false) {
    for (let i = 0; i < cycles; i++) await runCycle(scenario, retain);
  },
  retained() {
    let hosts = 0;
    let rows = 0;
    let states = 0;
    for (let i = 0; i < hostRefs.length; i++) if (hostRefs[i].deref()) hosts++;
    for (let i = 0; i < rowRefs.length; i++) if (rowRefs[i].deref()) rows++;
    for (let i = 0; i < stateRefs.length; i++) if (stateRefs[i].deref()) states++;
    return { hosts, rows, states };
  },
  reset() {
    hostRefs.length = 0;
    rowRefs.length = 0;
    stateRefs.length = 0;
    positiveControl.length = 0;
  },
};
