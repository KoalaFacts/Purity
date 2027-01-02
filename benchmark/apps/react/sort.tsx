// Sort benchmark — idiomatic React version.
// Uses: useState, useMemo, createPortal for <tbody>. Plain React, no signals.
import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';

import { buildSortData, type Item, sortItems, type SortMode } from '../list-data.ts';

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
  const [data, setData] = useState<Item[]>([]);
  const [sortMode, setSortMode] = useState<SortMode>('none');

  const sorted = useMemo(() => sortItems(data, sortMode), [data, sortMode]);

  function populate(n: number) {
    setData(buildSortData(n));
    setSortMode('none');
  }

  return (
    <>
      <div className="jumbotron">
        <div className="row">
          <div className="col-md-6">
            <h1>React (Sort)</h1>
          </div>
          <div className="col-md-6">
            <div className="row">
              <div className="col-sm-6 smallpad">
                <button
                  type="button"
                  className="btn btn-primary btn-block"
                  id="populate"
                  onClick={() => populate(1000)}
                >
                  Populate 1k
                </button>
              </div>
              <div className="col-sm-6 smallpad">
                <button
                  type="button"
                  className="btn btn-primary btn-block"
                  id="sort-id"
                  onClick={() => setSortMode('id-asc')}
                >
                  Sort by ID ↑
                </button>
              </div>
              <div className="col-sm-6 smallpad">
                <button
                  type="button"
                  className="btn btn-primary btn-block"
                  id="sort-id-desc"
                  onClick={() => setSortMode('id-desc')}
                >
                  Sort by ID ↓
                </button>
              </div>
              <div className="col-sm-6 smallpad">
                <button
                  type="button"
                  className="btn btn-primary btn-block"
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
      {createPortal(
        sorted.map((item) => (
          <tr key={item.id}>
            <td className="col-md-1">{item.id}</td>
            <td className="col-md-4">
              <span className="lbl">{item.label}</span>
            </td>
          </tr>
        )),
        document.getElementById('tbody')!,
      )}
    </>
  );
}

createRoot(document.getElementById('app')!).render(<App />);
