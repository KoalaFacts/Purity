// @vitest-environment jsdom
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build, type Plugin, type Rolldown } from 'vite';
import { describe, expect, it, vi } from 'vite-plus/test';
import { purity } from '../src/index.ts';

const root = resolve(import.meta.dirname, '../../..');
const entry = resolve(root, 'benchmark/bundle-size/aot-effect-test-fixture.ts');

// Core and signals aliases exercise the source changes without rebuilding the
// shared package artifacts while other measurements are in progress.
async function bundle(source: string, hydratable = false) {
  let transformed = '';
  const fixture: Plugin = {
    name: 'aot-effect-fixture',
    resolveId(id) {
      return id === entry ? entry : null;
    },
    load(id) {
      return id === entry ? source : null;
    },
  };
  const proof: Plugin = {
    name: 'aot-effect-transform-proof',
    enforce: 'post',
    transform(code, id) {
      if (resolve(id.split('?')[0]!) === entry) transformed = code;
    },
  };
  const built = await build({
    root,
    configFile: false,
    logLevel: 'silent',
    mode: 'production',
    resolve: {
      conditions: ['module', 'browser', 'production'],
      alias: {
        '@purityjs/core/csr-runtime': resolve(root, 'packages/core/src/runtime/csr-runtime.ts'),
        '@purityjs/signals': resolve(root, 'packages/signals/src/index.ts'),
      },
    },
    plugins: [fixture, purity({ hydratable }), proof],
    build: {
      write: false,
      minify: true,
      target: 'es2022',
      rollupOptions: { input: entry, preserveEntrySignatures: 'strict' },
    },
  });
  const result = (Array.isArray(built) ? built[0] : built) as Rolldown.RolldownOutput;
  const chunks = result.output.filter((part) => part.type === 'chunk');
  expect(chunks).toHaveLength(1);
  expect(transformed).toContain('__purity_tpl_');
  expect(transformed).not.toContain('html`');
  return {
    transformed,
    code: chunks[0].code,
    app: await import(
      `data:text/javascript;base64,${Buffer.from(chunks[0].code).toString('base64')}`
    ),
  };
}

