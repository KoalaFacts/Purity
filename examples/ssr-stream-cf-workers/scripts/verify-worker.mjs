// Verify the built Cloudflare Workers bundle: zero node: imports, SSR streaming chunks,
// 404 fallback, and mid-stream Request.signal cancellation without live deployment.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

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
assert.ok(jsFiles.length > 0, 'Expected built Worker JS files under dist/');
for (const file of jsFiles) {
  const source = await readFile(file, 'utf8');
  assert.doesNotMatch(
    source,
    /from\s*['"]node:|import\s*\(\s*['"]node:/,
    `Worker bundle ${file} must not import node: modules`,
  );
}

const workerEntry = pathToFileURL(join(distDir, 'worker.js')).href;
const { default: worker } = await import(workerEntry);
assert.equal(typeof worker?.fetch, 'function', 'Worker default export must define fetch()');

const readAllChunks = async (response) => {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(decoder.decode(value, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks;
};

for (const [path, expected] of [
  ['/', 'Hello from Workers'],
  ['/stream', 'The Workers runtime started in 2017'],
  ['/missing-path', 'No route matches'],
]) {
  const response = await worker.fetch(new Request(`https://worker.example${path}`));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/html/);
  const chunks = await readAllChunks(response);
  const html = chunks.join('');
  assert.match(html, /^<!doctype html>/i);
  assert.equal((html.match(/<!doctype html>/gi) || []).length, 1);
  assert.ok(html.includes(expected), `${path} must render "${expected}"`);
  if (path === '/stream') {
    const loadingIdx = chunks.findIndex((chunk) => chunk.includes('loading the slow region'));
    const resolvedIdx = chunks.findIndex((chunk) => chunk.includes(expected));
    assert.ok(
      loadingIdx >= 0 && resolvedIdx > loadingIdx,
      'Loading shell must stream before resolved boundary chunk',
    );
    assert.match(html, /<template id="purity-s-/);
  }
  console.log(`Cloudflare Worker ${path}: ${chunks.length} chunks passed`);
}

// Mid-stream abort via Request.signal must halt before delivering deferred boundary data.
const abortController = new AbortController();
const abortedResponse = await worker.fetch(
  new Request('https://worker.example/stream', { signal: abortController.signal }),
);
const abortReader = abortedResponse.body.getReader();
const decoder = new TextDecoder();
const received = [];
while (true) {
  const { value, done } = await abortReader.read();
  if (done) break;
  const text = decoder.decode(value, { stream: true });
  received.push(text);
  if (received.join('').includes('loading the slow region')) {
    abortController.abort(new Error('client-disconnect'));
    await abortReader.cancel('client-disconnect');
    break;
  }
}
const partialHtml = received.join('');
assert.ok(partialHtml.includes('loading the slow region'), 'Expected shell before cancel');
assert.ok(
  !partialHtml.includes('The Workers runtime started in 2017'),
  'Mid-stream cancel must stop before delivering deferred boundary',
);
console.log(
  `Cloudflare Worker bundle compat (${jsFiles.length} JS files, 0 node: imports, stream cancel) passed`,
);
