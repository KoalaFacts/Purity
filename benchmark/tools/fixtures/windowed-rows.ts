import { each, mount, state } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

// The benchmark varies the plugin option and the static row-height hint.
function windowedRows(root: HTMLElement, size: number) {
  const selected = state(0);
  let reads = 0;
  let labels = 0;
  const data = Array.from({ length: size }, (_, id) => ({
    get id() {
      reads++;
      return id;
    },
    text: state(`Row ${id}`),
    label() {
      labels++;
      return this.text();
    },
  }));
  const rows = state(data);
  return {
    mount: () =>
      mount(
        () =>
          html`<div data-purity-window data-purity-row-height="32" style="height:320px;overflow:auto">${each(
            rows,
            (item) =>
              html`<div style="height:32px" data-row=${() => String(item().id)} class=${() => (selected() === item().id ? 'active' : '')}>${() => item().label()}</div>`,
            (row) => row.id,
          )}</div>`,
        root,
      ),
    select(id: number) {
      reads = 0;
      selected(id);
    },
    reads: () => reads,
    labels: () => labels,
    rename: (id: number, value: string) => data[id].text(value),
    clear: () => rows([]),
    refill: () => rows(data),
  };
}

declare global {
  interface Window {
    windowedRows: typeof windowedRows;
  }
}

window.windowedRows = windowedRows;
