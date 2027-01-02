import type { Page } from 'playwright';
import {
  buildFilterData,
  buildSortData,
  createLabelGenerator,
  type Item,
} from '../apps/list-data.ts';
import { makeStocks, updateStocks } from '../apps/ticker-data.ts';
import type { Step } from './scenarios.ts';

const checked = ['index', 'lifecycle', 'binding', 'selection', 'filter', 'sort', 'ticker'];
export function hasContract(pageName: string): boolean {
  return checked.includes(pageName);
}

// Only index and lifecycle advance IDs across samples. Keep the oracle in the
// runner, scoped to a fresh page per operation, including warmups and heap runs.
type Sequence = { nextId: number; label: () => string; rows: Item[] };
const sequences = new WeakMap<Page, Sequence>();

function size(action: string, defaultSize = 1000) {
  const match = /-(\d+)(k?)$/.exec(action);
  if (match) return Number(match[1]) * (match[2] ? 1000 : 1);
  if (action === '#runlots') return 10000;
  if (['#run', '#add', '#populate', '#replace'].includes(action)) return defaultSize;
  throw new Error(`Unknown workload size for ${action}`);
}

function advance(page: Page, scene: string, actions: Step[]) {
  const state: Sequence = sequences.get(page) ?? {
    nextId: 1,
    label: createLabelGenerator(),
    rows: [],
  };
  sequences.set(page, state);
  for (const { action } of actions) {
    if (action === '#clear' || action === '#destroy-all') state.rows = [];
    else if (action === '#update') {
      for (let i = 0; i < state.rows.length; i += 10) state.rows[i].label += ' !!!';
    } else if (action === '#swaprows') {
      [state.rows[1], state.rows[998]] = [state.rows[998], state.rows[1]];
    } else if (action === '#tbody tr:nth-child(5) .remove') {
      state.rows.splice(4, 1);
    } else if (action === '#tbody tr:nth-child(5) .lbl') {
      // Selection preserves row data. Check its DOM class below.
      continue;
    } else if (/^#(runlots|run|add|create|replace)(-|$)/.test(action)) {
      if (!action.startsWith('#add')) state.rows = [];
      const count = size(action);
      for (let i = 0; i < count; i++) {
        const id = state.nextId++;
        state.rows.push({ id, label: scene === 'index' ? state.label() : `Card ${id}` });
      }
    } else throw new Error(`Unknown ${scene} action ${action}`);
  }
  return state.rows;
}

// Pass one string for full row comparisons. Sending thousands of nested
// objects through Playwright would allocate wrappers before every sample.
function rows(items: Item[]) {
  return { count: items.length, lines: items.map(({ id, label }) => `${id}\t${label}`).join('\n') };
}

type Expected = {
  count: number;
  lines?: string;
  query?: string;
  status?: string;
  selected?: boolean;
};

function expected(page: Page, scene: string, setup: Step[], steps: Step[]): Expected | null {
  if (!hasContract(scene)) return null;
  if (scene === 'index' || scene === 'lifecycle') return rows(advance(page, scene, steps));
  const actions = [...setup, ...steps];
  const { action, value } = actions.at(-1)!;
  if (scene === 'ticker') {
    const updates = action === '#reset-ticker' ? 0 : size(action);
    let stocks = makeStocks();
    for (let i = 0; i < updates; i++) stocks = updateStocks(stocks, i);
    return {
      count: stocks.length,
      status: `Updates: ${updates}`,
      lines: stocks
        .map((s) => `${s.symbol}\t${s.price.toFixed(2)}\t${s.change.toFixed(2)}%\t${s.volume}`)
        .join('\n'),
    };
  }
  if (scene === 'binding') {
    const create = actions.find((s) => s.action.startsWith('#create-'));
    const count = create ? size(create.action) : 0;
    const verb =
      action === '#update-all' ? 'Updated' : action === '#clear-all' ? 'Cleared' : 'Created';
    return { count, status: `${verb} ${count} fields` };
  }
  if (scene === 'filter' && action === '#clear-data') return { ...rows([]), query: '' };
  const populate = actions.find((s) => s.action.startsWith('#populate'));
  if (!populate) throw new Error(`Missing ${scene} population`);
  const count = size(populate.action, scene === 'filter' ? 10000 : 1000);
  if (scene === 'selection')
    return { count, selected: action === '#select-all' || action === '#toggle-all' };

  // Reuse the seeded inputs, compute the expected result independently of
  // the filtering and sorting helpers used by the framework implementations.
  if (scene === 'filter') {
    const query = action === 'input#search' ? value! : '';
    return {
      ...rows(
        buildFilterData(count).filter((item) =>
          item.label.toLowerCase().includes(query.toLowerCase()),
        ),
      ),
      query,
    };
  }
  const items = buildSortData(count);
  if (action === '#sort-id') items.sort((a, b) => a.id - b.id);
  else if (action === '#sort-id-desc') items.sort((a, b) => b.id - a.id);
  else if (action === '#sort-label') items.sort((a, b) => a.label.localeCompare(b.label, 'en'));
  else if (action !== populate.action) throw new Error(`Unknown sort action ${action}`);
  return rows(items);
}

