// Sort benchmark — idiomatic Solid version.
// Uses: createSignal, createMemo, For, JSX onClick. Zero vanilla JS for UI wiring.

import { createMemo, createSignal, For } from 'solid-js';
import { render } from '@solidjs/web';

import { buildSortData, type Item, sortItems, type SortMode } from '../list-data.ts';

// ---------------------------------------------------------------------------
// Module-level signals
// ---------------------------------------------------------------------------

const [data, setData] = createSignal<Item[]>([]);
const [sortMode, setSortMode] = createSignal<SortMode>('none');

const sorted = createMemo(() => sortItems(data(), sortMode()));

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

function populate(n: number) {
  setData(buildSortData(n));
  setSortMode('none');
}

function App() {
  return (
    <div class="jumbotron">
      <div class="row">
        <div class="col-md-6">
          <h1>Solid (Sort)</h1>
        </div>
        <div class="col-md-6">
          <div class="row">
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="populate"
                onClick={() => populate(1000)}
              >
                Populate 1k
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="sort-id"
                onClick={() => setSortMode('id-asc')}
              >
                Sort by ID ↑
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="sort-id-desc"
                onClick={() => setSortMode('id-desc')}
              >
                Sort by ID ↓
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="sort-label"
                onClick={() => setSortMode('label-asc')}
              >
                Sort by Label ↑
              </button>
            </div>
            <HBtn id="populate-100" onClick={() => populate(100)}>
              Populate 100
            </HBtn>
            <HBtn id="populate-10k" onClick={() => populate(10000)}>
              Populate 10k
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
    <For each={sorted()}>
      {(item: Item) => (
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
