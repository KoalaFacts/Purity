const adjectives = [
  'pretty',
  'large',
  'big',
  'small',
  'tall',
  'short',
  'long',
  'handsome',
  'plain',
  'quaint',
  'clean',
  'elegant',
  'easy',
  'angry',
  'crazy',
  'helpful',
  'mushy',
  'odd',
  'unsightly',
  'adorable',
  'important',
  'inexpensive',
  'cheap',
  'expensive',
  'fancy',
];
const colors = [
  'red',
  'yellow',
  'blue',
  'green',
  'pink',
  'brown',
  'purple',
  'brown',
  'white',
  'black',
  'orange',
];
const nouns = [
  'table',
  'chair',
  'house',
  'bbq',
  'desk',
  'car',
  'pony',
  'cookie',
  'sandwich',
  'burger',
  'pizza',
  'mouse',
  'keyboard',
];

// Index pages keep a stream across actions. Filter and sort reset it per setup.
function randomIndex(seed: number) {
  return (length: number) => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed % length;
  };
}

export function createLabelGenerator() {
  const random = randomIndex(1);
  return () =>
    `${adjectives[random(adjectives.length)]} ${colors[random(colors.length)]} ${nouns[random(nouns.length)]}`;
}

export interface Item {
  id: number;
  label: string;
}

export interface FilterItem extends Item {
  lowerLabel: string;
}

export function buildFilterData(count: number): FilterItem[] {
  const next = createLabelGenerator();
  const items = new Array<FilterItem>(count);
  for (let i = 0; i < count; i++) {
    const label = next();
    items[i] = { id: i + 1, label, lowerLabel: label.toLowerCase() };
  }
  return items;
}

export function filterItems(data: FilterItem[], query: string): FilterItem[] {
  const key = query.toLowerCase();
  return key ? data.filter((item) => item.lowerLabel.includes(key)) : data;
}

export function buildSortData(count: number): Item[] {
  const next = createLabelGenerator();
  const items = new Array<Item>(count);
  for (let i = 0; i < count; i++) items[i] = { id: i + 1, label: next() };

  // Every sort starts from the same unsorted permutation, including ID ascending.
  const random = randomIndex(42);
  for (let i = count - 1; i > 0; i--) {
    const j = random(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

export type SortMode = 'none' | 'id-asc' | 'id-desc' | 'label-asc';

export function sortItems(data: Item[], mode: SortMode): Item[] {
  if (mode === 'none') return data;
  const sorted = data.slice();
  if (mode === 'id-asc') return sorted.sort((a, b) => a.id - b.id);
  if (mode === 'id-desc') return sorted.sort((a, b) => b.id - a.id);
  return sorted.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}
