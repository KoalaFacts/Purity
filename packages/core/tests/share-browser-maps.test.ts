// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { expect, it } from 'vite-plus/test';
import { shareBrowserMaps } from '../share-browser-maps.ts';

it('shares exact browser maps and keeps local maps for distinct or stale outputs', async () => {
  // Resolve temporary directory aliases the same way Vite resolves its root.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'purity-maps-')));
  try {
    mkdirSync(join(root, 'src'));
    const input = join(root, 'src', 'feature.ts');
    writeFileSync(input, 'export const value = 1;');
    const run = async (outDir: string) => {
      const result = await build({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [shareBrowserMaps(root)],
        build: {
          lib: { entry: input, formats: ['es'], fileName: () => 'feature/index.js' },
          outDir,
          sourcemap: true,
          write: outDir === 'dist',
          rolldownOptions: { output: { sourcemapExcludeSources: true } },
        },
      });
      const [output] = Array.isArray(result) ? result : [result];
      if (!('output' in output)) throw Error('Expected a single build');
      const [chunk] = output.output;
      if (chunk.type !== 'chunk') throw Error('Expected an entry chunk');
      return { code: chunk.code, localMap: output.output.some((v) => v.fileName.endsWith('.map')) };
    };
    const original = await run('dist');
    const map = join(root, 'dist', 'feature', 'index.js.map');
    const saved = JSON.parse(readFileSync(map, 'utf8'));
    expect(await run('dist/browser')).toEqual({
      code: original.code.replace(
        'sourceMappingURL=index.js.map',
        'sourceMappingURL=../../feature/index.js.map',
      ),
      localMap: false,
    });
    expect(await run('elsewhere')).toEqual(original);
    writeFileSync(map, JSON.stringify({ ...saved, mappings: 'AAAA' }));
    expect(await run('dist/browser')).toEqual(original);
    writeFileSync(map, JSON.stringify({ ...saved, sources: ['../../src/other.ts'] }));
    expect(await run('dist/browser')).toEqual(original);
    writeFileSync(map, JSON.stringify(saved));
    // A different generated column layout must retain its own mappings.
    writeFileSync(input, 'export function other(a: number) { return a * 2; }');
    expect((await run('dist/browser')).localMap).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
