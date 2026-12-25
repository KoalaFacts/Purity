import { mount } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

// Repeating the same leaf view isolates template setup from list reconciliation.
function card() {
  return html`<article class=${'report'} title=${() => 'A & "B"'}>
    <strong>${() => 'label'}</strong>
    <b>${() => 42}</b>
    <i>${() => 3 + 4}</i>
    <span>${'<em>data</em> & text'}</span>
  </article>`;
}

function mountCards(size: number) {
  const host = document.createElement('main');
  document.body.append(host);
  const start = performance.now();
  const app = mount(() => {
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < size; i++) fragment.append(card());
    return fragment;
  }, host);
  const mountMs = performance.now() - start;
  if (host.childElementCount !== size) throw new Error('Incomplete card mount');
  return {
    mountMs,
    dispose() {
      app.unmount();
      host.remove();
    },
  };
}

declare global {
  interface Window {
    mountCards: typeof mountCards;
  }
}
window.mountCards = mountCards;
