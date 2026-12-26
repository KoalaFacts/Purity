import { each, mount, onDispose, state } from '@purityjs/core';
import { virtualEach } from '@purityjs/core/virtual';
import { html } from '@purityjs/core/jit';

// Use the same table, data, bindings and viewport for both renderers.
// The ordinary table still has to expose every row to the DOM.
export async function clearRows(windowed: boolean) {
  const viewport = document.createElement('div');
  viewport.style.cssText = 'height:320px;overflow:auto';
  const table = document.createElement('table');
  table.style.cssText = 'width:100%;white-space:nowrap;border-spacing:0';
  const body = table.createTBody();
  viewport.append(table);
  document.body.append(viewport);
  const data = Array.from({ length: 10_000 }, (_, id) => ({ id, label: `Row ${id}` }));
  const rows = state<typeof data>([]);
  let created = 0;
  let released = 0;
  const render = windowed ? virtualEach : each;
  const app = mount(
    () =>
      render(
        rows,
        (item) => {
          created++;
          onDispose(() => released++);
          return html`<tr style="height:32px" data-row=${() => String(item().id)}>
            <td>${() => String(item().id)}</td>
            <td><a href="#">${() => item().label}</a></td>
            <td><button type="button">Remove</button></td>
            <td></td>
          </tr>`;
        },
        (row) => row.id,
      ),
    body,
  );
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const count = () => body.querySelectorAll('[data-row]').length;
  const check = (id: number) => {
    const row = body.querySelector(`[data-row="${id}"]`);
    if (row?.querySelector('a')?.textContent !== data[id].label) throw Error(`Missing row ${id}`);
    const bounds = row.getBoundingClientRect();
    const port = viewport.getBoundingClientRect();
    if (bounds.bottom <= port.top || bounds.top >= port.bottom)
      throw Error(`Row ${id} outside viewport at ${viewport.scrollTop}/${viewport.scrollHeight}`);
    if (bounds.height !== 32) throw Error(`Unexpected row height ${bounds.height}`);
  };
  // Time through the microtask and synchronous layout, excluding paint.
  const change = async (items: typeof data) => {
    void viewport.scrollHeight;
    const start = performance.now();
    rows(items);
    await Promise.resolve();
    void viewport.scrollHeight;
    return performance.now() - start;
  };
  await frame();
  const createMs = await change(data);
  check(0);
  await frame();
  await frame();
  viewport.scrollTop = viewport.scrollHeight;
  viewport.dispatchEvent(new Event('scroll'));
  await frame();
  await frame();
  check(9999);
  const mounted = count();
  if (windowed ? mounted >= 100 : mounted !== data.length)
    throw Error(`Unexpected count ${mounted}`);
  const clearMs = await change([]);
  if (count() || created !== released || viewport.scrollHeight !== viewport.clientHeight)
    throw Error('Clear left rows, space or active scopes');
  const refillMs = await change(data);
  check(0);
  const start = performance.now();
  app.unmount();
  void viewport.scrollHeight;
  const unmountMs = performance.now() - start;
  if (body.firstChild || created !== released) throw Error('Incomplete teardown');
  viewport.remove();
  return { mounted, createMs, clearMs, refillMs, unmountMs };
}

Object.assign(window, { clearRows });
