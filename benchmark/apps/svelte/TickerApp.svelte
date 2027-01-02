<script lang="ts">
import { makeStocks, runUpdates, type Stock, updateStocks } from '../ticker-data.ts';

let stocks: Stock[] = $state.raw(makeStocks());
let rafId = 0;
let frames = 0;
let frameText: string = $state('Updates: 0');

function tick() {
  stocks = updateStocks(stocks, frames++);
  frameText = `Frames: ${frames}`;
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
  stocks = next;
}

function resetTicker() {
  stop();
  frames = 0;
  publish(makeStocks());
  frameText = 'Updates: 0';
}

function runBatch(total: number) {
  stop();
  frames = 0;
  runUpdates(total, publish);
  frameText = `Updates: ${total}`;
}

</script>

<div id="main">
  <div class="container">
    <div class="jumbotron">
      <div class="row">
        <div class="col-md-6"><h1>Svelte (Ticker)</h1></div>
        <div class="col-md-6">
          <div class="row">
            <div class="col-sm-6 smallpad">
              <button type="button" class="btn btn-primary btn-block" id="start" onclick={start}>
                Start Ticker
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button type="button" class="btn btn-primary btn-block" id="stop" onclick={stop}>
                Stop Ticker
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="run-500"
                onclick={() => runBatch(500)}
              >
                Run 500 Updates
              </button>
            </div>
            <button type="button" id="run-10" style="display:none" onclick={() => runBatch(10)}>
              Run 10
            </button>
            <button type="button" id="run-100" style="display:none" onclick={() => runBatch(100)}>
              Run 100
            </button>
            <button type="button" id="reset-ticker" style="display:none" onclick={resetTicker}>
              Reset Ticker
            </button>
            <button type="button" id="run-1000" style="display:none" onclick={() => runBatch(1000)}>
              Run 1000
            </button>
            <button
              type="button"
              id="run-10000"
              style="display:none"
              onclick={() => runBatch(10000)}
            >
              Run 10000
            </button>
          </div>
        </div>
      </div>
    </div>
    <div id="frame-count">{frameText}</div>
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
        {#each stocks as stock (stock.id)}
          <tr class={stock.change >= 0 ? 'positive' : 'negative'}>
            <td>{stock.symbol}</td>
            <td>{stock.price.toFixed(2)}</td>
            <td>{stock.change.toFixed(2)}%</td>
            <td>{stock.volume}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</div>
