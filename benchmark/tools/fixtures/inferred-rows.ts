import { each, mount } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

// The generated records and their keys are immutable, but CSS can still
// change the height of an individual mounted row.
function inferredRows(root: HTMLElement) {
  const rows = Object.freeze(Array.from({ length: 10_000 }, (_, id) => Object.freeze({ id })));
  return mount(
    () =>
      html`<div data-purity-window style="height:320px;overflow:auto">${each(
        rows,
        (item) =>
          html`<div style="height:32px" data-row=${() => String(item().id)}>Row ${() => String(item().id)}</div>`,
        (row) => row.id,
      )}</div>`,
    root,
  );
}

declare global {
  interface Window {
    inferredRows: typeof inferredRows;
  }
}

window.inferredRows = inferredRows;
