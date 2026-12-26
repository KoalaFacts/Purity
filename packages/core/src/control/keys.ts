import { itemSignalInternal } from '@purityjs/signals';
import type { EachEntry, EachState, KeyedEntry } from '../control.ts';

export function createRow<T>(item: T, i: number, order = 0): EachEntry<T> {
  return { nodes: [], data: itemSignalInternal(item), disposers: null, i, _o: order };
}

export function resetRows<T, E extends KeyedEntry>(state: EachState<T, E>): void {
  state.keyToEntry.clear();
  state.entries.length = 0;
  state.keys = [];
}

export function createEachState<T, E extends KeyedEntry = EachEntry<T>>(): EachState<T, E> {
  return { keyToEntry: new Map(), keys: [], entries: [] };
}

export function itemKey<T>(item: T): T {
  return item;
}

export function listSource<T>(items: (() => readonly T[]) | readonly T[]): () => T[] {
  return (typeof items === 'function' ? items : () => items) as () => T[];
}

function describeKey(key: unknown): string {
  // String(key) throws for null-prototype objects; a diagnostic must not abort
  // the render, so report the conversion error and fall back to the type name.
  try {
    return JSON.stringify(String(key));
  } catch (e) {
    console.error('[Purity] key format:', e);
    return `<${typeof key}>`;
  }
}

export function warnDuplicateKey(key: unknown, index: number, api = 'each()'): void {
  console.warn(
    `[Purity] ${api} duplicate key ${describeKey(key)} at index ${index}. Keeping the first row.`,
  );
}
