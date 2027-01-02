<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';

import { buildSortData, type Item, sortItems, type SortMode } from '../list-data.ts';

const data = shallowRef<Item[]>([]);
const sortMode = ref<SortMode>('none');

const sorted = computed(() => sortItems(data.value, sortMode.value));

function populate(n = 1000) {
  data.value = buildSortData(n);
  sortMode.value = 'none';
}
function sortIdAsc() {
  sortMode.value = 'id-asc';
}
function sortIdDesc() {
  sortMode.value = 'id-desc';
}
function sortLabelAsc() {
  sortMode.value = 'label-asc';
}
</script>

<template>
  <div id="main">
    <div class="container">
      <div class="jumbotron">
        <div class="row">
          <div class="col-md-6"><h1>Vue (Sort)</h1></div>
          <div class="col-md-6">
            <div class="row">
              <div class="col-sm-6 smallpad">
                <button
                  type="button"
                  class="btn btn-primary btn-block"
                  id="populate"
                  @click="populate()"
                >
                  Populate 1k
                </button>
              </div>
              <div class="col-sm-6 smallpad">
                <button
                  type="button"
                  class="btn btn-primary btn-block"
                  id="sort-id"
                  @click="sortIdAsc()"
                >
                  Sort by ID ↑
                </button>
              </div>
              <div class="col-sm-6 smallpad">
                <button
                  type="button"
                  class="btn btn-primary btn-block"
                  id="sort-id-desc"
                  @click="sortIdDesc()"
                >
                  Sort by ID ↓
                </button>
              </div>
              <div class="col-sm-6 smallpad">
                <button
                  type="button"
                  class="btn btn-primary btn-block"
                  id="sort-label"
                  @click="sortLabelAsc()"
                >
                  Sort by Label ↑
                </button>
              </div>
              <button
                type="button"
                id="populate-10k"
                style="display: none"
                @click="populate(10000)"
              >
                Populate 10000
              </button>
              <button type="button" id="populate-100" style="display: none" @click="populate(100)">
                Populate 100
              </button>
            </div>
          </div>
        </div>
      </div>
      <table class="table table-hover table-striped test-data">
        <tbody id="tbody">
          <tr v-for="item in sorted" :key="item.id">
            <td class="col-md-1">{{ item.id }}</td>
            <td class="col-md-4">
              <span class="lbl">{{ item.label }}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
