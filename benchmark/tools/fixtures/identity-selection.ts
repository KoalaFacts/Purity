import { each, mount, state } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

// A primitive key has no property getter. The test build counts calls to
// this one accessor after AOT analysis, leaving the table trial untouched.
const identity = state('');
let reads = 0;
function createIdentity(root: HTMLElement, size: number) {
  const strings = state(Array.from({ length: size }, (_, i) => String(i + 1)));
  const app = mount(
    () =>
      each(
        strings,
        (item) =>
          html`<li class=${() => (identity() === item() ? 'active' : '')}>${() => String(item())}</li>`,
      ),
    root,
  );
  return {
    select: (id: number) => identity(String(id)),
    counts() {
      const result = { reads };
      reads = 0;
      return result;
    },
    reorder: () => strings(([first, second]) => [second, first]),
    dispose: () => app.unmount(),
  };
}

declare global {
  interface Window {
    createIdentity: typeof createIdentity;
  }
}

window.createIdentity = createIdentity;
