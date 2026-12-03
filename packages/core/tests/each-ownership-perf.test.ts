// @vitest-environment jsdom
// CQ-05 slice 2 + compiler dead-watch guard tests.

import { describe, expect, it } from 'vite-plus/test';
import { getCurrentContext, state } from '@purityjs/signals';
import { html } from '../src/compiler/compile.ts';
import { mount, onDispose } from '../src/component.ts';
import { each, when } from '../src/control.ts';

const tick = (): Promise<void> => new Promise<void>((r) => queueMicrotask(r));

describe('each() static-root ownership & reconcile hot paths (CQ-05 slice 2)', () => {
  it('skips dead watch creation and runs zero disposers on static-expression Element rows', async () => {
    const items = state([
      { id: 1, label: 'alpha' },
      { id: 2, label: 'bravo' },
      { id: 3, label: 'charlie' },
    ]);
    const rowDisposers: unknown[] = [];
    const disposed: number[] = [];
    const host = document.createElement('table');
    const tbody = document.createElement('tbody');
    host.appendChild(tbody);

    const mounted = mount(
      () =>
        each(
          () => items(),
          (item) => {
            const owner = getCurrentContext()!;
            const row = item();
            onDispose(() => disposed.push(row.id));
            const el = html`<tr>
              <td>${String(row.id)}</td>
              <td class=${'lbl'}>${row.label}</td>
            </tr>`;
            // Before dead-watch elimination, every template instance registered a
            // watch disposer alongside user disposers (length === 2). Only the
            // explicit onDispose() should be registered here (length === 1).
            rowDisposers.push(owner.disposers?.length ?? 0);
            return el as unknown as HTMLTableRowElement;
          },
          (item) => item.id,
        ) as DocumentFragment,
      tbody,
    );

    expect(rowDisposers).toEqual([1, 1, 1]);
    expect(tbody.querySelectorAll('tr').length).toBe(3);

    // Filter (pure deletion — hits !moved && !hasNew fast path)
    items([{ id: 2, label: 'bravo' }]);
    await tick();
    expect(
      Array.from(tbody.querySelectorAll('tr')).map((tr) => tr.firstElementChild?.textContent),
    ).toEqual(['2']);
    expect(disposed).toEqual([1, 3]);

    // Clear filter (pure insertion — single node + contiguous tail)
    items([
      { id: 1, label: 'alpha' },
      { id: 2, label: 'bravo' },
      { id: 3, label: 'charlie' },
      { id: 4, label: 'delta' },
    ]);
    await tick();
    expect(
      Array.from(tbody.querySelectorAll('tr')).map((tr) => tr.firstElementChild?.textContent),
    ).toEqual(['1', '2', '3', '4']);

    // Clear all (len === 0 fast path)
    items([]);
    await tick();
    expect(tbody.querySelectorAll('tr').length).toBe(0);
    expect(disposed).toEqual([1, 3, 1, 2, 3, 4]);

    mounted.unmount();
  });

  it('keeps dynamic root slot, when(), and multi-root fragment ownership intact', async () => {
    const outer = state(['a', 'b', 'c']);
    const toggle = state(true);
    const disposed: string[] = [];
    const host = document.createElement('div');

    const mounted = mount(
      () =>
        when(
          () => true,
          () =>
            each(
              () => outer(),
              (item) => {
                const v = item();
                onDispose(() => disposed.push(v));
                if (v === 'b') {
                  return html`${() => (toggle() ? document.createElement('em') : 'B')}`;
                }
                if (v === 'c') {
                  const f = document.createDocumentFragment();
                  const s1 = document.createElement('b');
                  s1.textContent = 'c1';
                  const s2 = document.createElement('i');
                  s2.textContent = 'c2';
                  f.appendChild(s1);
                  f.appendChild(s2);
                  return f;
                }
                const span = document.createElement('span');
                span.textContent = v;
                return span;
              },
              (v) => v,
            ),
        ) as DocumentFragment,
      host,
    );

    expect(host.innerHTML).toContain('<em></em><b>c1</b><i>c2</i>');

    toggle(false);
    await tick();
    expect(host.textContent).toBe('aBc1c2');

    // Reorder multi-root + replaced root slot rows inside when() owner.
    outer(['c', 'a', 'b']);
    await tick();
    expect(host.textContent).toBe('c1c2aB');

    // Filter down then restore to empty fragment row vs multi-root row.
    outer([]);
    await tick();
    expect(host.textContent).toBe('');
    expect([...disposed].sort()).toEqual(['a', 'b', 'c']);

    mounted.unmount();
  });
});
