// Stock ticker benchmark — idiomatic React version.
// Uses: useState, useRef, useEffect (rAF cleanup on unmount). Plain React, no signals.
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { makeStocks, runUpdates, type Stock, updateStocks } from '../ticker-data.ts';

// ---------------------------------------------------------------------------
// Hidden benchmark button helper
// ---------------------------------------------------------------------------

function HBtn(props: { id: string; onClick: () => void; children: string }) {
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
  const [stocks, setStocks] = useState<Stock[]>(makeStocks);
  const [frameLabel, setFrameLabel] = useState('Updates: 0');
  const rafId = useRef(0);
  const frames = useRef(0);

  // Cancel any pending animation frame when the app unmounts.
  useEffect(() => () => cancelAnimationFrame(rafId.current), []);

  function tick() {
    const index = frames.current++;
    setStocks((current) => updateStocks(current, index));
    setFrameLabel(`Frames: ${frames.current}`);
    rafId.current = requestAnimationFrame(tick);
  }

  function startTicker() {
    if (rafId.current) return;
    rafId.current = requestAnimationFrame(tick);
  }

  function stopTicker() {
    cancelAnimationFrame(rafId.current);
    rafId.current = 0;
  }

  function resetTicker() {
    stopTicker();
    frames.current = 0;
    setStocks(makeStocks());
    setFrameLabel('Updates: 0');
  }

  function runBatch(total: number) {
    stopTicker();
    frames.current = 0;
    runUpdates(total, setStocks);
    setFrameLabel(`Updates: ${total}`);
  }

  return (
    <>
      <div className="jumbotron">
        <div className="row">
          <div className="col-md-6">
            <h1>React (Ticker)</h1>
          </div>
          <div className="col-md-6">
            <div className="row">
              <div className="col-sm-6 smallpad">
                <button
                  type="button"
                  className="btn btn-primary btn-block"
                  id="start"
                  onClick={startTicker}
                >
                  Start Ticker
                </button>
              </div>
              <div className="col-sm-6 smallpad">
                <button
                  type="button"
                  className="btn btn-primary btn-block"
                  id="stop"
                  onClick={stopTicker}
                >
                  Stop Ticker
                </button>
              </div>
              <div className="col-sm-6 smallpad">
                <button
                  type="button"
                  className="btn btn-primary btn-block"
                  id="run-500"
                  onClick={() => runBatch(500)}
                >
                  Run 500 Updates
                </button>
              </div>
              <HBtn id="run-10" onClick={() => runBatch(10)}>
                Run 10
              </HBtn>
              <HBtn id="run-100" onClick={() => runBatch(100)}>
                Run 100
              </HBtn>
              <HBtn id="reset-ticker" onClick={resetTicker}>
                Reset Ticker
              </HBtn>
              <HBtn id="run-1000" onClick={() => runBatch(1000)}>
                Run 1000
              </HBtn>
              <HBtn id="run-10000" onClick={() => runBatch(10000)}>
                Run 10000
              </HBtn>
            </div>
          </div>
        </div>
      </div>
      <div id="frame-count">{frameLabel}</div>
      <table className="table table-hover table-striped test-data">
        <thead>
          <tr>
            <th>Symbol</th>
            <th>Price</th>
            <th>Change</th>
            <th>Volume</th>
          </tr>
        </thead>
        <tbody id="tbody">
          {stocks.map((stock) => (
            <tr key={stock.id} className={stock.change >= 0 ? 'positive' : 'negative'}>
              <td>{stock.symbol}</td>
              <td>{stock.price.toFixed(2)}</td>
              <td>{stock.change.toFixed(2)}%</td>
              <td>{stock.volume}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

createRoot(document.getElementById('app')!).render(<App />);
