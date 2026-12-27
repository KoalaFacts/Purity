// This entry deliberately exercises a standalone list with no template imports.
import { list, mount, state } from '@purityjs/core';

const selected = state(0);

function createList(root: HTMLElement, size: number) {
  let ids = 0,
    labels = 0;
  const rows = state(
    Array.from({ length: size }, (_, i) => ({
      get id() {
        ids++;
        return i + 1;
      },
      get name() {
        labels++;
        return String(i + 1);
      },
    })),
  );
  const app = mount(
    () =>
      list('li', rows, {
        key: (r) => r.id,
        text: (r) => r.name,
        style: () => 'height: 20px;',
        class: (r) => (selected() === r.id ? 'active' : ''),
      }),
    root,
  );
  return {
    select: (id: number) => selected(id),
    counts() {
      const result = { ids, labels };
      ids = labels = 0;
      return result;
    },
    reorder: () => rows(([first, second, ...rest]) => [second, first, ...rest]),
    dispose: () => app.unmount(),
  };
}

declare global {
  interface Window {
    createList: typeof createList;
  }
}

window.createList = createList;
