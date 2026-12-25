import { batch, onDispose, state, type StateAccessor } from '@purityjs/core';

// One instance per selection, shared only by views of the same list. Subscribe
// once during keyed row creation so the row owner releases its reader.
export function createRowSelection() {
  const live = new Map<number, { flag: StateAccessor<boolean>; readers: number }>();
  let current: number | undefined;
  return {
    get size() {
      return live.size;
    },
    subscribe(id: number): () => boolean {
      let entry = live.get(id);
      if (!entry) {
        entry = { flag: state(current === id), readers: 0 };
        live.set(id, entry);
      }
      entry.readers++;
      onDispose(() => {
        if (--entry.readers === 0) live.delete(id);
      });
      return entry.flag;
    },
    select(next: number | undefined) {
      if (next === current) return;
      const old = current;
      current = next;
      batch(() => {
        if (old !== undefined) live.get(old)?.flag(false);
        if (next !== undefined) live.get(next)?.flag(true);
      });
    },
  };
}
