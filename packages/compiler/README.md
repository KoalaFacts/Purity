# @purityjs/compiler

Purity's template parser, AST types, and code generators. Application code
normally uses `@purityjs/vite-plugin` for ahead-of-time compilation or
`@purityjs/core/jit` for runtime compilation.

## Install

```bash
npm install @purityjs/compiler
```

## Usage

```ts
import { parse, generate, generateSSR } from '@purityjs/compiler';

const ast = parse(['<p>', '</p>']);
const clientSource = generate(ast);
const serverSource = generateSSR(ast);
```

`parse` takes the static strings of a template literal. Positions between
strings represent expressions. The generators return JavaScript source by default.

## Build tool integration

`generateLinked`, `generateHydrateLinked` and `generateSSR` accept
`{ metadata: true }` to return `code` and a set of required `helpers`.
The two client generators also report whether the factory needs `watch`.
Use `countHydrationSlots(ast)` to count the expression ranges a hydration
walker visits before choosing whether to share a slot helper across templates.
The Vite plugin uses these results at build time. The compiler supplies the
same marker traversal for inline and shared hydration. A client-only factory
can request `tx` (`writeText` from `@purityjs/core/csr-runtime`) when a getter
is known to produce only primitive text. Other slots can still require `sw`
(`swapSlot`) in the same factory.

In a client-only factory, set a child slot's `getters` entry to `false`
only if its value is known to be non-callable. This emits a single `sw`
write during setup. Leave an uncertain entry `undefined` so a getter
returned at runtime still subscribes to its dependencies.

Both linked client generators accept `bindingGroups` with `metadata: true`.
Pass the same array of numeric IDs, indexed by interpolation, to creation and
hydration. For example, `[1, 1, 2]` groups the first two reactive bindings
and isolates the third. Only adjacent runs merge, so `[1, 2, 1]` preserves
the initial read order. IDs stay in the build tool. Omit the array to keep
the default shared watcher.

See the [entry point and migration guide](https://github.com/KoalaFacts/Purity/blob/main/docs/core-entry-points.md) for the full package map.

## License

Apache-2.0. Earlier Purity releases through 0.4.0 were MIT; see the
[license and notices](https://github.com/KoalaFacts/Purity/blob/main/LICENSE).
