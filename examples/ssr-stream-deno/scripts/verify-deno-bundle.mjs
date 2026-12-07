// Verify the built Deno server bundle without requiring the deno binary:
// checks entry emission, Deno.serve wiring, and absence of node: module imports.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const exampleRoot = resolve(import.meta.dirname, '..');
const distDir = join(exampleRoot, 'dist');

async function collectJsFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectJsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(full);
    }
  }
  return files;
}

const jsFiles = await collectJsFiles(distDir);
assert.ok(jsFiles.length > 0, 'Expected built Deno JS files under dist/');
const entryPath = join(distDir, 'serve.js');
assert.ok(jsFiles.includes(entryPath), 'Expected dist/serve.js entry');
const entrySource = await readFile(entryPath, 'utf8');
assert.match(entrySource, /Deno\.serve/, 'Expected Deno.serve in dist/serve.js');

for (const file of jsFiles) {
  const source = await readFile(file, 'utf8');
  assert.doesNotMatch(
    source,
    /from\s*['"]node:|import\s*\(\s*['"]node:/,
    `Deno bundle ${file} must not import node: modules`,
  );
}

console.log(
  `Deno bundle compat (${jsFiles.length} JS files, 0 node: imports, Deno.serve present) passed`,
);
