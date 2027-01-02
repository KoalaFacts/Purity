// Diamond dependency benchmark — Purity idiomatic version.
// Uses: state, compute, batch, html, mount. Zero vanilla JS for UI wiring.

import { batch, compute, mount, state, watch } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let sources: ReturnType<typeof state<number>>[] = [];
let stopWatching: (() => void) | null = null;

const result = state('—');

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function setup(count = 1000) {
  stopWatching?.();
  sources = [];
  const results: (() => number)[] = [];
  for (let i = 0; i < count; i++) {
    const a = state(i);
    const b = compute(() => a() * 2);
    const c = compute(() => a() * 3);
    const d = compute(() => b() + c());
    sources.push(a);
    results.push(d);
  }
  const total = compute(() => {
    let s = 0;
    for (let i = 0; i < results.length; i++) s += results[i]();
    return s;
  });
  stopWatching = watch(() => {
    result(String(total()));
  });
}

function updateAll() {
  batch(() => {
    for (let i = 0; i < sources.length; i++) {
      sources[i](i + ((i * 17 + 23) % 100));
    }
  });
}

function updateOne() {
  if (sources.length > 0) sources[0](23);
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
        <div class="col-md-6"><h1>Purity (Diamond)</h1></div>
        <div class="col-md-6">
          <div class="row">
            <div class="col-sm-6 smallpad">
              <button type="button" class="btn btn-primary btn-block" id="setup" @click=${() => setup()}>
                Setup 1000 Diamonds
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="update-all"
                @click=${updateAll}
              >
                Update All Sources
              </button>
            </div>
            <div class="col-sm-6 smallpad">
              <button
                type="button"
                class="btn btn-primary btn-block"
                id="update-one"
                @click=${updateOne}
              >
                Update One Source
              </button>
            </div>
            ${hBtn('setup-10', 'Setup 10', () => setup(10))}
            ${hBtn('setup-100', 'Setup 100', () => setup(100))}
            ${hBtn('setup-diamonds', 'Setup 1000', () => setup(1000))}
            ${hBtn('setup-10k', 'Setup 10k', () => setup(10000))}
          </div>
        </div>
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Result display
// ---------------------------------------------------------------------------

function Result() {
  return html`<div id="result">${() => result()}</div>`;
}

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

mount(ButtonBar, document.getElementById('app')!);
mount(Result, document.getElementById('result-container')!);
