// Sort benchmark — Purity idiomatic version.
// Uses: state, compute, each, html, mount. Zero vanilla JS for UI wiring.

import { compute, each, mount, state } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

import { buildSortData, type Item, sortItems, type SortMode } from '../list-data.ts';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const data = state<Item[]>([]);
const sortMode = state<SortMode>('none');

// ---------------------------------------------------------------------------
// Computed
// ---------------------------------------------------------------------------

const sorted = compute(() => sortItems(data(), sortMode()));

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function populate(count: number) {
  data(buildSortData(count));
  sortMode('none');
}

// ---------------------------------------------------------------------------
// Button bar component
// ---------------------------------------------------------------------------

function hBtn(id: string, label: string, handler: () => void) {
  return html`<button type="button" id="${id}" style="display:none" @click=${handler}>
    ${label}
  </button>`;
}

function ButtonBar() {
  return html`
    <div class="jumbotron">
      <div class="row">
        <div class="col-md-6"><h1>Purity (Sort)</h1></div>
        <div class="col-md-6">
          <div class="row">
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="populate"
                @click=${() => populate(1000)}
              >
                Populate 1k
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="sort-id"
                @click=${() => sortMode('id-asc')}
              >
                Sort by ID &#x2191;
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="sort-id-desc"
                @click=${() => sortMode('id-desc')}
              >
                Sort by ID &#x2193;
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="sort-label"
                @click=${() => sortMode('label-asc')}
              >
                Sort by Label &#x2191;
              </button>
            </div>
            ${hBtn('populate-100', 'Populate 100', () => populate(100))}
            ${hBtn('populate-10k', 'Populate 10k', () => populate(10000))}
          </div>
        </div>
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Row rendering
// ---------------------------------------------------------------------------

const tbody = document.getElementById('tbody')!;

const fragment = each(
  () => sorted(),
  (item: () => Item) => {
    const r = item();
    return html`
      <tr>
        <td class="col-md-1">${String(r.id)}</td>
        <td class="col-md-4"><span class="lbl">${r.label}</span></td>
      </tr>
    ` as unknown as HTMLTableRowElement;
  },
  (item: Item) => item.id,
);
tbody.appendChild(fragment);

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

mount(ButtonBar, document.getElementById('app')!);
