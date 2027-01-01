import { globSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const sourceEntries = new Map<string, string>();
const scripts = import.meta.dirname;
const testPaths = JSON.parse(
  readFileSync(resolve(scripts, 'tsconfig.workspace-tests.json'), 'utf8'),
).compilerOptions.paths as Record<string, string[]>;
const packages = resolve(scripts, '../packages');
for (const file of globSync('*/package.json', { cwd: packages })) {
  const manifest = JSON.parse(readFileSync(resolve(packages, file), 'utf8'));
  for (const subpath of Object.keys(manifest.exports ?? {})) {
    const source = manifest.exports[subpath].development?.default;
    if (source?.startsWith('./src/'))
      sourceEntries.set(manifest.name + subpath.slice(1), resolve(packages, dirname(file), source));
  }
}

// Read the same source entries as the public development condition. Resolve
// exact specifiers so a root alias never swallows a subpath such as core/jit.
function alias(name: string, replacement?: string) {
  if (!replacement) throw new Error('Missing workspace source entry for ' + name);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { find: new RegExp('^' + escaped + '$'), replacement };
}

export function workspaceAliases(...names: string[]) {
  return (names.length ? names : [...sourceEntries.keys()]).map((name) =>
    alias(name, sourceEntries.get(name)),
  );
}

// Keep the private helpers out of application builds and public export maps.
export function workspaceTestAliases() {
  return [
    ...workspaceAliases(),
    ...Object.entries(testPaths).map(([name, [path]]) => alias(name, resolve(scripts, path))),
  ];
}
