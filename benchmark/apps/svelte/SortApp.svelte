<script lang="ts">
import { buildSortData, type Item, sortItems, type SortMode } from '../list-data.ts';

let data: Item[] = $state.raw([]);
let sortMode: SortMode = $state('none');

const sorted = $derived(sortItems(data, sortMode));

function populate(n: number = 1000) {
  data = buildSortData(n);
  sortMode = 'none';
}
function sortIdAsc() {
  sortMode = 'id-asc';
}
function sortIdDesc() {
  sortMode = 'id-desc';
}
function sortLabelAsc() {
  sortMode = 'label-asc';
}
</script>

<div id="main">
  <div class="container">
    <div class="jumbotron">
      <div class="row">
        <div class="col-md-6"><h1>Svelte (Sort)</h1></div>
        <div class="col-md-6">
          <div class="row">
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="populate"
                onclick={() => populate()}
              >
                Populate 1k
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="sort-id"
                onclick={sortIdAsc}
              >
                Sort by ID ↑
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="sort-id-desc"
                onclick={sortIdDesc}
              >
                Sort by ID ↓
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="sort-label"
                onclick={sortLabelAsc}
              >
                Sort by Label ↑
              </button>
            </div>
            <button
              type="button"
              id="populate-100"
              style="display:none"
              onclick={() => populate(100)}
            >
              Populate 100
            </button>
            <button
              type="button"
              id="populate-10k"
              style="display:none"
              onclick={() => populate(10000)}
            >
              Populate 10000
            </button>
          </div>
        </div>
      </div>
    </div>
    <table class="table table-hover table-striped test-data">
      <tbody id="tbody">
        {#each sorted as item (item.id)}
          <tr>
            <td class="col-md-1">{item.id}</td>
            <td class="col-md-4"><span class="lbl">{item.label}</span></td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</div>
