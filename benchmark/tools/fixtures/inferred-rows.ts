import { each, mount } from '@purityjs/core';
import { html } from '@purityjs/core/jit';
import { compute, state } from '@purityjs/signals';

// The generated records and their keys are immutable, but CSS can still
// change the height of an individual mounted row.
function inferredRows(root: HTMLElement) {
  const rows = Object.freeze(Array.from({ length: 10_000 }, (_, id) => Object.freeze({ id })));
  const filter = state(0);
  const matches = compute(() => {
    const first = filter();
    return first ? Object.freeze(rows.filter((row) => row.id >= first)) : rows;
  });
  const app = mount(
    () =>
      html`<div data-purity-window style="height:320px;overflow:auto">${each(
        matches,
        (item) =>
          html`<div style="height:32px" data-row=${() => String(item().id)}>Row ${() => String(item().id)}</div>`,
        (row) => row.id,
      )}</div>`,
    root,
  );
  return { filter, unmount: app.unmount };
}

declare global {
  interface Window {
    inferredRows: typeof inferredRows;
    windowKeys: number;
  }
}

window.inferredRows = inferredRows;
