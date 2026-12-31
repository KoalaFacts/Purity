import { compute, each, mount, onDispose, state, watch } from '@purityjs/core';
import { html } from '@purityjs/core/jit';
import { cities, firstNames, lastNames, OrderDetails, services, stages } from './orders.ts';

function Desk() {
  // Searchable fields are fixed. Only shipment progress and notes change.
  const orders = Object.freeze(
    Array.from({ length: 10_000 }, (_, i) => {
      const id = 50000 - i;
      const given = firstNames[i % firstNames.length];
      const family = lastNames[(i * 5) % lastNames.length];
      const name = given + ' ' + family;
      const city = cities[(i * 7) % cities.length];
      return Object.freeze({
        id,
        name,
        city,
        initials: given[0] + family[0],
        tone: String(i % 3),
        service: services[i % services.length],
        search: `#${id} ${name} ${city}`.toLowerCase(),
        details: new OrderDetails(i),
      });
    }),
  );
  const search = state('');
  const service = state('');
  const matches = compute(() => {
    const query = search().trim().toLowerCase();
    const tier = service();
    return query || tier
      ? orders.filter((row) => (!tier || row.service === tier) && row.search.includes(query))
      : orders;
  });

  const viewport = () => document.querySelector<HTMLElement>('.viewport')!;
  watch(matches, () => {
    viewport().scrollTop = 0;
  });
  const current = state(orders[0]);

  // Drafts live on the original order, even when its row leaves the window.
  const note = state('');
  const saved = state('');
  const dirty = () => note() !== saved();
  const message = state('');
  function select(order: (typeof orders)[number]) {
    if (current() !== order) {
      current().details.draft = dirty() ? note() : undefined;
      current(order);
      saved(order.details.note);
      note(order.details.draft ?? order.details.note);
      message('');
    }
    document
      .getElementById('details')!
      .focus({ preventScroll: !matchMedia('(max-width: 840px)').matches });
  }

  function save() {
    const details = current().details;
    details.note = note();
    saved(note());
    details.draft = undefined;
    message('Saved in this tab');
  }

  // A scan changes one row, never the filtered array or the editor.
  const live = state(true);
  const updates = state(0);
  const scan = state('Waiting for a scan');
  let cursor = 0;
  const timer = setInterval(() => {
    if (!live() || document.hidden) return;
    const rows = matches();
    if (!rows.length) return;
    const order = rows[cursor++ % rows.length];
    const stage = order.details.stage;
    const next = Math.min(stages.length - 1, stage() + 1);
    stage(next);
    scan(`#${order.id} · ${stages[next]}`);
    updates((n) => n + 1);
  }, 2500);
  onDispose(() => clearInterval(timer));

  return html`
    <div class="heading">
      <div><h1>Orders</h1><p>10,000 sample orders from Sydney · Changes reset on reload</p></div>
      <div class="stream">
        <span class="latest">${scan}</span>
        <button id="feed" aria-pressed=${() => String(live())} @click=${() => live((v) => !v)}>
          <i></i> ${() => (live() ? 'Pause simulation' : 'Resume simulation')}
        </button>
      </div>
    </div>
    <div class="workspace">
      <section class="ledger" aria-label="Order list">
        <div class="filters">
          <label class="search">
            <svg width="18" height="18" viewBox="0 0 20 20" stroke="currentColor" stroke-width="1.8" fill="none" aria-hidden="true"><circle cx="8.5" cy="8.5" r="6"/><path d="m13 13 5 5"/></svg>
            <input id="search" type="search" aria-label="Find an order, customer or city" placeholder="Search orders" ::value=${search} />
          </label>
          <select id="service" aria-label="Delivery service" ::value=${service}>
            <option value="">All services</option>
            <option>Express</option><option>Standard</option><option>Priority</option>
          </select>
        </div>
        <div class="viewport" tabindex="0" role="region" aria-label="Scrollable orders">
          <table aria-label="Orders" aria-rowcount=${() => String(matches().length + 1)}>
            <thead><tr><th>Order</th><th>Customer</th><th>Destination</th><th>Service</th><th>Status</th></tr></thead>
            <tbody data-purity-window data-purity-row-height="60" data-purity-window-height="--orders-body">
              ${each(
                matches,
                (row, _, position) => {
                  const isSelected = () => current() === row();
                  return html`<tr
                data-order=${() => String(row().id)}
                aria-rowindex=${() => String(position() + 2)}
                class=${() => (isSelected() ? 'selected' : '')}
                aria-current=${() => (isSelected() ? 'true' : 'false')}>
                <td><button aria-controls="details"
                  @click=${() => select(row())}>#${() => String(row().id)}</button></td>
                <td><span aria-hidden="true" class="avatar" data-tone=${() => row().tone}>${() => row().initials}</span>${() => row().name}</td>
                <td>${() => row().city}</td><td>${() => row().service}</td>
                <td><span class="status" data-stage=${() => String(row().details.stage())}>${() => stages[row().details.stage()]}</span></td>
              </tr>`;
                },
                (row) => row,
              )}
            </tbody>
          </table>
          <div class="empty" ?hidden=${() => matches().length > 0}>
            <strong>No matching orders</strong>
            <button @click=${() => {
              search('');
              service('');
              document.getElementById('search')!.focus();
            }}>Clear filters</button>
          </div>
        </div>
        <footer>
          <span role="status">${() => (matches().length === 1 ? '1 order' : matches().length.toLocaleString('en-US') + ' orders')}</span>
          <span><span id="updates">${updates}</span> ${() => (updates() === 1 ? 'simulated scan' : 'simulated scans')}</span>
        </footer>
      </section>
      <aside id="details" aria-label="Order details" tabindex="-1">
        <div class="identity">
          <h2>Order #${() => String(current().id)}</h2>
          <span class="status" data-stage=${() => String(current().details.stage())}>${() => stages[current().details.stage()]}</span>
        </div>
        <div class="waybill">
          <div class="route"><span>Sydney</span><b>${() => current().city}</b></div>
          <div class="line"><i></i><i></i></div>
          <div class="shipment">${() => current().service} shipping <span class="barcode" aria-hidden="true"></span></div>
        </div>
        <h3>Recipient</h3>
        <div class="person"><span aria-hidden="true" class="avatar" data-tone=${() => current().tone}>${() => current().initials}</span>${() => current().name}</div>
        <label for="note">Dispatch note</label>
        <textarea id="note" maxlength="240" rows="4" placeholder="Add delivery instructions…" ::value=${note}></textarea>
        <div class="feedback"><span role="status">${() => (dirty() ? 'Unsaved draft' : message())}</span><span>${() => note().length}/240</span></div>
        <div class="actions">
          <button ?disabled=${() => !dirty()} @click=${() => {
            note(saved());
            message('');
          }}>Discard</button>
          <button id="save" ?disabled=${() => !dirty()} @click=${save}>Save note</button>
        </div>
        <button class="back" @click=${() => viewport().focus()}>Back to orders</button>
      </aside>
    </div>
  `;
}

// WebKit can run the entry before the linked stylesheet establishes the
// scrollport. The page load event also covers a failed stylesheet request.
const start = () => mount(Desk, document.querySelector('main')!);
const style = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]');
if (style && !style.sheet && document.readyState !== 'complete')
  window.addEventListener('load', start, { once: true });
else start();
