import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { build, type Plugin } from 'vite';
import { parseSync } from 'oxc-parser';
import { purity } from '../../packages/vite-plugin/dist/index.js';

interface Sizes {
  rawBytes: number;
  gzipBytes: number;
  brotliBytes: number;
}
interface Measurement extends Sizes {
  profile: string;
  compilation: 'jit' | 'hydrate' | 'client';
  functionConstructorCalls: number;
  chunks: Array<Sizes & { file: string }>;
}

const root = resolve(import.meta.dirname, '../..');
const scenarios = [
  { name: 'counter', entry: 'counter.ts', templates: ['counter.ts'] },
  { name: 'counter-client', entry: 'counter-client.ts', templates: ['counter-client.ts'] },
  { name: 'controls', entry: 'controls.ts', templates: ['controls-view.ts'] },
  { name: 'form', entry: 'form.ts', templates: ['form.ts'] },
  { name: 'hydration', entry: 'hydration.ts', templates: ['controls-view.ts'] },
  { name: 'resource', entry: 'resource.ts', templates: ['resource.ts'] },
];
const outputDir = join(root, 'benchmark/dist/bundle-size');
const measureOnly = process.argv.includes('--measure-only');
const verify = process.argv.includes('--verify');
assert(
  process.argv.slice(2).every((arg) => arg === '--measure-only' || arg === '--verify'),
  'Unknown argument',
);
const payloads = new Map<string, string>();
assert(
  !/conditions(?:=|\s+)[^ ]*development/.test(
    [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' '),
  ),
  'Run without the development export condition; measure built packages',
);

// Exercise published entry boundaries in both module formats. A duplicated
// reactive graph can look correct in size reports but lose subscriptions.
const require = createRequire(import.meta.url);
for (const load of [(id: string) => import(id), (id: string) => Promise.resolve(require(id))]) {
  const core = await load('@purityjs/core');
  const signals = await load('@purityjs/platform/signals');
  const value = signals.localSignal('bundle-entry-proof', 0);
  const seen: number[] = [];
  const stop = core.watch(() => {
    seen.push(value());
  });
  value(1);
  await Promise.resolve();
  stop();
  value(2);
  await Promise.resolve();
  assert.deepEqual(seen, [0, 1], 'Feature entries must share reactivity and disposal');
}

function sizes(source: string): Sizes {
  const bytes = Buffer.from(source);
  return {
    rawBytes: bytes.length,
    gzipBytes: gzipSync(bytes, { level: 9 }).length,
    brotliBytes: brotliCompressSync(bytes, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    }).length,
  };
}

function functionConstructorCalls(file: string, code: string): number {
  const result = parseSync(file, code, { sourceType: 'module' });
  assert.equal(result.errors.length, 0, 'Cannot inspect production JavaScript');
  const pending: unknown[] = [result.program];
  let calls = 0;
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    const node = value as Record<string, unknown>;
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const callee = node.callee as Record<string, unknown>;
      if (callee.type === 'Identifier' && callee.name === 'Function') calls++;
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) pending.push(...child);
      else if (child && typeof child === 'object') pending.push(child);
    }
  }
  return calls;
}

