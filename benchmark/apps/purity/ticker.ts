// Stock ticker benchmark — Purity idiomatic version.
// Uses: state, each, html, mount. Zero vanilla JS for UI wiring.

import { each, mount, state } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

import { makeStocks, runUpdates, type Stock, updateStocks } from '../ticker-data.ts';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const stocks = state<Stock[]>(makeStocks());
const frameMsg = state('Updates: 0');

let rafId = 0;
let frames = 0;

// ---------------------------------------------------------------------------
// Ticker loop
// ---------------------------------------------------------------------------

function tick() {
  stocks(updateStocks(stocks(), frames++));
  frameMsg(`Frames: ${frames}`);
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
  stocks(makeStocks());
  frameMsg('Updates: 0');
}

function runBatch(total: number) {
  stopTicker();
  frames = 0;
  runUpdates(total, stocks);
  frameMsg(`Updates: ${total}`);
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
        <div class="col-md-6"><h1>Purity (Ticker)</h1></div>
        <div class="col-md-6">
          <div class="row">
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="start"
                @click=${startTicker}
              >
                Start Ticker
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="stop"
                @click=${stopTicker}
              >
                Stop Ticker
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button type="button" class="btn btn-primary btn-block" id="run-500" @click=${() => runBatch(500)}>
                Run 500 Updates
              </button>
            </div>
            ${hBtn('run-10', 'Run 10', () => runBatch(10))}
            ${hBtn('run-100', 'Run 100', () => runBatch(100))}
            ${hBtn('reset-ticker', 'Reset Ticker', resetTicker)}
            ${hBtn('run-1000', 'Run 1000', () => runBatch(1000))}
            ${hBtn('run-10000', 'Run 10000', () => runBatch(10000))}
          </div>
        </div>
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Frame counter display
// ---------------------------------------------------------------------------

function FrameCount() {
  return html`<div id="frame-count">${() => frameMsg()}</div>`;
}

// ---------------------------------------------------------------------------
// Row rendering
// ---------------------------------------------------------------------------

const tbody = document.getElementById('tbody')!;

const fragment = each(
  () => stocks(),
  (stock: () => Stock) =>
    html`
      <tr class=${() => (stock().change >= 0 ? 'positive' : 'negative')}>
        <td>${() => stock().symbol}</td>
        <td>${() => stock().price.toFixed(2)}</td>
        <td>${() => `${stock().change.toFixed(2)}%`}</td>
        <td>${() => String(stock().volume)}</td>
      </tr>
    ` as unknown as HTMLTableRowElement,
  (stock: Stock) => stock.id,
);
tbody.appendChild(fragment);

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

mount(ButtonBar, document.getElementById('app')!);
mount(FrameCount, document.getElementById('frame-count-container')!);
