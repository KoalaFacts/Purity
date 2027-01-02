<script setup lang="ts">
import { ref, shallowRef } from 'vue';

import { makeStocks, runUpdates, type Stock, updateStocks } from '../ticker-data.ts';

const stocks = shallowRef<Stock[]>(makeStocks());
const frameCount = ref('Updates: 0');
let rafId = 0;
let frames = 0;

function tick() {
  stocks.value = updateStocks(stocks.value, frames++);
  frameCount.value = `Frames: ${frames}`;
  rafId = requestAnimationFrame(tick);
}

function start() {
  if (rafId) return;
  rafId = requestAnimationFrame(tick);
}

function stop() {
  cancelAnimationFrame(rafId);
  rafId = 0;
}

function publish(next: Stock[]) {
  stocks.value = next;
}

function resetTicker() {
  stop();
  frames = 0;
  publish(makeStocks());
  frameCount.value = 'Updates: 0';
}

function runBatch(total: number) {
  stop();
  frames = 0;
  runUpdates(total, publish);
  frameCount.value = `Updates: ${total}`;
}

</script>

<template>
  <div id="main">
    <div class="container">
      <div class="jumbotron">
        <div class="row">
          <div class="col-md-6"><h1>Vue (Ticker)</h1></div>
          <div class="col-md-6">
            <div class="row">
              <div class="col-sm-6 smallpad">
                <button type="button" class="btn btn-primary btn-block" id="start" @click="start()">
                  Start Ticker
                </button>
              </div>
              <div class="col-sm-6 smallpad">
                <button type="button" class="btn btn-primary btn-block" id="stop" @click="stop()">
                  Stop Ticker
                </button>
              </div>
              <div class="col-sm-6 smallpad">
                <button
                  type="button"
                  class="btn btn-primary btn-block"
                  id="run-500"
                  @click="runBatch(500)"
                >
                  Run 500 Updates
                </button>
              </div>
              <button type="button" id="reset-ticker" style="display: none" @click="resetTicker()">
                Reset Ticker
              </button>
              <button
                v-for="count in [10, 100, 1000, 10000]"
                :key="count"
                type="button"
                :id="`run-${count}`"
                style="display: none"
                @click="runBatch(count)"
              >
                Run {{ count }}
              </button>
            </div>
          </div>
        </div>
      </div>
      <div id="frame-count">{{ frameCount }}</div>
      <table class="table table-hover table-striped test-data">
        <thead>
          <tr>
            <th>Symbol</th>
            <th>Price</th>
            <th>Change</th>
            <th>Volume</th>
          </tr>
        </thead>
        <tbody id="tbody">
          <tr
            v-for="stock in stocks"
            :key="stock.id"
            :class="stock.change >= 0 ? 'positive' : 'negative'"
          >
            <td>{{ stock.symbol }}</td>
            <td>{{ stock.price.toFixed(2) }}</td>
            <td>{{ stock.change.toFixed(2) }}%</td>
            <td>{{ stock.volume }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
