// Stock ticker benchmark — idiomatic Solid version.
// Uses: createSignal, For, JSX onClick. Zero vanilla JS for UI wiring.

import { createSignal, For } from 'solid-js';
import { render } from '@solidjs/web';

import { makeStocks, runUpdates, type Stock, updateStocks } from '../ticker-data.ts';

// ---------------------------------------------------------------------------
// Module-level signals and animation state
// ---------------------------------------------------------------------------

const [stocks, setStocks] = createSignal<Stock[]>(makeStocks());
const [frameLabel, setFrameLabel] = createSignal('Updates: 0');
let rafId = 0;
let frames = 0;

function tick() {
  setStocks(updateStocks(stocks(), frames++));
  setFrameLabel(`Frames: ${frames}`);
  rafId = requestAnimationFrame(tick);
}

function startTicker() {
  if (rafId) return;
  rafId = requestAnimationFrame(tick);
}

function stopTicker() {
  cancelAnimationFrame(rafId);
  rafId = 0;
}

function resetTicker() {
  stopTicker();
  frames = 0;
  setStocks(makeStocks());
  setFrameLabel('Updates: 0');
}

function runBatch(total: number) {
  stopTicker();
  frames = 0;
  runUpdates(total, setStocks);
  setFrameLabel(`Updates: ${total}`);
}

// ---------------------------------------------------------------------------
// App component
// ---------------------------------------------------------------------------

function App() {
  return (
    <>
      <div class="jumbotron">
        <div class="row">
          <div class="col-md-6">
            <h1>Solid (Ticker)</h1>
          </div>
          <div class="col-md-6">
            <div class="row">
              <div class="col-sm-6 smallpad">
                <button
                  type="button"
                  class="btn btn-primary btn-block"
                  id="start"
                  onClick={startTicker}
                >
                  Start Ticker
                </button>
              </div>
              <div class="col-sm-6 smallpad">
                <button
                  type="button"
                  class="btn btn-primary btn-block"
                  id="stop"
                  onClick={stopTicker}
                >
                  Stop Ticker
                </button>
              </div>
              <div class="col-sm-6 smallpad">
                <button
                  type="button"
                  class="btn btn-primary btn-block"
                  id="run-500"
                  onClick={() => runBatch(500)}
                >
                  Run 500 Updates
                </button>
              </div>
              <button
                type="button"
                id="run-10"
                style={{ display: 'none' }}
                onClick={() => runBatch(10)}
              >
                Run 10
              </button>
              <button
                type="button"
                id="run-100"
                style={{ display: 'none' }}
                onClick={() => runBatch(100)}
              >
                Run 100
              </button>
              <button
                type="button"
                id="reset-ticker"
                style={{ display: 'none' }}
                onClick={resetTicker}
              >
                Reset Ticker
              </button>
              <button
                type="button"
                id="run-1000"
                style={{ display: 'none' }}
                onClick={() => runBatch(1000)}
              >
                Run 1000
              </button>
              <button
                type="button"
                id="run-10000"
                style={{ display: 'none' }}
                onClick={() => runBatch(10000)}
              >
                Run 10000
              </button>
            </div>
          </div>
        </div>
      </div>
      <div id="frame-count">{frameLabel()}</div>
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
          <For each={stocks()} keyed={(stock) => stock.id}>
            {(stock) => (
              <tr class={stock().change >= 0 ? 'positive' : 'negative'}>
                <td>{stock().symbol}</td>
                <td>{stock().price.toFixed(2)}</td>
                <td>{stock().change.toFixed(2)}%</td>
                <td>{stock().volume}</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </>
  );
}

render(App, document.getElementById('app')!);
