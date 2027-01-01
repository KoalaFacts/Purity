import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';
import * as compilerPackage from '@purityjs/compiler';
import * as signalsPackage from '@purityjs/signals';
import { workspaceAliases } from '../../../scripts/workspace-aliases.ts';
import { batch, compute, state, watch } from '../src/index.ts';

// CQ-06: core's suite must exercise sibling packages' source, not a previous
// `dist` build, so an edit to codegen.ts is tested by `npm test -w packages/core`.
describe('core tests resolve sibling packages to source', () => {
  function loadSource(pkg: 'compiler' | 'signals') {
    const [entry] = workspaceAliases(`@purityjs/${pkg}`);
    const url = pathToFileURL(entry.replacement).href;
    expect(url).toMatch(`/packages/${pkg}/src/index.ts`);
    return import(/* @vite-ignore */ url);
  }

  it('resolves @purityjs/compiler to packages/compiler/src', async () => {
    const compilerSource = await loadSource('compiler');
    expect(compilerPackage.generate).toBe(compilerSource.generate);
    expect(compilerPackage.parse).toBe(compilerSource.parse);
  });

  it('resolves @purityjs/signals to packages/signals/src', async () => {
    const signalsSource = await loadSource('signals');
    expect(signalsPackage.state).toBe(signalsSource.state);
  });
});

// CQ-07: the signal graph's own suite lives in packages/signals/tests; core only
// pins that its public entry re-exports the same functions.
describe('core re-exports the signals primitives', () => {
  it('exposes the @purityjs/signals implementations unchanged', () => {
    expect(state).toBe(signalsPackage.state);
    expect(compute).toBe(signalsPackage.compute);
    expect(watch).toBe(signalsPackage.watch);
    expect(batch).toBe(signalsPackage.batch);
  });
});
