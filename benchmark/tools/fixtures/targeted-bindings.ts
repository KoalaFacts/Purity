import { mount, state } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

async function probeBindings(instances: () => number) {
  const host = document.createElement('div');
  document.body.append(host);
  const left = state(3);
  const right = state(8);
  const reads = [0, 0];
  const a = () => {
    reads[0]++;
    return left();
  };
  const b = () => {
    reads[1]++;
    return right();
  };
  async function snapshot() {
    await Promise.resolve();
    const values = Array.from(host.querySelectorAll('b'), (node) => node.textContent);
    const sample = { values, reads: [...reads], instances: instances() };
    reads.fill(0);
    return sample;
  }

  const before = await snapshot();
  const app = mount(() => html`<div><b>${() => a() * 2}</b><b>${() => b() + 1}</b></div>`, host);
  const mounted = await snapshot();
  left(4);
  const changeA = await snapshot();
  right(9);
  const changeB = await snapshot();
  app.unmount();
  left(5);
  right(10);
  const released = await snapshot();
  host.remove();
  return { before, mounted, changeA, changeB, released };
}

declare global {
  interface Window {
    probeBindings: typeof probeBindings;
  }
}
window.probeBindings = probeBindings;
