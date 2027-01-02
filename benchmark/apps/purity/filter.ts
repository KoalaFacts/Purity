// Filter benchmark — Purity idiomatic version.
// Uses: state, compute, each, html, mount. Zero vanilla JS for UI wiring.

import { compute, each, mount, state } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

import { buildFilterData, type FilterItem, filterItems } from '../list-data.ts';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const data = state<FilterItem[]>([]);
const query = state('');

// ---------------------------------------------------------------------------
// Computed
// ---------------------------------------------------------------------------

const filtered = compute(() => filterItems(data(), query()));

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function populate(count: number) {
  data(buildFilterData(count));
}

function clearSearch() {
  query('');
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
        <div class="col-md-6"><h1>Purity (Filter)</h1></div>
        <div class="col-md-6">
          <div class="row">
            <div class="col-sm-6 smallpad">
              <input
                type="text"
                id="search"
                placeholder="Search..."
                class="form-control"
                ::value=${query}
              />
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="populate"
                @click=${() => populate(10000)}
              >
                Populate 10k
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="clear-search"
                @click=${clearSearch}
              >
                Clear Search
              </button>
            </div>
            ${hBtn('clear-data', 'Clear Data', () => {
              data([]);
              query('');
            })}
            ${hBtn('populate-10', 'Populate 10', () => populate(10))}
            ${hBtn('populate-100', 'Populate 100', () => populate(100))}
            ${hBtn('populate-1k', 'Populate 1k', () => populate(1000))}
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
  () => filtered(),
  (item: () => FilterItem) => {
    const r = item();
    return html`
      <tr>
        <td class="col-md-1">${String(r.id)}</td>
        <td class="col-md-4"><span class="lbl">${r.label}</span></td>
      </tr>
    ` as unknown as HTMLTableRowElement;
  },
  (item: FilterItem) => item.id,
);
tbody.appendChild(fragment);

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

mount(ButtonBar, document.getElementById('app')!);
