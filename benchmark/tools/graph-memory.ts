// SV2-015. Retained heap for a row scope, item, label signal and one binding.
// Run node --expose-gc benchmark/tools/graph-memory.ts after building signals.
// Use the default production package condition. No DOM or list index is included.
import {
  type Scope,
  disposeScope,
  itemSignalInternal,
  popContext,
  pushContext,
  state,
  watchEffectInternal,
} from '@purityjs/signals';

const gc = globalThis.gc;
if (!gc) throw new Error('Run with --expose-gc');
if (!import.meta.resolve('@purityjs/signals').includes('/dist/prod/'))
  throw new Error('Use the production build of @purityjs/signals');

const size = 50_000;
const heap = () => {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
};

function createRow(index: number, readLabel: boolean) {
  const scope: Scope = { disposers: null };
  const item = itemSignalInternal({ label: state(index) });
  pushContext(scope);
  try {
    watchEffectInternal(() => {
      if (readLabel) item().label();
      else item();
    });
  } finally {
    popContext();
  }
  return scope;
}

function sample(readLabel: boolean) {
  const before = heap();
  const rows = Array.from({ length: size }, (_, i) => createRow(i, readLabel));
  const retained = heap() - before;
  for (let i = 0; i < rows.length; i++) disposeScope(rows[i]);
  return Math.round(retained / size);
}

for (const readLabel of [false, true]) {
  sample(readLabel);
  const samples = Array.from({ length: 5 }, () => sample(readLabel));
  const bytesPerRow = samples.toSorted((a, b) => a - b)[2];
  console.log({ node: process.version, size, readLabel, samples, bytesPerRow });
}
