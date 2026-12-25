import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleAction, serverAction } from '@purityjs/platform/actions';
import { asyncRoute, type AsyncRouteEntry, type LoaderContext } from '@purityjs/router';
import { html, renderToStreamResponse, renderToString } from '@purityjs/ssr';
import { isSSRHtml, markSSRHtml, valueToHtml } from '@purityjs/ssr/runtime';
import fc from 'fast-check';
import { assertDenied, assertIsolated, assertUntrustedCopy, privateField } from './controls.ts';

const origin = 'https://app.example.test';

function assertTextOnly(text: string, rendered: string) {
  assert(!rendered.includes('<'), 'Text became markup');
  assert.equal(
    rendered,
    text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  );
}

test('SSR escapes data while trust remains local to the original wrapper', () => {
  const sample = '<em>preview</em>';
  const trusted = markSSRHtml(sample);
  assert(isSSRHtml(trusted));
  assert.equal(valueToHtml(trusted), sample);
  for (const copy of [structuredClone(trusted), JSON.parse(JSON.stringify(trusted))]) {
    assertUntrustedCopy(isSSRHtml(copy));
    assert.equal(valueToHtml(copy), '[object Object]');
  }
  assert.throws(() => assertTextOnly(sample, sample), /Text became markup/);
  const token = fc.constantFrom('a', ' ', '&', '<', '>', '文', '🌱', '\n');
  fc.assert(
    fc.property(fc.array(token, { maxLength: 40 }), (tokens) => {
      const text = tokens.join('');
      assertTextOnly(text, valueToHtml(text));
      assertTextOnly(text, valueToHtml(tokens));
    }),
    { seed: 1241, numRuns: 128 },
  );
});

test('actions dispatch once for a matching origin and never dispatch rejected mutations', async () => {
  let calls = 0;
  const action = serverAction('/fixture', () => {
    calls++;
    return new Response(null, { status: 204 });
  });
  const dispatch = (method: string, headers: HeadersInit) =>
    handleAction(new Request(new URL(action.url, origin), { method, headers }));

  const methods = ['POST', 'PUT', 'PATCH', 'DELETE'];
  for (const method of methods) {
    const before = calls;
    assert.equal((await dispatch(method, { origin }))?.status, 204);
    assert.equal(calls, before + 1);
    const rejected: HeadersInit[] = [
      {},
      { origin: 'null' },
      { origin: 'https://other.example.test' },
      { origin, 'sec-fetch-site': 'cross-site' },
    ];
    for (const headers of rejected) {
      const priorCalls = calls;
      const response = await dispatch(method, headers);
      assertDenied(response?.status, calls - priorCalls);
      assert.equal(response?.headers.get('cache-control'), 'no-store');
    }
  }
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    assert.equal(await dispatch(method, { origin }), null);
  }
  assert.equal(calls, methods.length);
});

test('the denial check rejects a simulated write even when the status looks correct', () => {
  assert.throws(() => assertDenied(403, 1), /reached the action/);
  assert.throws(() => assertDenied(204, 0), /forbidden response/);
});

const first = 'FIXTURE_FIRST_VIEW';
const second = 'FIXTURE_SECOND_VIEW';

for (const mode of ['string', 'stream']) {
  test(`concurrent SSR requests to the same route keep separate loader data (${mode})`, async () => {
    const loads: string[] = [];
    const route: AsyncRouteEntry = {
      pattern: '/items/:id',
      filePath: 'items/[id].ts',
      layouts: [],
      hasLoader: true,
      importFn: async () => ({
        loader: ({ request }: LoaderContext) => {
          const label = request.headers.get('X-Fixture-View');
          assert(label);
          loads.push(label);
          return { label, privateMarker: privateField };
        },
        default: (_: unknown, data: { label: string }) => html`<p>${data.label}</p>`,
      }),
    };
    const render = async (label: string) => {
      const request = new Request(`${origin}/items/42`, { headers: { 'X-Fixture-View': label } });
      const view = () => asyncRoute(route, { id: '42' });
      if (mode === 'string') return renderToString(view, { request });
      const response = await renderToStreamResponse(view, { request });
      return new Response(response.body).text();
    };
    const [a, b] = await Promise.all([render(first), render(second)]);
    assert.deepEqual(loads.sort(), [first, second]);
    assertIsolated(a, first, second);
    assertIsolated(b, second, first);
  });
}

test('the isolation check rejects simulated cross-request, private and missing output', () => {
  assert.throws(() => assertIsolated(first + second, first, second), /another request/);
  assert.throws(() => assertIsolated(first + privateField, first, second), /unrendered loader/);
  assert.throws(() => assertIsolated('', first, second), /Missing public view/);
});