// Sample and inspect in the same task. Stopping the timer before inspection
// excludes validation overhead while rejecting work deferred to another frame.
function inspect(page: Page, pageName: string, setup: Step[], steps: Step[], measure: boolean) {
  const target = expected(page, pageName, setup, steps);
  return page.evaluate(
    async ({ pageName, target, steps, measure }) => {
      let duration = 0;
      if (measure) {
        const t0 = performance.now();
        for (const step of steps) {
          const element = document.querySelector<HTMLElement>(step.action);
          if (!element) throw new Error(`Missing action element: ${step.action}`);
          if (element instanceof HTMLInputElement) {
            // Use the native setter so controlled inputs receive the same
            // change event even when a framework tracks instance writes.
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
              element,
              step.value ?? '',
            );
            element.dispatchEvent(new Event('input', { bubbles: true }));
          } else element.click();
        }
        await Promise.resolve();
        document.body.getBoundingClientRect();
        duration = performance.now() - t0;
      }
      if (!target) return duration;
      const count = target.count;
      if (pageName === 'binding' || pageName === 'selection') {
        const inputs = document.querySelectorAll<HTMLInputElement>('#container input');
        if (inputs.length !== count)
          throw new Error(`${pageName}: expected ${count} inputs, found ${inputs.length}`);
        if (pageName === 'binding') {
          if (document.querySelector('#result')?.textContent?.trim() !== target.status)
            throw new Error(`binding: expected ${target.status}`);
          const updated = target.status!.startsWith('Updated');
          for (let i = 0; i < count; i++) {
            if (
              inputs[i].id !== `field-${i + 1}` ||
              inputs[i].value !== (updated ? `updated-${i + 1}` : '')
            )
              throw new Error(`binding: unexpected field ${i + 1}`);
          }
        } else {
          if (
            document.querySelector('#count')?.textContent?.trim() !==
              String(target.selected ? count : 0) ||
            document.querySelector('#total')?.textContent?.trim() !== String(count) ||
            document.querySelector('#all-selected')?.textContent?.trim() !==
              (target.selected ? 'Yes' : 'No')
          )
            throw new Error('selection: stale summary');
          for (let i = 0; i < count; i++) {
            if (inputs[i].type !== 'checkbox' || inputs[i].checked !== target.selected)
              throw new Error(`selection: unexpected checkbox ${i + 1}`);
          }
        }
        return duration;
      }
      if (
        pageName === 'filter' &&
        document.querySelector<HTMLInputElement>('#search')?.value !== target.query
      )
        throw new Error(`filter: expected query "${target.query}"`);
      if (
        pageName === 'ticker' &&
        document.querySelector('#frame-count')?.textContent?.trim() !== target.status
      )
        throw new Error(`ticker: expected ${target.status}`);
      if (pageName === 'index' && steps[0]?.action === '#tbody tr:nth-child(5) .lbl') {
        if (
          document.querySelectorAll('#tbody tr.danger').length !== 1 ||
          !document.querySelector('#tbody tr:nth-child(5).danger')
        )
          throw new Error('Expected row five to be selected');
      }
      const elements = document.querySelectorAll(
        pageName === 'lifecycle' ? '#container .card' : 'tbody tr',
      );
      if (elements.length !== count)
        throw new Error(`${pageName}: expected ${count} rows, found ${elements.length}`);
      const lines = target.lines!.split('\n');
      for (let i = 0; i < count; i++) {
        const cells = elements[i].children;
        let line = `${cells[0].textContent?.trim()}\t${cells[1].textContent?.trim()}`;
        if (pageName === 'ticker')
          line += `\t${cells[2].textContent?.trim()}\t${cells[3].textContent?.trim()}`;
        if (line !== lines[i])
          throw new Error(`${pageName}: row ${i + 1} expected "${lines[i]}", found "${line}"`);
      }
      return duration;
    },
    { pageName, target, steps, measure },
  );
}

