import { readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import type { Plugin } from 'vite';

// Compare the entire map including the generated filename, names and VLQs.
// Local sources have one extra relative segment in the browser build.
function normalizedMap(source: string | Uint8Array, path: string) {
  const map = JSON.parse(typeof source === 'string' ? source : Buffer.from(source).toString());
  if (map.version !== 3 || map.sourceRoot || !Array.isArray(map.sources)) return;
  map.sources = map.sources.map((file: string) => resolve(dirname(path), file));
  return JSON.stringify(map);
}

// The normal build emits both formats before the browser build. Import hashes
// can differ even when every generated position maps to the same source.
// Only share the map. The executable modules stay in their own graphs.
export function shareBrowserMaps(packageDir: string): Plugin {
  const dist = resolve(packageDir, 'dist');
  const browser = resolve(dist, 'browser');
  return {
    name: 'purity-share-browser-maps',
    apply: 'build',
    generateBundle(options, bundle) {
      if (this.meta.watchMode || !options.dir || resolve(options.dir) !== browser) return;
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue;
        const file = chunk.fileName;
        const map = file + '.map';
        const asset = bundle[map];
        if (asset?.type !== 'asset') continue;
        const url = posix.basename(map);
        if (!chunk.code.endsWith('\n//# sourceMappingURL=' + url)) continue;

        const original = resolve(dist, file);
        let expected: string | undefined;
        try {
          expected = normalizedMap(readFileSync(original + '.map'), original);
        } catch {
          // A standalone browser build may have missing or stale base files.
          continue;
        }
        if (!expected || expected !== normalizedMap(asset.source, resolve(browser, file))) continue;

        const shared = posix.relative(posix.dirname('browser/' + file), map);
        chunk.code = chunk.code.slice(0, -url.length) + shared;
        delete bundle[map];
      }
    },
  };
}