async function measure(
  scenario: (typeof scenarios)[number],
  aot: boolean,
  clientOnly = false,
): Promise<Measurement> {
  const templates = new Set(scenario.templates.map((file) => join(import.meta.dirname, file)));
  const seen = new Set<string>();
  const inspectTransform: Plugin = {
    name: 'purity-bundle-size-transform-proof',
    enforce: 'post',
    transform(code, id) {
      const file = resolve(id.split('?')[0]);
      if (!templates.has(file)) return;
      seen.add(file);
      assert.equal(code.includes('__purity_tpl_'), aot, 'Unexpected fixture compilation path');
      assert.equal(/html`/.test(code), !aot, 'Unexpected runtime template path');
    },
  };
  const result = await build({
    root,
    configFile: false,
    mode: 'production',
    logLevel: 'error',
    resolve: { conditions: ['module', 'browser', 'production'] },
    plugins: [
      ...(aot ? [purity({ strictAot: true, hydratable: !clientOnly })] : []),
      inspectTransform,
    ],
    build: {
      write: false,
      target: 'es2022',
      minify: true,
      sourcemap: false,
      modulePreload: false,
      rollupOptions: {
        input: join(import.meta.dirname, scenario.entry),
        output: { entryFileNames: 'entry.js' },
      },
    },
  });
  assert.equal(
    seen.size,
    templates.size,
    'Fixture templates did not pass through the build pipeline',
  );
  assert(!Array.isArray(result) && 'output' in result, 'Expected one production output');
  const chunks = result.output.filter((item) => item.type === 'chunk');
  assert(
    chunks.some((chunk) => chunk.isEntry),
    'Missing JavaScript entry',
  );
  assert.equal(chunks.length, result.output.length, 'Unexpected non-JavaScript payload');
  const files = new Set(chunks.map((chunk) => chunk.fileName));
  for (const chunk of chunks) {
    assert(chunk.code.length > 0, 'Empty output');
    assert.equal(chunk.dynamicImports.length, 0, 'Fixture must not hide lazy payload');
    assert(
      chunk.imports.every((name) => files.has(name)),
      'Unbundled external dependency',
    );
  }
  const renderedModules = chunks.flatMap((chunk) =>
    Object.entries(chunk.modules)
      .filter(([, info]) => info.renderedLength > 0)
      .map(([id]) => id.replaceAll('\\', '/')),
  );
  assert(
    renderedModules.some((id) => id.includes('/packages/core/dist/')),
    'Missing built core',
  );
  assert(
    !renderedModules.some((id) => id.includes('/packages/core/src/')),
    'Source export measured',
  );
  const profile = `${scenario.name}${clientOnly ? '-csr' : ''}-${aot ? 'aot' : 'runtime'}`;
  if (aot && (scenario.name === 'controls' || scenario.name === 'hydration')) {
    assert(
      chunks.every((chunk) => !chunk.code.includes('data-purity-window-spacer')),
      'Ordinary list fixtures retained virtualization',
    );
  }
  for (const chunk of chunks) payloads.set(`/${profile}/${chunk.fileName}`, chunk.code);
  const measured = chunks.map((chunk) => ({ file: chunk.fileName, ...sizes(chunk.code) }));
  const total = measured.reduce(
    (sum, item) => ({
      rawBytes: sum.rawBytes + item.rawBytes,
      gzipBytes: sum.gzipBytes + item.gzipBytes,
      brotliBytes: sum.brotliBytes + item.brotliBytes,
    }),
    { rawBytes: 0, gzipBytes: 0, brotliBytes: 0 },
  );
  return {
    profile,
    compilation: aot ? (clientOnly ? 'client' : 'hydrate') : 'jit',
    ...total,
    chunks: measured,
    functionConstructorCalls: chunks.reduce(
      (sum, chunk) => sum + functionConstructorCalls(chunk.fileName, chunk.code),
      0,
    ),
  };
}

// Published entry points whose full size is budgeted. Each is measured as
// everything it exports (`export * from …`), minified, from the built dist.
// Other Purity packages and Node built-ins are external, so each figure is
// that package's own code. The Vite plugin and CLI are build-time Node tools
// and are not budgeted.
const packageEntries = [
  { name: 'core', specifier: '@purityjs/core', dist: 'packages/core/dist/' },
  { name: 'compiler', specifier: '@purityjs/compiler', dist: 'packages/compiler/dist/' },
  {
    name: 'core-list-runtime',
    specifier: '@purityjs/core/list-runtime',
    dist: 'packages/core/dist/',
  },
  { name: 'core-runtime', specifier: '@purityjs/core/runtime', dist: 'packages/core/dist/' },
  { name: 'core-jit', specifier: '@purityjs/core/jit', dist: 'packages/core/dist/' },
  { name: 'core-jit-client', specifier: '@purityjs/core/jit-client', dist: 'packages/core/dist/' },
  {
    name: 'platform-signals',
    specifier: '@purityjs/platform/signals',
    dist: 'packages/platform/dist/',
  },
  { name: 'router', specifier: '@purityjs/router', dist: 'packages/router/dist/' },
  {
    name: 'platform-actions',
    specifier: '@purityjs/platform/actions',
    dist: 'packages/platform/dist/',
  },
  {
    name: 'platform-islands',
    specifier: '@purityjs/platform/islands',
    dist: 'packages/platform/dist/',
  },
  {
    name: 'platform-query',
    specifier: '@purityjs/platform/query',
    dist: 'packages/platform/dist/',
  },
  {
    name: 'platform-streaming',
    specifier: '@purityjs/platform/streaming',
    dist: 'packages/platform/dist/',
  },
  { name: 'reactive-signals', specifier: '@purityjs/signals', dist: 'packages/signals/dist/' },
  { name: 'core-forms', specifier: '@purityjs/core/forms', dist: 'packages/core/dist/' },
  {
    name: 'core-forms-lifecycle',
    specifier: '@purityjs/core/forms/lifecycle',
    dist: 'packages/core/dist/',
  },
  { name: 'core-boundary', specifier: '@purityjs/core/boundary', dist: 'packages/core/dist/' },
  { name: 'core-loading', specifier: '@purityjs/core/loading', dist: 'packages/core/dist/' },
  {
    name: 'core-transaction',
    specifier: '@purityjs/core/transaction',
    dist: 'packages/core/dist/',
  },
  {
    name: 'core-owner',
    specifier: '@purityjs/core/owner',
    dist: 'packages/core/dist/',
  },
  { name: 'core-from', specifier: '@purityjs/core/from', dist: 'packages/core/dist/' },
  { name: 'core-csr', specifier: '@purityjs/core/csr', dist: 'packages/core/dist/' },
  { name: 'core-virtual', specifier: '@purityjs/core/virtual', dist: 'packages/core/dist/' },
  { name: 'core-async', specifier: '@purityjs/core/async', dist: 'packages/core/dist/' },
  { name: 'core-store', specifier: '@purityjs/core/store', dist: 'packages/core/dist/' },
  { name: 'core-ssr-bridge', specifier: '@purityjs/core/ssr-bridge', dist: 'packages/core/dist/' },
  {
    name: 'core-hydration-bridge',
    specifier: '@purityjs/core/hydration-bridge',
    dist: 'packages/core/dist/',
  },
  {
    name: 'core-csr-runtime',
    specifier: '@purityjs/core/csr-runtime',
    dist: 'packages/core/dist/',
  },
  { name: 'ssr-runtime', specifier: '@purityjs/ssr/runtime', dist: 'packages/ssr/dist/' },
  {
    name: 'ssr-concurrency',
    specifier: '@purityjs/ssr/concurrency',
    dist: 'packages/ssr/dist/',
  },
  { name: 'runtime-all', specifier: '@purityjs/core', dist: 'packages/core/dist/' },
  { name: 'ssr', specifier: '@purityjs/ssr', dist: 'packages/ssr/dist/' },
];

// Fail closed when a package gains an export without a corresponding size gate.
const publishedSpecifiers: string[] = [];
for (const pkg of ['core', 'compiler', 'signals', 'router', 'platform', 'ssr']) {
  const manifest = JSON.parse(
    await readFile(join(root, 'packages', pkg, 'package.json'), 'utf8'),
  ) as {
    name: string;
    exports: Record<string, unknown>;
  };
  for (const entry of Object.keys(manifest.exports)) {
    publishedSpecifiers.push(entry === '.' ? manifest.name : `${manifest.name}/${entry.slice(2)}`);
  }
}
assert.deepEqual(
  [...new Set(packageEntries.map((entry) => entry.specifier))].sort(),
  publishedSpecifiers.sort(),
  'Package size inventory must cover every published runtime entry',
);

interface PackageMeasurement extends Sizes {
  entry: string;
  functionConstructorCalls: number;
  sha256: string;
}

async function measurePackage(entry: (typeof packageEntries)[number]): Promise<PackageMeasurement> {
  const virtualId = '\0purity-package-entry';
  const entrySource =
    entry.name === 'runtime-all'
      ? await readFile(join(import.meta.dirname, 'core-all.ts'), 'utf8')
      : `export * from '${entry.specifier}';`;
  const result = await build({
    root,
    configFile: false,
    mode: 'production',
    logLevel: 'error',
    resolve: { conditions: ['module', 'browser', 'production'] },
    plugins: [
      {
        name: 'purity-package-entry',
        resolveId: (id) => (id === 'purity-package-entry' ? virtualId : undefined),
        load: (id) => (id === virtualId ? entrySource : undefined),
      },
    ],
    build: {
      write: false,
      target: 'es2022',
      minify: true,
      sourcemap: false,
      modulePreload: false,
      rollupOptions: {
        input: 'purity-package-entry',
        // App builds drop entry exports by default; keep every export of the entry.
        preserveEntrySignatures: 'strict',
        external: (id) =>
          id.startsWith('node:') ||
          (entry.name !== 'runtime-all' &&
            id.startsWith('@purityjs/') &&
            !id.startsWith(entry.specifier.split('/').slice(0, 2).join('/'))),
        output: { entryFileNames: 'entry.js', codeSplitting: false },
      },
    },
  });
  assert(!Array.isArray(result) && 'output' in result, 'Expected one production output');
  const chunks = result.output.filter((item) => item.type === 'chunk');
  assert.equal(chunks.length, 1, 'Package entry must measure as one payload');
  const rendered = Object.keys(chunks[0].modules).map((id) => id.replaceAll('\\', '/'));
  assert(
    rendered.some((id) => id.includes(`/${entry.dist}`)),
    `Missing built ${entry.specifier}`,
  );
  assert(!rendered.some((id) => id.includes('/src/')), 'Source export measured');
  if (entry.name === 'runtime-all') {
    for (const pkg of ['core', 'compiler', 'signals', 'router', 'platform', 'ssr']) {
      assert(
        rendered.some((id) => id.includes(`/packages/${pkg}/dist/`)),
        `Missing ${pkg} from runtime aggregate`,
      );
    }
  }
  return {
    entry: entry.name,
    ...sizes(chunks[0].code),
    functionConstructorCalls: functionConstructorCalls(chunks[0].fileName, chunks[0].code),
    sha256: createHash('sha256').update(chunks[0].code).digest('hex'),
  };
}

async function packageVersion(path: string): Promise<string> {
  const pkg = JSON.parse(await readFile(join(root, path, 'package.json'), 'utf8'));
  assert.equal(typeof pkg.version, 'string');
  return pkg.version;
}

const budgets = JSON.parse(await readFile(join(import.meta.dirname, 'budgets.json'), 'utf8'));
const packageMeasurements: PackageMeasurement[] = [];
for (const entry of packageEntries) packageMeasurements.push(await measurePackage(entry));
const measurements: Measurement[] = [];
for (const scenario of scenarios) {
  measurements.push(await measure(scenario, false), await measure(scenario, true));
  if (scenario.name !== 'hydration') measurements.push(await measure(scenario, true, true));
}
let verification: {
  status: string;
  engines: Record<string, string>;
  profiles?: string[];
  ssrHtmlSha256?: string;
} = { status: 'not-run', engines: {} };
if (verify) {
  try {
    verification = await (
      await import('./verify.ts')
    ).verifyProfiles(
      root,
      outputDir,
      measurements.map((item) => item.profile),
      payloads,
    );
  } catch (error) {
    // Preserve size evidence on browser failure. Diagnostics belong in the
    // job log, keeping local paths out of the portable JSON report.
    console.error(error);
    verification = { status: 'failed', engines: {} };
  }
}
// Every published entry and selected ordinary-list fixtures have size budgets.
// Function-constructor counts stay enforced for every fixture because AOT
// output must keep working under a CSP without unsafe-eval.
const violations: string[] = [];
for (const item of packageMeasurements) {
  if (['core', 'core-runtime', 'core-list-runtime'].includes(item.entry)) {
    assert.equal(
      item.functionConstructorCalls,
      0,
      `${item.entry} must not include the JIT compiler`,
    );
  }
  for (const metric of ['gzipBytes', 'brotliBytes'] as const) {
    const budget = budgets.packages?.[item.entry]?.[metric];
    if (budget === undefined) {
      violations.push(`${item.entry}: ${metric} has no approved budget`);
      continue;
    }
    assert(Number.isSafeInteger(budget) && budget >= 1, 'Invalid package size budget');
    if (item[metric] > budget)
      violations.push(`${item.entry}: ${metric} ${item[metric]} > ${budget}`);
  }
}
// A client-only JIT entry is useful only if a real application that cannot
// hydrate becomes smaller than the otherwise identical full JIT application.
const fullJitCounter = measurements.find((item) => item.profile === 'counter-runtime')!;
const clientJitCounter = measurements.find((item) => item.profile === 'counter-client-runtime')!;
for (const metric of ['gzipBytes', 'brotliBytes'] as const) {
  if (clientJitCounter[metric] >= fullJitCounter[metric]) {
    violations.push(
      `counter-client-runtime: ${metric} ${clientJitCounter[metric]} must be smaller than counter-runtime ${fullJitCounter[metric]}`,
    );
  }
}
for (const item of measurements) {
  const budget = budgets.fixtures?.[item.profile]?.functionConstructorCalls;
  assert(Number.isSafeInteger(budget) && budget >= 0, 'Invalid fixture budget');
  if (item.functionConstructorCalls > budget)
    violations.push(
      `${item.profile}: functionConstructorCalls ${item.functionConstructorCalls} > ${budget}`,
    );
  for (const metric of ['gzipBytes', 'brotliBytes'] as const) {
    const limit = budgets.fixtures?.[item.profile]?.[metric];
    if (limit === undefined) continue;
    assert(Number.isSafeInteger(limit) && limit >= 1, 'Invalid fixture size budget');
    if (item[metric] > limit)
      violations.push(`${item.profile}: ${metric} ${item[metric]} > ${limit}`);
  }
}
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const report = {
  schemaVersion: 7,
  revision: git('rev-parse', 'HEAD'),
  dirty: git('status', '--porcelain', '--untracked-files=normal').length > 0,
  node: process.versions.node,
  zlib: process.versions.zlib,
  brotli: process.versions.brotli,
  versions: {
    core: await packageVersion('packages/core'),
    compiler: await packageVersion('packages/compiler'),
    signals: await packageVersion('packages/signals'),
    router: await packageVersion('packages/router'),
    platform: await packageVersion('packages/platform'),
    plugin: await packageVersion('packages/vite-plugin'),
    ssr: await packageVersion('packages/ssr'),
    vite: await packageVersion('node_modules/vite'),
    parser: await packageVersion('node_modules/oxc-parser'),
  },
  fixtureHashes: Object.fromEntries(
    await Promise.all(
      [
        ...new Set([
          ...scenarios.flatMap((scenario) => [scenario.entry, ...scenario.templates]),
          'controls-server.ts',
          'core-all.ts',
        ]),
      ].map(async (file) => [
        file,
        createHash('sha256')
          .update(
            (await readFile(join(import.meta.dirname, file), 'utf8')).replaceAll('\r\n', '\n'),
          )
          .digest('hex'),
      ]),
    ),
  ),
  artifactsSha256: {
    core: createHash('sha256')
      .update(await readFile(join(root, 'packages/core/dist/index.js')))
      .digest('hex'),
    compiler: createHash('sha256')
      .update(await readFile(join(root, 'packages/compiler/dist/index.js')))
      .digest('hex'),
    ssr: createHash('sha256')
      .update(await readFile(join(root, 'packages/ssr/dist/index.js')))
      .digest('hex'),
    plugin: createHash('sha256')
      .update(await readFile(join(root, 'packages/vite-plugin/dist/index.js')))
      .digest('hex'),
  },
  verification,
  settings: {
    target: 'es2022',
    minify: true,
    gzipLevel: 9,
    brotliQuality: 11,
    perFileCompression: true,
  },
  scope:
    'Packages: every export of each published entry from built dist, with other Purity packages external; runtime-all bundles every runtime package together. runtime-all has a broader scope than historical core-all, so comparisons are not like-for-like. Budgets for this package topology are distinct from historical core-all budgets; missing budgets are reported as violations. Fixtures include their complete payload.',
  packages: packageMeasurements,
  measurements,
  budgets,
  violations,
  budgetEnforced: !measureOnly,
};
await mkdir(outputDir, { recursive: true });
await writeFile(join(outputDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
const summary = [
  '## Purity package and fixture bundle sizes',
  '',
  `Revision: ${report.revision}; dirty: ${report.dirty}; Node: ${report.node}`,
  `Core: ${report.versions.core}; SSR: ${report.versions.ssr}; plugin: ${report.versions.plugin}; Vite: ${report.versions.vite}; parser: ${report.versions.parser}`,
  '',
  '| Package entry | Raw bytes | gzip bytes | Brotli bytes | gzip budget | Brotli budget |',
  '| --- | ---: | ---: | ---: | ---: | ---: |',
  ...packageMeasurements.map(
    (item) =>
      `| ${item.entry} | ${item.rawBytes} | ${item.gzipBytes} | ${item.brotliBytes} | ${budgets.packages[item.entry]?.gzipBytes ?? 'not set'} | ${budgets.packages[item.entry]?.brotliBytes ?? 'not set'} |`,
  ),
  '',
  'Fixture apps (selected profiles budgeted):',
  '',
  '| Profile | Raw bytes | gzip bytes | Brotli bytes | Function constructor calls |',
  '| --- | ---: | ---: | ---: | ---: |',
  ...measurements.map(
    (item) =>
      `| ${item.profile} | ${item.rawBytes} | ${item.gzipBytes} | ${item.brotliBytes} | ${item.functionConstructorCalls} |`,
  ),
  '',
  report.scope,
  'Compression is per emitted JavaScript file. Fixture results are examples, not a universal framework size.',
  `Browser verification: ${verification.status}; engines: ${JSON.stringify(verification.engines)}.`,
  `Budget checks: ${measureOnly ? 'not enforced' : violations.length ? 'failed' : 'passed'}.`,
  ...violations,
  '',
].join('\n');
console.log(summary);
await writeFile(join(outputDir, 'report.md'), summary);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
if ((!measureOnly && violations.length) || verification.status === 'failed') process.exitCode = 1;
