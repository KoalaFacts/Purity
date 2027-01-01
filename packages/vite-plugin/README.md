# @purityjs/vite-plugin

**Breaking default:** `purity()` now produces strict client-only AOT. SSR clients and hydrated component libraries must explicitly use `purity({ hydratable: true })`. Runtime fallback requires `strictAot: false`. See [migration and complete-application evidence](https://github.com/KoalaFacts/Purity/blob/main/docs/client-first-aot.md).

[![npm version](https://img.shields.io/npm/v/@purityjs/vite-plugin.svg)](https://www.npmjs.com/package/@purityjs/vite-plugin)
[![npm downloads](https://img.shields.io/npm/dm/@purityjs/vite-plugin.svg)](https://www.npmjs.com/package/@purityjs/vite-plugin)
[![bundle size](https://img.shields.io/bundlephobia/minzip/@purityjs/vite-plugin?label=gzipped)](https://bundlephobia.com/package/@purityjs/vite-plugin)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)

AOT template compilation for Purity. Compiles `html` tagged templates at build time into direct DOM creation code.

## Why

|                         | Runtime JIT path                         | Successfully compiled AOT path                           |
| ----------------------- | ---------------------------------------- | -------------------------------------------------------- |
| First render            | Parse, generate code, evaluate and cache | Run precompiled DOM factory                              |
| Dynamic code generation | JIT uses `Function`                      | AOT factories and hydration walkers avoid JIT evaluation |
| Browser compiler        | Parser and code generator retained       | Compiled templates use `@purityjs/core/runtime`          |

By default, compilation failures stop the build and client output must not retain the runtime compiler. Only explicit `strictAot: false` permits nonfatal warning-and-JIT fallback.

## Install

```bash
npm install -D vite @purityjs/vite-plugin
```

## Setup

```ts
// vite.config.ts
import { purity } from "@purityjs/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [purity()],
});
```

This is the client-only setup. For an SSR client, use `purity({ hydratable: true })`; otherwise compiled templates do not adopt server DOM.

## What It Does

Your code:

```ts
html`<div @click=${handler}>${() => count()}</div>`;
```

Compiled output:

```js
const _e0 = document.createElement("div");
_e0.addEventListener("click", handler);
const _x0 = document.createTextNode("");
__watch(() => {
  _x0.data = String(count());
});
_e0.appendChild(_x0);
```

No runtime parsing. No `new Function()`. Direct DOM calls.

## Options

```ts
purity({
  strictAot: true, // fail compilation and reject retained client JIT code (default: true)
  hydratable: false, // opt in only for SSR clients or hydrated component libraries
  windowedEach: false, // opt in to viewport mounting for marked each() lists
  incrementalFilter: true, // refine supported searches on stable snapshots
  devtools: true, // opt-in reactive graph panel during vite dev only (default: false)
  include: [".ts", ".js", ".tsx", ".jsx"], // file extensions to transform (default)
});
```

The **Purity** button opens a searchable snapshot of state, computed and
effect nodes, including versions and source/observer connections. Close or
Escape stops polling and clears the snapshot. Production builds and preview
exclude the panel. See [Debugging Purity apps](https://github.com/KoalaFacts/Purity/blob/main/docs/debugging.md) for details.

## Remove constant bindings at build time

Client-only AOT folds literal text and ordinary display attributes by default.
For example, only the count needs a runtime binding in this template.

```ts
const view = () => html`<section class=${'card'}>
  <b>${() => 6 * 7}</b>
  <span>${() => count()}</span>
</section>`;
```

The compiler recognizes primitive literals and simple arithmetic, including
zero-argument arrow getters. It never runs application functions. Fully folded
templates need no slot array or watcher and still return independent elements.
URL checks, events, property bindings, form controls and parser-sensitive text
keep their runtime behavior. Server rendering and hydration keep their slots
and markers. The same folding runs before JS and Wasm dependency analysis.

For remaining client slots, the compiler can identify inline functions and
emit calls directly. Indexed selection attributes receive their initial
literal value once. Unknown values and object keys retain runtime checks.

For a simple element such as `<button>${() => count() * 2}</button>`,
the compiler can prove that the getter produces a primitive and update the
same text node directly. A client bundle using only these text slots can
omit the code for replacing nodes, arrays and fragments.

Strict client AOT also follows local `const` getters such as
`const read = () => count() * 2` and `compute(() => count() * 2)`. A private
`const count = state(0)` can use the same path for `${count}` and
`${() => count()}` when every write is known to produce a primitive, including
`count(n => n + 1)`. Exporting the state, passing it to another function or
binding it to a form keeps the general helper. An unrelated use of the same
name in the module can also prevent specialization. Type assertions alone
cannot prove a result. Hydration and runtime compilation keep their usual behavior.
Use matching releases of the plugin, compiler and core for generated helpers.

Strict client AOT also inserts a nested `html` template once when it is
passed directly as a child or returned by a simple local function such as
`` const badge = () => html`<b>${count}</b>` ``. The badge still updates when
`count` changes. Only the parent skips the extra getter check. Mutable or
unknown return values keep the general slot handling.

## Group updates by dependency

For views with independent reactive fields, opt into `purity({ execution: 'js' })`.
Use `hydratable: true` as well when adopting server HTML. Omitting `execution`
keeps ordinary bindings grouped under one watcher. Keyed selection works
independently of this option.

```ts
import { state } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

const price = state(10);
const quantity = state(2);
const label = state('Units');
const view = () => html`<p title=${label}>${label} ${() => price() * quantity()}</p>`;
```

The title and label share a watcher. Updating the quantity only recomputes
the product. Keep getters free of side effects since independent groups can
run at different times. The compiler groups adjacent reads within a template.
Signals still track runtime dependencies, including conditional reads.

### Select a row without scanning the list

The default `purity()` transform reuses the live index of `each()` and `list()`.
Use a stable, unique key and pure getters. Here are two alternatives.

```ts
import { each, list, state } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

const selected = state(1);
const rows = state([{ id: 1 }, { id: 2 }]);
const view = () =>
  each(
    rows,
    (item) => html`<li class=${() => selected() === item().id ? 'active' : ''}
      aria-selected=${() => selected() === item().id ? 'true' : 'false'} role="option"
    >${() => String(item().id)}</li>`,
    (row) => row.id,
  );

const simpleView = () =>
  list('li', rows, {
    key: (row) => row.id,
    text: (row) => String(row.id),
    class: (row) => selected() === row.id ? 'active' : '',
  });
```

Calling `selected(2)` updates the previous and next rows through one subscription
per list. With identity keys, omit the key function and compare `selected()`
with `item()` in `each()` or with `row` in `list()`. A standalone `list()`
needs no template import.

The same keyed selection optimization applies to `virtualEach` imported from
`@purityjs/core/virtual`. Only mounted rows participate in the lookup. A row
entering the viewport reads the current selection when it mounts.

The compiler checks direct `const` bindings to Purity `state`, strict equality
or inequality, the same key field, and literal alternatives. A single HTML
row root can combine `class`, `aria-selected`, `aria-pressed`, `aria-current`
and `.tabIndex`. The options form of `list()` supports a class choice.

For `each` and `virtualEach`, you can name the comparison and reuse it.

```ts
each(
  rows,
  (item) => {
    const isSelected = () => selected() === item().id;
    return html`<li class=${() => (isSelected() ? 'active' : '')}
      aria-current=${() => (isSelected() ? 'true' : 'false')}>
      ${() => String(item().id)}
    </li>`;
  },
  (row) => row.id,
);
```

The row can declare one `const` arrow before returning its template. You can
also declare `const isSelected = (row) => selected() === row.id` before
`each` and call `isSelected(item())`, or accept the key and call
`isSelected(item().id)`. The arrow must return the comparison directly.
Ambiguous bindings, arbitrary helpers, eager setup and custom elements
keep ordinary tracking.
Other reads of the selection still run normally. Updating the array still
reconciles the list. Use `purity({ keyedSelection: false })` to compare builds
or retain the previous behavior.

### Search and filter a stable snapshot

In a strict client build, `purity()` can narrow a previous search result
instead of visiting every record after each keystroke. You can write an
ordinary filter over a private search array without freezing the data.

```ts
import { compute, state } from '@purityjs/core';

const search = state('');
const records = Array.from(orders, (order) => ({
  order,
  text: order.name.toLowerCase(),
}));
const matches = compute(() => {
  const q = search().trim().toLowerCase();
  return records.filter((r) => r.text.includes(q)).map((r) => r.order);
});
```

The compiler can prove these records stay private because the filter is
the only use of `records` and the projection returns just an own data field.
`filter(...).length` also works. A private `Array.from` copy of strings can
be filtered directly with `word.includes(q)`. The compiler checks unknown
text types before caching. It can skip that check for string literals and
template strings, including their `trim()` and `toLowerCase()` results.

When you return the records themselves, freeze each record. If other
code also needs the array, freeze the array too. Mutable details such as
notes can live in a separate object.

```ts
import { compute, state } from '@purityjs/core';

const rows = Object.freeze(
  Array.from(orders, (order) =>
    Object.freeze({ order, service: order.service, text: order.name.toLowerCase() }),
  ),
);
const search = state('');
const service = state('');
const matches = compute(() => {
  const q = search().trim().toLowerCase();
  const tier = service();
  return q || tier
    ? rows.filter((row) => (!tier || row.service === tier) && row.text.includes(q))
    : rows;
});
```

The compiler recognizes these direct `Array.from` shapes in the same
module, with a substring test, a strict category comparison or
both. Read the inputs into local constants before the filter. Keep the
snapshot fields up to date by creating a new view when the source changes.
The transform assumes standard, unmodified JavaScript built-ins.

The first text search scans the rows without building groups. A category
filter first tries to narrow a cached result. When it needs the full array
it can group up to eight string categories for subsequent lookups.
Each computation retains up to eight recent results. A longer query can
scan fewer rows. Backspace can recover an earlier result, and category
changes can use a group directly. Each filtered result is a fresh array
in source order. Copying matches still costs time proportional to their
count, and unrelated queries can still visit the entire snapshot.

Exposed mutable arrays, row accessors, inline reactive reads inside the predicate,
SSR and hydration keep ordinary filtering. Small snapshots (under 64
rows) and queries over 256 UTF-16 code units use native filtering.
Use `purity({ incrementalFilter: false })` to disable this optimization.

#### Index on demand

Use `purity({ incrementalFilter: 'adaptive' })` for stable lists with
independent queries. The compiler keeps data generation unchanged and
chooses a strategy for each eligible client filter. The default `true`
continues to use the original refinement helper.

For strict equality on a record field, use an ordinary local query.

```ts
const rows = Object.freeze(
  Array.from({ length: 10_000 }, (_, i) => Object.freeze({ id: 50000 - i })),
);
const matches = compute(() => {
  const id = selectedId();
  return rows.filter((row) => row.id === id);
});
```

Here the compiler derives the position from the mapper index. It checks
at most one record even on the first search. This requires a proven
position or safe integer offset captured before any other mapper work.
The same plan handles a string key such as `` `sku-${50000 - i}` ``
with one numeric interpolation and fixed text on either side. The
compiler uses the prefix and suffix lengths to locate a candidate, then
checks the complete key with `===`. For example, `sku-050000` cannot
match `sku-50000`. A following `.length` or `.map(row => row.id)`
can return the count or field directly without an intermediate array.

For other eligible strict equality filters on at least 64 rows, the first
scan checks key type and ordering while collecting matches. Sorted
numbers and strings support binary search for both ends of a matching
range, including duplicates in either sort direction, with no index
buffer. Unordered strings can form up to eight groups on a later scan of
at most 32,768 rows. Mixed or unsuitable data keeps scanning.

For substring searches, the compiler emits one shared helper per module.
When all its callers use the same proven string field and optional
category, the helper reads those fields directly. Text-only plans omit
category state. For a common
literal `Array.from({ length: 10_000 }, ...)` size, the compiler also
precomputes the block count and removes row count checks.

When every caller of that helper reads only `.length` or maps a direct
field such as `.map(row => row.item)`, the compiler inlines the test
in the search loop. Without a category or an active index scan, an
empty query reuses the snapshot and an all-match query reuses the
current candidate rows. The first miss triggers a copy of the matching
prefix so later queries can still narrow the result. A mapped array
remains fresh and safe to edit. If a caller returns whole rows, the
helper keeps private copies and selects the category test once per query.

Dynamic sizes retain their bounds checks. Mixed field shapes share the
general helper. An unrestricted first scan can validate unknown string
fields as it goes. A custom `includes` receiver disables caching. A
category that would skip rows still requires prior validation. The first
substring search can still visit every row.

Each computation watches its last eight cached results on a stable
snapshot of 4,096 through 32,768 rows. An independent text lookup must
use at least three UTF-16 code units, have no category and neither extend
nor shorten a cached term by substring. After three such searches each
match at most one eighth of the rows, the next independent lookup
samples 16 rows to estimate how many candidates each bitmap would admit.
This measures demand in recent searches, without a
timer. Idle pages, ordinary typing and exact cache hits need no bitmap.

| Layout                       | Words per 32 rows | Buffer for 10,000 rows |
| ---------------------------- | ----------------: | ---------------------: |
| Digits and one shared bucket |                11 |               13,772 B |
| Digits and 17 shared buckets |                27 |               33,804 B |
| Hashed UTF-16 code units     |                32 |               40,064 B |

The selector balances sampled candidate counts against buffer size. It
skips allocation if every layout admits at least 75% of sampled pairs.
Sampling never rules out a row. Every candidate passes through the
original predicate, including single characters and partial blocks.

While that threshold holds, each independent lookup indexes up to 512
more rows during its scan. Indexed candidates come first, followed by
the remaining rows in source order. There is no separate indexing pass.
The first allocation covers the selected layout's full capacity.
If an indexed string exceeds 128 code units or the masks admit at
least 75% of the indexed prefix on three consecutive independent lookups,
the computation releases the buffer and stops building. Normal refinement
continues. Ineligible predicates, SSR and hydration retain their existing
behavior. See the [order demo measurements](../../examples/dashboard/README.md#adaptive-search-index)
for startup, typing, independent lookups and script size.

#### Index generated search data

For known high demand from the first lookup on a generated snapshot, enable
`purity({ incrementalFilter: 'indexed' })`. The compiler can then build a
character index while generating the rows. Keep the default `true` for a
page where startup matters more or most searches refine the previous one.
Indexing spends extra time and memory during generation even if nobody
searches. The [order demo measurements](../../examples/dashboard/README.md#generated-search-index)
show both workloads.

```ts
const rows = Array.from({ length: 10_000 }, (_, i) => `order-${i}`);
const matches = compute(() => {
  const q = search();
  return rows.filter((word) => word.includes(q));
});
```

The existing snapshot and predicate checks still apply. Fusion requires
a fixed `Array.from({ length: N }, mapper)` with a literal integer from
4,096 through 32,768, an arrow mapper and a proven string result or field.
The length must be the only property. Directly exported declarations,
unknown iterables and overlapping template rewrites keep ordinary generation.
As with the default search transform, this assumes unmodified built-ins.
Each snapshot gets at most one private index. If any indexed string exceeds
128 UTF-16 code units, generation drops the buffer and keeps producing rows.

Each block of 32 rows uses 37 unsigned 32-bit words. Lowercase ASCII letters
and digits have one word each. Other code units share a word. A single
dedicated character without a category gives exact matches directly.
For other searches the compiler intersects masks for up to six code units
and runs the original predicate on candidates in source order. A narrower
cached result can take precedence. Checking blocks still scales with the
number of rows, and common characters or collisions can admit every row.
SSR, hydration and non-strict builds use the original filter.

### Mount rows on demand

For long, scrollable lists, enable `purity({ windowedEach: true })` in Vite
and mark the container with `data-purity-window`. Both are required. The
same template renders every row with the default plugin settings.

```ts
import { each, mount, state } from '@purityjs/core';
import { html } from '@purityjs/core/jit';

const rows = state(Array.from({ length: 10_000 }, (_, id) => ({ id })));
const app = mount(
  () => html`<div data-purity-window style="height:320px;overflow:auto">
    ${each(rows, (item) => html`<div style="height:32px">${() => String(item().id)}</div>`, (row) => row.id)}
  </div>`,
  document.getElementById('app')!,
);
// Call app.unmount() when the view is removed.
```

The strict client compiler imports the window renderer from
`@purityjs/core/virtual` only for eligible calls. Use a named `each` import, a direct inline arrow
returning one `html` element (optionally after the local comparison above)
and a stable, unique key such as `row => row.id`
or `row => row`. The call must be the sole child of the marked container.
Supported pairs are `div/div`, `ul/li` and `tbody/tr`. For a table, put the
scrollport around the table and the marker on `tbody`. Keyed selection works
independently. Unmarked or unsupported calls, SSR, hydration and builds with
`strictAot: false` keep ordinary `each`.

Use a bounded vertical scrollport and measurable rows inside a mounted view.
The runtime adds two spacers and disposes rows outside the buffered viewport.
Keep durable state in your data. A row can mount again with a new DOM node.
Use full rendering when browser search, printing, assistive technology,
keyboard focus or native forms need every row to stay present. Indexing keys
visits the entire array on replacement unless the compiler can prove
uniqueness or you supply a fixed-row contract.

#### Let the compiler infer the initial window

The same template can skip the full key scan without a row-height attribute.
For example, use this declaration when the list structure is immutable.

```ts
const rows = Object.freeze(Array.from({ length: 10_000 }, (_, id) => Object.freeze({ id })));
```

The compiler recognizes a frozen, dense `Array.from` with a literal length
and fresh records. Object identity is unique even if fields can change.
A field key needs a frozen record and a first field derived directly from
the index, such as `id` or `id: 50000 - i`. A `compute` can return a frozen
`filter` result or switch between that subset and its original snapshot.
Use standard collection built-ins. Unknown sources and keys retain the
duplicate check.

When the inferred window moves by one row without changing its length or
source, the compiler emits a shared helper for that module. It reads the
entering key, creates one row and disposes the outgoing row. The overlapping
rows keep their DOM, source positions and subscriptions. The helper overwrites
one slot each in the row and key arrays and advances a shared ring index.
Measurement follows DOM order across the wrap. For rows with reactive
scopes, source changes, range resizing and larger jumps restore that order
before normal keyed reconciliation.
Each entering row gets a fresh DOM node.
Explicit height hints alone do not prove that keys are safe to skip.

In inferred client windows a key always identifies the same record.
When every use of `item` is a direct `item()` read, the compiler passes the
record itself and skips its signal. It also skips the position accessor
when the row never uses it. Passing `item` to another function preserves
the accessor. The ordinary client backend can fold expression getters
into the existing watch in the row and its containing template. Nested
signals and current positions still update, and click handlers still run
on click. Explicit JS and Wasm execution plans keep their own bindings.

For an inferred client window, the compiler can also skip the row watch
entirely. For example, `${() => item().id}` can fill a text node directly
when the row comes from a frozen record with a proven numeric ID. Every
remaining binding must read a known primitive field from that record,
optionally through the built-in `String`. Only text and simple display
attributes such as `title` and `data-id` qualify. Parsed table rows keep
their shared DOM prototype.

If the renderer directly returns a single ordinary display element and
every slot is proven safe, the compiler uses that element as the row.
Literal rows and rows whose bindings fold to constants also qualify.
These rows need no reactive scope, wrapper object or single-node array.
The window keeps the keys and sizes separately and leaves the DOM free of
framework metadata. Filtering preserves source order, so the generated
update can leave surviving elements in place. It creates all incoming
elements before removing any old ones. The containing host owns the rows
on unmount.

An immediate expression such as `${setup(item().id)}` might register
cleanup even if it needs no watch. Such rows keep their owner, as do
custom elements and rows with events or live state. The optimization
assumes standard DOM methods and opts out when the compiler sees
potential replacements in the module.

One unproven read keeps the shared watch. This includes mutable fields,
nested signals, custom conversions and reactive positions. Event handlers,
form bindings, URL attributes, SSR and hydration keep their existing paths.
As with `Array.from` and `Object.freeze`, the proof assumes standard
intrinsics. The compiler opts out if it sees a replacement for `String`
or cannot rule one out through a computed global access in the module.

For the initial range, give the row a single inline `height:32px` or use a
static class with a matching pixel height in the imported stylesheet below.
For a zero-spacing table with one static header, use `tbody td { height: 60px }`.
The compiler also needs a known scrollport. The 320 px example starts
with ten visible rows and eight buffered rows. The browser still observes
the mounted rows so changes to fonts, content and styles can correct the
estimate. Only the leading window can recalibrate the overall stride.
Taller blocks encountered after a jump correct the measured rows locally.
Offscreen heights remain estimates until measured.

Uniform inferred rows use arithmetic, including after a uniform change to
a fractional height. The first uneven row activates a height index in the
same update. This allocates one 64-bit slot per row plus a sentinel and
updates only the affected offsets without scanning the source. Replacing
or filtering a snapshot with outstanding exceptions can still require a
full pass. Once all known exceptions return to the estimated stride, the
runtime releases the index. The correction code ships with the inferred
renderer so it works without a second request.

When measured row boxes and the uniform stride match, browsers with
`ResizeObserver` can scroll an inferred window without reading each row
rectangle again. One observer watches the container and mounted row border
boxes. A fixed container can hide local changes, including two rows that
grow and shrink by equal amounts. Retained rows keep their subscriptions.
After filtering, Purity registers new rows at the next measurement so
intermediate results can be discarded without subscribing. During uniform
scrolling, newly mounted rows are observed immediately. Purity checks the
trailing spacer against the last measured list origin and current scroll
position. An unexpected position, changed row height or container resize
triggers a fresh measurement from the leading spacer. Rows with extra
spacing keep full measurement. Without an observer, scrolling still measures the
mounted rows. Keep rows in normal vertical flow. Changes to positioning
alone that preserve every box size and the total extent can go undetected.

#### Skip the initial key scan for fixed rows

When every row in the example above always occupies 32 CSS pixels, add
`data-purity-row-height="32"` beside `data-purity-window`. This declares the
distance between consecutive row tops. Set the actual height with CSS.
Keep margins, gaps and table border spacing at zero. Use dense arrays,
publish replacements on structural changes and supply pure, stable keys
that are unique across the entire array.

The compiler can then omit the height index and per-row measurements.
Only the visible and buffered slice needs keys when scrolling. Offscreen
duplicates cannot be detected without a full scan. Omit the height when
content can wrap or expand, or when global duplicate handling matters.
Dynamic, repeated or invalid heights use measured windowing.
The accepted form is a static integer from 1 to 99999 without units or
leading zeros. A height alone never enables windowing.

#### Avoid a second layout on first mount

For a fixed window on a `div` or `ul`, the compiler recognizes a static
inline style with just a positive integer pixel height and `overflow` or
`overflow-y` set to `auto` or `scroll`. With `height:320px;overflow:auto`
and a 32 px stride, it emits ten visible rows. The renderer adds eight
buffer rows. All 18 can stay mounted after the first measurement.

In production builds you can put those constraints in a normal stylesheet.
Import one local file alongside the template, using `import './rows.css'`.
For example, `.rows { height: 320px; overflow: auto }` on a marked
`<div class="rows" data-purity-window data-purity-row-height="32">`
produces the same ten-row constant. Only declare the fixed stride when
you can also guarantee the data and geometry constraints above.

The [orders demo](../../examples/dashboard/src/orders/desk.css) uses
`max-height`, viewport units, `clamp()` and width and height media queries.
The compiler estimates the initial range from the viewport and subtracts
the height of a single static header row in a zero-spacing table. Only
the arithmetic reaches the browser. CSS remains responsible for layout.

The analysis accepts a single static class and a small subset of height
rules. Multiple imports, nested rules, variable lengths and conflicting
declarations on the class can fall back to measurement. Development,
SSR and hydration skip this analysis. Other stylesheets, transforms,
fonts and mobile browser controls may change the actual dimensions, so
the attached window always checks the result.

For custom layouts, `data-purity-window-height` takes priority. It names
a CSS custom property on `:root`. Register it as a `<length>` resolving to
the **available height for rows**, subtracting any header in the scrollport.

```html
<tbody data-purity-window data-purity-row-height="60" data-purity-window-height="--orders-body">
  ${each(orders, renderRow, order => order.id)}
</tbody>
```

Only this explicit form reads the root style at startup. Use a static
property name such as `--orders-body`. Missing or unresolved lengths keep
the provisional window. An estimate can reduce the number of rows created
before attachment, so offscreen render callbacks may never run. The first
measurement still corrects for overrides, restored scrolling and offsets.
Measured windows, hydration and server rendering ignore these hints.

### Choose an arithmetic backend

`purity({ execution: 'wasm' })` adds an experimental WebAssembly backend
for arithmetic getters such as the product above. It handles one or two
direct zero-argument reads with finite numeric constants and `+`, `-`, `*`
or `/` where read and coercion order can be preserved. Each distinct program
in a module initializes on its first numeric call. Other values, unsupported
expressions and unavailable WebAssembly use JavaScript. If compilation is
blocked, the kernel stays on JS. Prefer `'js'` where policy disallows WebAssembly.
Server rendering, events, DOM operations and subscription tracking stay in JS.

Measure update work, mounted heap and bundle size with your application.
See [the production browser checks](https://github.com/KoalaFacts/Purity/blob/main/docs/plans/targeted-execution.md)
for the tradeoffs in the example fixtures.

## Strict AOT builds

Strict AOT is the default; the explicit form is:

```ts
export default defineConfig({
  plugins: [purity({ strictAot: true })],
});
```

With `strictAot: true`, a module syntax error or a template parse/code-generation
failure stops transformation with the source filename, line and column, plus the
underlying error and a repair hint. This includes nested templates. Explicit
`strictAot: false` permits warning-and-JIT fallback for nonfatal errors;
unsupported or unsafe bindings remain fatal in either mode.

During `vite build`, strict AOT also checks every emitted **client** JavaScript
chunk. It examines the bundler's rendered module code after tree shaking and
rejects Purity's retained runtime `Function` compilation. Package ownership is
checked using `@purityjs/core` and `@purityjs/ssr` package manifests, so this covers both source
modules and bundled distribution/shared chunks, including linked packages. The
check catches an aliased JIT tag such as `import { html as template }` and source
skipped by your `include` filter. A JIT import removed by tree shaking does not
fail the build. Application strings, comments, or an unrelated application
`Function` constructor do not fail this check.

When `@purityjs/core/jit` or `@purityjs/ssr` is external, its body is unavailable to the bundler.
Strict AOT checks the emitted imports instead: retained `html`/`makeDeferred`
imports or re-exports, namespace/default imports, dynamic imports (including
static backtick template-literal specifiers emitted by minifiers), export-all,
and CommonJS `require` calls fail. Remapped ES import paths are tracked. IIFE
output is checked using its emitted external namespace arguments and retained
compiler references, including escaped namespaces. Explicit `output.globals`
settings are preserved. For IIFE chunks retaining a compiler-bearing external
package and an emitted namespace binding, strict mode requires an explicit
`output.globals` mapping so that binding can be verified. Without one, the build
fails with a “cannot verify external binding” diagnostic: configure the mapping
or bundle the package. This check does not depend on warnings being enabled and
never changes global names. Dead imports with no retained namespace binding
pass. ES, CommonJS, UMD, and IIFE library outputs are
covered by the build regressions (including `npm run test:browser:strict-aot-csp`
across installed lazy-route/island tarballs under restrictive CSP). A side-effect-only ES import or a named
hydration-helper import is not itself evidence of a JIT call. For namespace,
dynamic, and CommonJS imports this is deliberately conservative; use named
imports from `@purityjs/core/runtime` for compiler-free runtime helpers.

For an IIFE library that externalizes an SSR helper, for example, keep the
consumer's actual global name explicit:

```ts
build: {
  lib: { entry: 'src/library.ts', name: 'MyLibrary', formats: ['iife'] },
  rolldownOptions: {
    external: ['@purityjs/ssr'],
    output: { globals: { '@purityjs/ssr': 'puritySSR' } },
  },
}
```

This allows a retained helper such as `renderToString` while a retained `html`
compiler reference still fails. Use `rollupOptions` for Vite versions backed by
Rollup.

To fix a failure:

1. Follow the template diagnostic and correct invalid markup, unsupported
   bindings, or module syntax.
2. Use the named `html` tag from `@purityjs/core/jit` so the plugin recognizes it,
   and include the source file's extension in the `include` option. Raw container
   files need their framework plugin to expose a JavaScript/TypeScript script
   submodule.
3. Remove client calls to JIT `html`/`makeDeferred`, including calls in dependencies
   that were not compiled. Import precompiled runtime helpers from
   `@purityjs/core/runtime`. An output failure reports the chunk and the retained
   Purity module (or external JIT package).

**Server and development behavior:** strict template transformation also applies
in SSR and development, so a compilation failure still stops transformation.
The final client-output check runs only for build output; it does not inspect or
ban Vite's development dependency graph. SSR output is exempt, allowing the
server renderer to retain its legitimate parser/code-generator support. The
option enforces this Purity JIT boundary; it is not a universal CSP or security
audit of application code, other libraries, or code loaded outside the bundle.

For `ssr.target: 'webworker'`, the plugin adds the `purity-server` export
condition so server rendering uses SSR-capable packages even when Vite also
enables the `browser` condition. Existing custom conditions are preserved.
If externalized packages are loaded by a Node process with a `browser`
condition, start that process with `--conditions=purity-server` as well.

## How It Works

1. Finds `html` tagged template literals in your source
2. Extracts template strings and expression positions
3. Parses into AST using `@purityjs/compiler`
4. Generates optimized JS using `@purityjs/compiler`
5. Replaces the `html`...`` call with the compiled output
6. Removes `html` from imports (dead code eliminated)
7. Calls client create factories with the shared `watch` implementation by default; only `hydratable: true` emits hydration walkers and the mode-selecting runtime helper

The plugin only transforms user code — framework internals are skipped.

## License

[Apache-2.0](./LICENSE) starting with 0.5.0. Releases
through 0.4.0 remain MIT; their copyright and permission notice is retained in
[LICENSES/Purity-MIT.txt](./LICENSES/Purity-MIT.txt). Third-party components retain
their own licenses.