describe('production AOT template effects', () => {
  it('only ships the mount queue when a component registers a hook', async () => {
    const view = (hook: string) => `
      import { html } from '@purityjs/core/jit';
      import { mount, onMount } from '@purityjs/core';
      export const start = (root, ready) => mount(() => {
        ${hook}
        return html\`<b>ready</b>\`;
      }, root);
    `;
    const plain = await bundle(view(''));
    const hooks = await bundle(view('onMount(ready);'));
    expect(plain.code).not.toContain('queueMicrotask');
    expect(hooks.code).toContain('queueMicrotask');
    const host = document.createElement('div');
    const ready = vi.fn(() => host.textContent);
    const handle = hooks.app.start(host, ready);
    expect(ready).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(ready).toHaveReturnedWith('ready');
    handle.unmount();
    hooks.app.start(host, ready).unmount();
    await Promise.resolve();
    expect(ready).toHaveBeenCalledOnce();
  }, 30000);

  it('inserts adjacent children once while retaining their own effects and event handlers', async () => {
    const { app, transformed } = await bundle(`
      import { html } from '@purityjs/core/jit';
      import { state, mount } from '@purityjs/core';
      const count = state(0);
      export let reads = 0;
      function child(label) {
        return html\`<button @click=\${() => count(n => n + 1)}>\${() => { reads++; return label + count(); }}</button>\`;
      }
      export const start = root => mount(() =>
        html\`<main><div><!--keep-->\${child('A')}\${child('B')}\${html\`<b>end</b><i>!</i>\`}</div></main>\`, root);
    `);
    // One reactive write inside the child and three initial parent writes.
    expect(transformed.match(/__purity_sw__\(/g)).toHaveLength(4);
    expect(transformed.match(/\b_w\(/g)).toHaveLength(1);
    expect(transformed).not.toContain('typeof ');
    const host = document.createElement('div');
    const handle = app.start(host);
    const first = host.querySelector('button')!;
    expect(host.textContent).toBe('A0B0end!');
    expect(host.querySelector('div')!.firstChild!.nodeType).toBe(Node.COMMENT_NODE);
    first.click();
    await Promise.resolve();
    expect(host.textContent).toBe('A1B1end!');
    expect(host.querySelector('button')).toBe(first);
    expect(app.reads).toBe(4);
    handle.unmount();
    first.click();
    await Promise.resolve();
    expect(app.reads).toBe(4);
    expect(host.firstChild).toBeNull();
  }, 30000);

  it('observes a replacement factory returning a live getter', async () => {
    const { app } = await bundle(`
      import { html } from '@purityjs/core/jit';
      import { state, mount } from '@purityjs/core';
      export const value = state('before');
      function child() { return html\`<b>initial</b>\` }
      export const start = root => mount(() => html\`<p>\${child()}</p>\`, root);
      child = () => value;
    `);
    const host = document.createElement('div');
    const handle = app.start(host);
    expect(host.textContent).toBe('before');
    const replacement = document.createElement('span');
    app.value(replacement);
    await Promise.resolve();
    expect(host.firstChild!.firstChild).toBe(replacement);
    handle.unmount();
  }, 30000);

  it('drops node replacement from a complete scalar-only counter bundle', async () => {
    const source = (kind: 'let' | 'const' | 'inline') => `
      import { html } from '@purityjs/core/jit';
      import { mount, state } from '@purityjs/core';
      export const count = state(0);
      ${kind === 'let' ? 'let' : 'const'} read = () => count() * 2;
      export const start = root => mount(() => html\`<button @click=\${() => count(count() + 1)}>Count: \${${kind === 'inline' ? '() => count() * 2' : 'read'}}</button>\`, root);
    `;
    const general = await bundle(source('let'));
    const named = await bundle(source('const'));
    const inline = await bundle(source('inline'));
    expect(general.transformed).toContain('swapSlot as');
    for (const scalar of [named, inline]) {
      expect(scalar.transformed).toContain('writeText as');
      expect(scalar.transformed).not.toContain('swapSlot as');
      expect(gzipSync(scalar.code).length).toBeLessThan(gzipSync(general.code).length);
    }
    for (const { app } of [general, named, inline]) {
      // Identical minified data URLs share the module instance.
      app.count(0);
      const host = document.createElement('div');
      const mounted = app.start(host);
      const button = host.querySelector('button')!;
      const text = button.lastChild;
      expect(button.textContent).toBe('Count: 0');
      button.click();
      await Promise.resolve();
      expect(button.textContent).toBe('Count: 2');
      expect(button.lastChild).toBe(text);
      mounted.unmount();
      app.count(5);
      await Promise.resolve();
      expect(button.textContent).toBe('Count: 2');
      expect(host.childNodes).toHaveLength(0);
    }
  }, 30000);

  it('specializes a private counter but accepts nodes through an exported state', async () => {
    const source = (exposed: boolean) => `
      import { html } from '@purityjs/core/jit';
      import { mount, state } from '@purityjs/core';
      ${exposed ? 'export' : ''} const count = state(0);
      export const start = root => mount(() => html\`<button @click=\${() => count(v => v + 1)}>Count: \${count}</button>\`, root);
    `;
    const scalar = await bundle(source(false));
    const general = await bundle(source(true));
    expect(general.transformed).toContain('swapSlot as');
    expect(scalar.transformed).toContain('writeText as');
    expect(scalar.transformed).not.toContain('swapSlot as');
    expect(gzipSync(scalar.code).length).toBeLessThan(gzipSync(general.code).length);
    for (const result of [scalar, general]) {
      const host = document.createElement('div');
      const mounted = result.app.start(host);
      const button = host.querySelector('button')!;
      const text = button.lastChild;
      expect(button.textContent).toBe('Count: 0');
      button.click();
      await Promise.resolve();
      expect(button.textContent).toBe('Count: 1');
      expect(button.lastChild).toBe(text);
      if (result === general) {
        const node = document.createElement('strong');
        result.app.count(node);
        await Promise.resolve();
        expect(button.lastChild).toBe(node);
      }
      mounted.unmount();
      expect(host.childNodes).toHaveLength(0);
    }
  }, 30000);

  it('preserves the forms side-effect import in production bundles', async () => {
    const { app } = await bundle(`
      import '@purityjs/core/forms';
      import { component } from '@purityjs/core';
      import { html } from '@purityjs/core/jit';
      export const register = () => component('p-form-side-effect-proof', () => html\`<input />\`, { formAssociated: true });
    `);
    expect(() => app.register()).not.toThrow();
    expect(
      (
        customElements.get('p-form-side-effect-proof') as typeof HTMLElement & {
          formAssociated: boolean;
        }
      ).formAssociated,
    ).toBe(true);
  }, 30000);

  it('omits hydration diagnostics until explicitly imported and enabled', async () => {
    const view = `
      import { html } from '@purityjs/core/jit';
      import { hydrate } from '@purityjs/core';
      export const start = (root) => hydrate(root, () => html\`<p>Hi \${'world'}</p>\`);
    `;
    const plain = await bundle(view, true);
    expect(plain.code).not.toContain('Hydration mismatch');
    const diagnosed = await bundle(
      `import { enableHydrationWarnings } from '@purityjs/core/runtime';\n${view}\nexport const enable = enableHydrationWarnings;`,
      true,
    );
    expect(diagnosed.code).toContain('Hydration mismatch');
    const host = document.createElement('div');
    host.innerHTML = '<p>Hello <!--[-->world<!--]--></p>';
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      diagnosed.app.enable();
      const mounted = diagnosed.app.start(host);
      expect(warning).toHaveBeenCalled();
      expect(host.textContent).toBe('Hello world');
      mounted.unmount();
    } finally {
      warning.mockRestore();
    }
  }, 30000);

  it('updates a compiled effect after a computed is created at runtime', async () => {
    const { app } = await bundle(`
      import { html } from '@purityjs/core/jit';
      import { mount, state, compute } from '@purityjs/core';
      const value = state(1);
      const useDerived = state(false);
      let derived;
      export const set = value;
      export const enable = () => { derived = compute(() => value() * 2); useDerived(true); };
      export const start = (root) => mount(() => html\`<p>\${() => useDerived() ? derived() : value()}</p>\`, root);
    `);
    const host = document.createElement('div');
    const mounted = app.start(host);
    expect(host.textContent).toBe('1');
    app.enable();
    await Promise.resolve();
    expect(host.textContent).toBe('2');
    app.set(3);
    await Promise.resolve();
    expect(host.textContent).toBe('6');
    mounted.unmount();
  }, 30000);

  it('uses the internal effect for nested templates alongside public watch and disposal', async () => {
    const { transformed, app } = await bundle(`
      import { html } from '@purityjs/core/jit';
      import { mount, state, watch } from '@purityjs/core';
      const value = state(0);
      let reads = 0;
      const changes = [];
      const stop = watch(value, (next, previous) => { changes.push([previous, next]); });
      export const set = value;
      export const history = changes;
      export const readCount = () => reads;
      export const stopPublic = stop;
      export const start = (root) => mount(() => html\`<section>
        \${html\`<p>\${() => { reads++; return value(); }}</p>\`}
        \${html\`<span>static</span>\`}
        <button @click=\${() => value((x) => x + 1)}>go</button>
      </section>\`, root);
    `);
    expect(transformed).toMatch(/watchEffectInternal as __purity_watch__/);
    expect(transformed).toMatch(/from ["']@purityjs\/core\/csr-runtime["']/);
    expect(transformed).not.toMatch(/watch as __purity_watch__/);
    const host = document.createElement('div');
    const mounted = app.start(host);
    expect(host.querySelector('p')?.textContent).toBe('0');
    expect(host.querySelector('span')?.textContent).toBe('static');
    host.querySelector('button')!.click();
    await Promise.resolve();
    expect(host.querySelector('p')?.textContent).toBe('1');
    expect(app.history).toEqual([[0, 1]]);
    mounted.unmount();
    const before = app.readCount();
    app.set(2);
    await Promise.resolve();
    expect(app.readCount()).toBe(before);
    expect(app.history).toEqual([
      [0, 1],
      [1, 2],
    ]);
    app.stopPublic();
  }, 30000);

  it.each([
    ['static', 'html`<p>Hello</p>`'],
    ['event', 'html`<button @click=${handler}>Tap</button>`'],
  ])(
    'omits the effect for %s-only templates',
    async (kind, view) => {
      const { transformed, app } = await bundle(`
      import { html } from '@purityjs/core/jit';
      export function make(handler) { return ${view}; }
    `);
      expect(transformed).not.toContain('watchEffectInternal');
      const clicks: number[] = [];
      const element = app.make(() => clicks.push(1)) as HTMLElement;
      if (kind === 'event') element.click();
      expect(element.textContent).toBe(kind === 'event' ? 'Tap' : 'Hello');
      expect(clicks).toEqual(kind === 'event' ? [1] : []);
    },
    30000,
  );

  it('leaves hydratable templates on their existing render path', async () => {
    const { transformed, app } = await bundle(
      `
      import { html } from '@purityjs/core/jit';
      import { hydrate, state } from '@purityjs/core';
      export const value = state('before');
      export const start = (root) => hydrate(root, () => html\`<p>\${value}</p>\`);
    `,
      true,
    );
    expect(transformed).not.toContain('watchEffectInternal');
    expect(transformed).toContain('renderCompiledTemplate');
    const host = document.createElement('div');
    host.innerHTML = '<p><!--[-->before<!--]--></p>';
    const paragraph = host.querySelector('p');
    const mounted = app.start(host);
    expect(host.querySelector('p')).toBe(paragraph);
    app.value('after');
    await Promise.resolve();
    expect(host.querySelector('p')?.textContent).toBe('after');
    mounted.unmount();
  }, 30000);
});
