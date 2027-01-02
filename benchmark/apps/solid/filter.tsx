// Filter benchmark — idiomatic Solid version.
// Uses: createSignal, createMemo, For, JSX onClick/onInput. Zero vanilla JS for UI wiring.

import { createMemo, createSignal, For } from 'solid-js';
import { render } from '@solidjs/web';

import { buildFilterData, type FilterItem, filterItems } from '../list-data.ts';

// ---------------------------------------------------------------------------
// Module-level signals
// ---------------------------------------------------------------------------

const [data, setData] = createSignal<FilterItem[]>([]);
const [query, setQuery] = createSignal('');

const filtered = createMemo(() => filterItems(data(), query()));

// ---------------------------------------------------------------------------
// Hidden benchmark button helper
// ---------------------------------------------------------------------------

function HBtn(props: { id: string; onClick: () => void; children: any }) {
  return (
    <button type="button" id={props.id} style={{ display: 'none' }} onClick={props.onClick}>
      {props.children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// App component
// ---------------------------------------------------------------------------

function App() {
  return (
    <div class="jumbotron">
      <div class="row">
        <div class="col-md-6">
          <h1>Solid (Filter)</h1>
        </div>
        <div class="col-md-6">
          <div class="row">
            <div class="col-sm-6 smallpad">
              <input
                type="text"
                id="search"
                placeholder="Search..."
                class="form-control"
                value={query()}
                onInput={(e) => setQuery(e.currentTarget.value)}
              />
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="populate"
                onClick={() => setData(buildFilterData(10000))}
              >
                Populate 10k
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="clear-search"
                onClick={() => setQuery('')}
              >
                Clear Search
              </button>
            </div>
            <HBtn
              id="clear-data"
              onClick={() => {
                setData([]);
                setQuery('');
              }}
            >
              Clear Data
            </HBtn>
            <HBtn id="populate-10" onClick={() => setData(buildFilterData(10))}>
              Populate 10
            </HBtn>
            <HBtn id="populate-100" onClick={() => setData(buildFilterData(100))}>
              Populate 100
            </HBtn>
            <HBtn id="populate-1k" onClick={() => setData(buildFilterData(1000))}>
              Populate 1k
            </HBtn>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Row rendering — rendered into tbody via separate render call
// ---------------------------------------------------------------------------

render(
  () => (
    <For each={filtered()}>
      {(item: FilterItem) => (
        <tr>
          <td class="col-md-1">{item.id}</td>
          <td class="col-md-4">
            <span class="lbl">{item.label}</span>
          </td>
        </tr>
      )}
    </For>
  ),
  document.getElementById('tbody')!,
);

render(App, document.getElementById('app')!);
