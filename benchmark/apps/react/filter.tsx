// Filter benchmark — idiomatic React version.
// Uses: useState, useMemo, createPortal for <tbody>. Plain React, no signals.
import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';

import { buildFilterData, type FilterItem, filterItems } from '../list-data.ts';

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
  const [data, setData] = useState<FilterItem[]>([]);
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => filterItems(data, query), [data, query]);

  return (
    <>
      <div className="jumbotron">
        <div className="row">
          <div className="col-md-6">
            <h1>React (Filter)</h1>
          </div>
          <div className="col-md-6">
            <div className="row">
              <div className="col-sm-6 smallpad">
                {/* onInput rather than onChange: the harness assigns .value and dispatches a
                    bare 'input' event; React's onChange value-tracker would suppress that. */}
                <input
                  type="text"
                  id="search"
                  placeholder="Search..."
                  className="form-control"
                  value={query}
                  onInput={(e) => setQuery(e.currentTarget.value)}
                  onChange={() => {}}
                />
              </div>
              <div className="col-sm-6 smallpad">
                <button
                  type="button"
                  className="btn btn-primary btn-block"
                  id="populate"
                  onClick={() => setData(buildFilterData(10000))}
                >
                  Populate 10k
                </button>
              </div>
              <div className="col-sm-6 smallpad">
                <button
                  type="button"
                  className="btn btn-primary btn-block"
                  id="clear-search"
                  onClick={() => setQuery('')}
                >
                  Clear Search
                </button>
              </div>
              <HBtn
                id="clear-data"
                onClick={() => {
                  setData([]);
                  setQuery('');
                }}
              >
                Clear Data
              </HBtn>
              <HBtn id="populate-10" onClick={() => setData(buildFilterData(10))}>
                Populate 10
              </HBtn>
              <HBtn id="populate-100" onClick={() => setData(buildFilterData(100))}>
                Populate 100
              </HBtn>
              <HBtn id="populate-1k" onClick={() => setData(buildFilterData(1000))}>
                Populate 1k
              </HBtn>
            </div>
          </div>
        </div>
      </div>
      {createPortal(
        filtered.map((item) => (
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