// New operations on a checked page must define their own preconditions. A
// correct final snapshot alone cannot distinguish a clear from a no-op.
function validTransition(scene: string, setup: Step[], steps: Step[]) {
  if (steps.length !== 1) return false;
  const { action, value } = steps[0];
  const first = setup[0]?.action;
  const last = setup.at(-1)?.action;
  const startsPopulated = first?.startsWith('#populate');
  switch (scene) {
    case 'binding':
      if (first !== '#reset-fields') return false;
      if (action.startsWith('#create-')) return setup.length === 1;
      if (!setup[1]?.action.startsWith('#create-')) return false;
      if (action === '#clear-all') return setup.length === 3 && last === '#update-all';
      return action === '#update-all' && setup.length === 2;
    case 'ticker':
      return first === '#reset-ticker' && setup.length === 1 && /^#run-\d+$/.test(action);
    case 'filter':
      if (first !== '#clear-data' || setup.length !== 3 || !setup[1].action.startsWith('#populate'))
        return false;
      if (action === 'input#search') return last === '#clear-search' && !!value;
      return action === '#clear-search' && last === 'input#search' && !!setup[2].value;
    case 'sort':
      return (
        startsPopulated &&
        setup.length === 1 &&
        ['#sort-id', '#sort-id-desc', '#sort-label'].includes(action)
      );
    case 'selection':
      if (!startsPopulated) return false;
      if (action === '#toggle-all') return setup.length === 1;
      if (action === '#select-all') return setup.length === 2 && last === '#deselect-all';
      return action === '#deselect-all' && setup.length === 2 && last === '#select-all';
    case 'index':
      if (first !== '#clear') return false;
      if (setup.length === 1) return action.startsWith('#run');
      return (
        setup.length === 2 &&
        last?.startsWith('#run') &&
        (action === last ||
          action.startsWith('#add') ||
          [
            '#update',
            '#swaprows',
            '#clear',
            '#tbody tr:nth-child(5) .lbl',
            '#tbody tr:nth-child(5) .remove',
          ].includes(action))
      );
    case 'lifecycle':
      if (first !== '#destroy-all') return false;
      if (setup.length === 1) return action.startsWith('#create-');
      return (
        setup.length === 2 &&
        last?.startsWith('#create-') &&
        (action === '#destroy-all' || action.startsWith('#replace'))
      );
    default:
      return false;
  }
}

export async function verifySetup(page: Page, scene: string, setup: Step[], steps: Step[]) {
  if (!hasContract(scene)) return;
  if (!validTransition(scene, setup, steps))
    throw new Error(`${scene}: missing workload precondition for ${steps[0]?.action}`);
  await inspect(page, scene, [], setup, false);
}

export function measureWithContract(page: Page, scene: string, setup: Step[], steps: Step[]) {
  return inspect(page, scene, setup, steps, true);
}

export async function verifyOutcome(page: Page, scene: string, setup: Step[], steps: Step[]) {
  if (!hasContract(scene)) throw new Error(`Missing outcome contract for ${scene}`);
  await inspect(page, scene, setup, steps, false);
}
