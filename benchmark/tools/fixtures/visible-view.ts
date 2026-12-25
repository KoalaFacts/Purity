import { state } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

export function createBindings(reads: number[]) {
  const left = state(3);
  const right = state(8);
  const a = () => {
    reads[0]++;
    return left();
  };
  const b = () => {
    reads[1]++;
    return right();
  };
  return {
    view: () => html`<div><b>${() => a() * 2}</b><b>${() => b() + 1}</b></div>`,
    update: () => left(4),
  };
}
