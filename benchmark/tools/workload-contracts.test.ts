import type { Page } from 'playwright';
import { describe, expect, it } from 'vite-plus/test';
import { buildFilterData, buildSortData, type Item } from '../apps/list-data.ts';
import { makeStocks, updateStocks } from '../apps/ticker-data.ts';
import { MEMORY_SCENARIOS, SCENARIOS } from './scenarios.ts';
import {
  hasContract,
  measureWithContract,
  verifyOutcome,
  verifySetup,
} from './workload-contracts.ts';

// Run the browser callback against the test DOM. This checks the oracle and
// timing boundary only. Production fixture checks run in the browser runner.
function fixture(html: string) {
  document.body.innerHTML = html;
  return {
    evaluate: (fn: (args: unknown) => unknown, args: unknown) => fn(args),
  } as unknown as Page;
}

function table(items: Item[]) {
  return `<table><tbody>${items.map(({ id, label }) => `<tr><td>${id}</td><td>${label}</td></tr>`).join('')}</tbody></table>`;
}

const populate = [{ action: '#populate-10' }];
const create = [{ action: '#create-10' }];

describe('workload correctness', () => {
  it('reserves contracts for directly checked pages and covers every memory phase', async () => {
    expect(
      SCENARIOS.filter((s) => hasContract(s.page))
        .map((s) => s.page)
        .sort(),
    ).toEqual(['binding', 'filter', 'index', 'lifecycle', 'selection', 'sort', 'ticker']);
    expect(MEMORY_SCENARIOS.every((s) => hasContract(s.page))).toBe(true);
    // Check all declared transitions without allocating the 10k fixtures here.
    for (const scene of SCENARIOS.filter((s) => hasContract(s.page))) {
      for (const op of scene.ops) {
        const page = { evaluate: () => undefined } as unknown as Page;
        await verifySetup(page, scene.page, op.setup ?? [], op.steps);
      }
    }
  });

  it('rejects a bound input clear on empty fields and detects a stale middle value', async () => {
    const page = fixture(
      `<div id="result">Updated 10 fields</div><div id="container">${Array.from({ length: 10 }, (_, i) => `<input id="field-${i + 1}" value="updated-${i + 1}">`).join('')}</div>`,
    );
    const clear = [{ action: '#clear-all' }];
    const created = [{ action: '#reset-fields' }, ...create];
    await expect(verifySetup(page, 'binding', created, clear)).rejects.toThrow('precondition');
    const setup = [...created, { action: '#update-all' }];
    await verifySetup(page, 'binding', setup, clear);
    document.querySelector('#result')!.textContent = 'Cleared 10 fields';
    for (const input of document.querySelectorAll('input')) input.value = '';
    document.querySelector<HTMLInputElement>('#field-5')!.value = 'updated-5';
    await expect(verifyOutcome(page, 'binding', setup, clear)).rejects.toThrow('field 5');
  });

  it('verifies controlled input events and checks every matching row, including teardown', async () => {
    const data = buildFilterData(10);
    const page = fixture(`<input id="search">${table(data)}`);
    const search = document.querySelector<HTMLInputElement>('#search')!;
    Object.defineProperty(search, 'value', {
      get: Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.get,
      set: () => {
        throw new Error('instance setter called');
      },
    });
    search.addEventListener('input', () => {
      document.querySelectorAll('tr')[8].remove();
    });
    const filter = [{ action: 'input#search', value: 'e' }];
    const setup = [{ action: '#clear-data' }, ...populate, { action: '#clear-search' }];
    await expect(verifySetup(page, 'filter', setup, [{ action: '#clear-search' }])).rejects.toThrow(
      'precondition',
    );
    await verifySetup(page, 'filter', setup, filter);
    await measureWithContract(page, 'filter', setup, filter);
    expect(document.querySelectorAll('tr')).toHaveLength(9);
    document.body.innerHTML = `<input id="search">${table(data)}`;
    await expect(
      verifyOutcome(page, 'filter', populate, [{ action: '#clear-data' }]),
    ).rejects.toThrow('expected 0 rows');
    document.querySelector('tbody')!.replaceChildren();
    await verifyOutcome(page, 'filter', populate, [{ action: '#clear-data' }]);
  });

  it('rejects an unsorted table even when all IDs and labels exist', async () => {
    const data = buildSortData(10);
    const page = fixture(table(data));
    const sort = [{ action: '#sort-id' }];
    await verifySetup(page, 'sort', populate, sort);
    await expect(verifyOutcome(page, 'sort', populate, sort)).rejects.toThrow('row 2');
    document.body.innerHTML = table(data.sort((a, b) => a.id - b.id));
    await verifyOutcome(page, 'sort', populate, sort);
  });

  it('rejects stale ticker prices and work completed after the sample boundary', async () => {
    const page = fixture(
      '<button id="run-10"></button><div id="frame-count">Updates: 0</div><table><tbody></tbody></table>',
    );
    const label = document.querySelector('#frame-count')!;
    const draw = (stocks: ReturnType<typeof makeStocks>) => {
      document.querySelector('tbody')!.innerHTML = stocks
        .map(
          (s) =>
            `<tr><td>${s.symbol}</td><td>${s.price.toFixed(2)}</td><td>${s.change.toFixed(2)}%</td><td>${s.volume}</td></tr>`,
        )
        .join('');
    };
    const setup = [{ action: '#reset-ticker' }];
    const steps = [{ action: '#run-10' }];
    let stocks = makeStocks();
    draw(stocks);
    await verifySetup(page, 'ticker', setup, steps);
    document.querySelector('button')!.onclick = () => {
      queueMicrotask(() =>
        queueMicrotask(() => {
          label.textContent = 'Updates: 10';
        }),
      );
    };
    await expect(measureWithContract(page, 'ticker', setup, steps)).rejects.toThrow(
      'expected Updates: 10',
    );
    await expect(verifyOutcome(page, 'ticker', setup, steps)).rejects.toThrow('row 1');
    for (let i = 0; i < 10; i++) stocks = updateStocks(stocks, i);
    expect(stocks[0].price.toFixed(2)).toBe('155.30');
    draw(stocks);
    await verifyOutcome(page, 'ticker', setup, steps);
  });

  it('checks middle checkboxes even with the expected selection counters', async () => {
    const page = fixture(
      `<span id="count">10</span><span id="total">10</span><span id="all-selected">Yes</span><div id="container">${'<input type="checkbox" checked>'.repeat(10)}</div>`,
    );
    const select = [{ action: '#select-all' }];
    await verifyOutcome(page, 'selection', populate, select);
    document.querySelectorAll('input')[4].checked = false;
    await expect(verifyOutcome(page, 'selection', populate, select)).rejects.toThrow('checkbox 5');
  });

  it('detects no-op replacements despite unchanged row and card counts', async () => {
    const run = [{ action: '#run-10' }];
    const page = fixture(table(buildFilterData(10)));
    await verifySetup(page, 'index', [{ action: '#clear' }, ...run], run);
    await expect(verifyOutcome(page, 'index', run, run)).rejects.toThrow('row 1');
    const cards = fixture(
      `<div id="container">${Array.from({ length: 10 }, (_, i) => `<div class="card"><span>${i + 1}</span><span>Card ${i + 1}</span></div>`).join('')}</div>`,
    );
    const replace = [{ action: '#replace-10' }];
    await verifySetup(cards, 'lifecycle', [{ action: '#destroy-all' }, ...create], replace);
    await expect(verifyOutcome(cards, 'lifecycle', create, replace)).rejects.toThrow('row 1');
  });
});
