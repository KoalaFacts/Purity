import { mountIslands } from '@purityjs/platform/islands';

const reads = [0, 0];
let loads = 0;
let mounts = 0;
let update: () => void;
const original = [...document.querySelectorAll('purity-island b')];

async function load() {
  loads++;
  const { createBindings } = await import('./visible-view.ts');
  const bindings = createBindings(reads);
  update = bindings.update;
  return bindings.view;
}
mountIslands([load], { onMount: () => mounts++ });

function snapshot() {
  const current = document.querySelectorAll('purity-island b');
  return {
    loads,
    mounts,
    reads: [...reads],
    values: Array.from(current, (node) => node.textContent),
    retained: original.every((node, i) => current[i] === node),
  };
}

declare global {
  interface Window {
    visibleBindings: { snapshot: typeof snapshot; update: () => void };
  }
}
window.visibleBindings = { snapshot, update: () => update() };
