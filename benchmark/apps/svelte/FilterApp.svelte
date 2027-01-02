<script lang="ts">
import { buildFilterData, type FilterItem, filterItems } from '../list-data.ts';

let data: FilterItem[] = $state.raw([]);
let query: string = $state('');

const filtered = $derived(filterItems(data, query));

function populate(n: number = 10000) {
  data = buildFilterData(n);
}
function clearData() {
  data = [];
  query = '';
}
function clearSearch() {
  query = '';
}

function onInput(e: Event) {
  query = (e.target as HTMLInputElement).value;
}
</script>

<div id="main">
  <div class="container">
    <div class="jumbotron">
      <div class="row">
        <div class="col-md-6"><h1>Svelte (Filter)</h1></div>
        <div class="col-md-6">
          <div class="row">
            <div class="col-sm-6 smallpad">
              <input
                type="text"
                id="search"
                placeholder="Search..."
                class="form-control"
                value={query}
                oninput={onInput}
              />
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="populate"
                onclick={() => populate()}
              >
                Populate 10k
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="clear-search"
                onclick={clearSearch}
              >
                Clear Search
              </button>
            </div>
            <button type="button" id="clear-data" style="display: none" onclick={clearData}>
              Clear Data
            </button>
            <button
              type="button"
              id="populate-1k"
              style="display:none"
              onclick={() => populate(1000)}
            >
              Populate 1000
            </button>
            <button
              type="button"
              id="populate-10"
              style="display:none"
              onclick={() => populate(10)}
            >
              Populate 10
            </button>
            <button
              type="button"
              id="populate-100"
              style="display:none"
              onclick={() => populate(100)}
            >
              Populate 100
            </button>
          </div>
        </div>
      </div>
    </div>
    <table class="table table-hover table-striped test-data">
      <tbody id="tbody">
        {#each filtered as item (item.id)}
          <tr>
            <td class="col-md-1">{item.id}</td>
            <td class="col-md-4"><span class="lbl">{item.label}</span></td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</div>
