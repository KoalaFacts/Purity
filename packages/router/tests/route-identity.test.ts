// @vitest-environment node
import { suspense } from '@purityjs/core';
import { describe, expect, it, vi } from 'vite-plus/test';
import { html, renderToStreamResponse, renderToString } from '../../ssr/src/index.ts';
import {
  asyncRoute,
  routeData,
  type AsyncRouteEntry,
  type LoaderContext,
} from '../src/async-route.ts';

function route(loader: (ctx: LoaderContext) => unknown): AsyncRouteEntry {
  return {
    pattern: '/items/:id',
    filePath: 'items/[id].ts',
    layouts: [],
    hasLoader: true,
    importFn: async () => ({
      loader,
      default: (_: unknown, value: string) => html`<p>${value}</p>`,
    }),
  };
}

function values(output: string): string[] {
  // This fixture emits a single text slot. Assert the SSR markers as well.
  return Array.from(output.matchAll(/<p><!--\[-->([^<]*)<!--\]--><\/p>/g), ([, value]) => value);
}

describe.each(['string', 'stream'])('SSR route identity — %s', (mode) => {
  async function render(view: () => unknown, request = new Request('https://example.test/')) {
    return mode === 'string'
      ? renderToString(view, { request })
      : new Response((await renderToStreamResponse(view, { request })).body).text();
  }

  it.each([false, true])(
    'loads once per ID across retries (explicit prefixes: %s)',
    async (scoped) => {
      const loader = vi.fn(({ params }: LoaderContext) => params.id);
      const entry = route(loader);
      let passes = 0;
      const output = await render(() => {
        passes++;
        const item = (id: string) =>
          asyncRoute(
            { ...entry },
            passes === 1 ? { id, lang: 'en' } : { lang: 'en', id },
            scoped ? { keyPrefix: `slot:${id}:` } : undefined,
          );
        return html`${item('42')}${item('84')}${item('42')}`;
      });
      expect(values(output)).toEqual(['42', '84', '42']);
      expect(loader.mock.calls.map(([ctx]) => ctx.params.id).sort()).toEqual(['42', '84']);
      expect(passes).toBe(2);
    },
  );

  it('keeps different entries and explicit outlets apart for equal parameters', async () => {
    const loader = vi.fn(() => 'A');
    const first = route(loader);
    const other = { ...route(() => 'B'), filePath: 'alternate.ts' };
    const output = await render(
      () =>
        html`${asyncRoute(first, {})}${asyncRoute(other, {})}${asyncRoute(first, {}, { keyPrefix: 'aside:' })}`,
    );
    expect(values(output)).toEqual(['A', 'B', 'A']);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('keeps custom requests attached to their prefixes when outlets reorder', async () => {
    const loader = vi.fn(({ request }: LoaderContext) => new URL(request.url).pathname);
    const entry = route(loader);
    const outlet = (name: string) =>
      asyncRoute(
        entry,
        {},
        {
          keyPrefix: name,
          request: () => new Request('https://example.test/' + name),
        },
      );
    let passes = 0;
    const output = await render(() =>
      ++passes === 1 ? html`${outlet('A')}${outlet('B')}` : html`${outlet('B')}${outlet('A')}`,
    );
    expect(values(output)).toEqual(['/B', '/A']);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('isolates custom requests without serializing credentials, loader state or route keys', async () => {
    const loader = vi.fn(({ request }: LoaderContext) =>
      routeData(
        { label: request.headers.get('X-View') ?? 'default', secret: 'private-value' },
        {
          headers: { 'Set-Cookie': 'private-response-cookie' },
        },
      ),
    );
    const entry = route(loader);
    entry.importFn = async () => ({
      loader,
      default: (_: unknown, value: { label: string }) => html`<p>${value.label}</p>`,
    });
    const custom = (name: string) =>
      asyncRoute(
        entry,
        { id: 'private-param' },
        {
          request: () =>
            new Request('https://example.test/private-url', {
              headers: { 'X-View': name, Authorization: 'private-token' },
            }),
        },
      );
    const output = await render(
      () =>
        html`${custom('A')}${asyncRoute(entry, { id: 'private-param' })}${custom('B')}${suspense(
          () => custom('C'),
          () => 'waiting',
        )}`,
    );
    expect(values(output)).toEqual(['A', 'default', 'B', 'C']);
    expect(loader).toHaveBeenCalledTimes(4);
    expect(output).not.toContain('private-');
    expect(output).not.toContain(entry.filePath);
    expect(output).not.toContain(entry.pattern);
  });

  it('keeps separate resolved views under sibling boundaries', async () => {
    let id = 0;
    const entry = route(() => String(++id));
    const view = () => asyncRoute(entry, { id: '42' });
    const output = await render(
      () => html`${suspense(view, () => 'pending')}${suspense(view, () => 'pending')}`,
    );
    expect(values(output).sort()).toEqual(['1', '2']);
    expect(id).toBe(2);
  });

  it('keeps simultaneous renders independent', async () => {
    const loader = vi.fn(async ({ request }: LoaderContext) => new URL(request.url).pathname);
    const entry = route(loader);
    const renderPath = (path: string) =>
      render(() => asyncRoute(entry, { id: '42' }), new Request('https://example.test/' + path));
    const results = await Promise.all([renderPath('one'), renderPath('two')]);
    expect(results.map(values)).toEqual([['/one'], ['/two']]);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('isolates a timed-out boundary from another outlet with the same route', async () => {
    vi.useFakeTimers();
    try {
      let abandoned!: AbortSignal;
      const loader = vi.fn(({ signal }: LoaderContext) => {
        if (abandoned) return 'ready';
        abandoned = signal;
        return new Promise(() => {});
      });
      const entry = route(loader);
      const view = () => asyncRoute(entry, { id: '42' });
      const output = render(
        () =>
          html`${suspense(view, () => 'expired', { timeout: 10 })}${suspense(view, () => 'pending')}`,
      );
      await vi.advanceTimersByTimeAsync(10);
      const result = await output;
      expect(result).toContain('expired');
      expect(values(result)).toEqual(['ready']);
      expect(abandoned.aborted).toBe(true);
      expect(loader).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
