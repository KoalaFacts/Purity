import type { Plugin } from 'vite';
// ---------------------------------------------------------------------------
// @purityjs/vite-plugin — AOT template compilation + file-system routing
//
// Transforms html`...` at build time into direct DOM creation code.
// Client-only templates use create factories directly. Hydration walkers are opt-in.
//
// Optionally scans a routes directory and exposes a virtual
// `purity:routes` module (ADR 0019).
//
// Usage:
//   import { purity } from '@purityjs/vite-plugin';
//   export default defineConfig({ plugins: [purity()] });
// ---------------------------------------------------------------------------

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, posix, resolve as resolvePath, sep as pathSep } from 'node:path';
import { parseSync, type ArrowFunctionExpression, type Expression, type Program } from 'oxc-parser';

import {
  type ASTNode,
  type AttributeNode,
  type ElementNode,
  type FragmentNode,
  condenseWhitespace,
  countHydrationSlots,
  generateHydrateLinked,
  generateLinked,
  generateSSR,
  hydrationSlotHelper,
  parse,
} from '@purityjs/compiler';
import { devtoolsClientSource } from './devtools-client.ts';
import { KernelLinker, planBindings } from './execution.ts';
import { refineFilters } from './incremental-filter.ts';
import { keyedSelections, type KeyedList, type KeyedRow, type WindowHost } from './keyed-class.ts';
import { analyzeBindings, type FilterMode, type ModuleBindings } from './module-bindings.ts';
import { bindingTarget, displayReads, foldStaticBindings, getterKind } from './static-bindings.ts';
import { readWindowStyles, rowStride, windowCapacity, type WindowStyles } from './window-styles.ts';
import { elementWindow, windowSlide } from './window-slide.ts';
import { windowInstance } from './window-instance.ts';

import {
  attachLoaderInfo,
  attachRenderModeInfo,
  buildRouteManifest,
  generateRouteManifestSource,
  generateRouteManifestTypes,
} from './routes.ts';
import { stripServerActionBodies } from './server-action-strip.ts';
import {
  applyEdits,
  buildLineStarts,
  emptyV3Map,
  offsetToLineCol,
  type Edit,
  type PuritySourceMap,
} from './text-edits.ts';

export type { PuritySourceMap } from './text-edits.ts';

/**
 * Node's `Buffer` when `@types/node` is loaded, otherwise `Uint8Array`. Naming
 * the global `Buffer` directly made the built declarations fail to compile in
 * client tsconfigs without Node types (`types: ["vite/client"]`), which load
 * them through `LoaderDataOf` or the emitted `routes.d.ts` (SV2-014).
 */
// Read through `alloc()`: `BufferConstructor` declares no `prototype`, so
// inferring from it yields `Function.prototype` (`any`).
type NodeBuffer = typeof globalThis extends { Buffer: { alloc(size: number): infer B } }
  ? B
  : Uint8Array;

/**
 * The parts of the Vite/Rolldown plugin context Purity's hooks read. Hooks
 * also run without one (direct calls, non-Vite hosts), so they take
 * `this: unknown` and every member here is optional.
 */
export interface PurityHookContext {
  addWatchFile?: (path: string) => void;
  warn?: (message: string) => void;
  environment?: { config?: { consumer?: string } };
}

/** The hook's plugin context, or null when a hook runs without one. */
function hookContext(ctx: unknown): PurityHookContext | null {
  return ctx !== null && typeof ctx === 'object' ? (ctx as PurityHookContext) : null;
}

/** Reports through the plugin context's `warn()` when present, else `console.warn`. */
function hookWarn(ctx: unknown): (message: string) => void {
  const host = hookContext(ctx);
  return (message) => {
    if (host && typeof host.warn === 'function') host.warn(message);
    else console.warn(message);
  };
}

/** Output options the `strictAot` bundle check reads. */
export interface PurityOutputOptions {
  format?: string | undefined;
  paths?: Record<string, string> | ((id: string) => string) | undefined;
  globals?: Record<string, string> | ((id: string) => string) | undefined;
}

/** Emitted bundle entries as the `generateBundle` checks read them. */
export type PurityOutputBundle = Record<
  string,
  | { type: 'asset'; originalFileNames?: readonly string[] | undefined }
  | {
      type: 'chunk';
      fileName: string;
      code: string;
      imports?: readonly string[] | undefined;
      modules?: Record<string, { code?: string | null | undefined }> | undefined;
    }
>;

const DEVTOOLS_ID = 'virtual:purity-devtools';
const RESOLVED_DEVTOOLS_ID = '\0' + DEVTOOLS_ID;
const frameworkPackages = new Map<string, boolean>();
const COMPILER_ENTRIES = ['@purityjs/core/jit', '@purityjs/core/jit-client', '@purityjs/ssr'];

function isFrameworkInternal(id: string): boolean {
  const path = id.split('?')[0]!.replaceAll('\\', '/');
  if (
    /\/node_modules\/@purityjs\/(core|ssr|vite-plugin|signals|compiler|router|platform)\//.test(
      path,
    )
  )
    return true;
  for (const name of ['core', 'ssr', 'vite-plugin', 'signals', 'compiler', 'router', 'platform']) {
    const part = `/packages/${name}/`;
    const index = path.lastIndexOf(part);
    if (index === -1) continue;
    const root = path.slice(0, index + part.length - 1);
    let internal = frameworkPackages.get(root);
    if (internal === undefined) {
      const manifest = `${root}/package.json`;
      internal =
        existsSync(manifest) &&
        JSON.parse(readFileSync(manifest, 'utf8')).name === `@purityjs/${name}`;
      frameworkPackages.set(root, internal);
    }
    if (internal) return true;
  }
  return false;
}

function rejectServerAsset(id: string): void {
  const query = id.indexOf('?');
  if (query !== -1) {
    const params = new URLSearchParams(id.slice(query + 1));
    if (['url', 'raw', 'worker', 'sharedworker', 'inline'].some((key) => params.has(key))) {
      throw new Error(
        '[Purity] Server-only modules cannot be imported as client assets or workers.',
      );
    }
  }
}

function rejectServerAssetPath(path: string): void {
  if (isServerOnlyId(path.split('#')[0]!)) {
    throw new Error('[Purity] Server-only modules cannot be imported as client assets or workers.');
  }
}

// Vite's new-URL and CSS asset pipelines can read files without module load hooks.
function checkAssetReferences(code: string, id: string): void {
  if (/\.(?:css|scss|sass|less|styl|stylus)(?:\?|$)/.test(id)) {
    // Advance past each URL once, including malformed or unterminated values.
    const urls = /url\(/gi;
    while (urls.exec(code)) {
      let pos = urls.lastIndex;
      while (pos < code.length && /\s/.test(code[pos]!)) pos++;
      const quote = code[pos] === '"' || code[pos] === "'" ? code[pos++] : '';
      const start = pos;
      while (pos < code.length) {
        if (code[pos] === '\\') {
          pos += 2;
          continue;
        }
        if (code[pos] === (quote || ')')) break;
        pos++;
      }
      const raw = code.slice(start, pos);
      if (quote && pos < code.length) {
        pos++;
        while (pos < code.length && /\s/.test(code[pos]!)) pos++;
      }
      urls.lastIndex = Math.min(pos + 1, code.length);
      if (pos >= code.length || code[pos] !== ')') continue;
      const path = raw
        .trim()
        .replace(/\\([\da-f]{1,6})\s?|\\(.)/gi, (_match, hex, char) =>
          hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : char,
        );
      rejectServerAssetPath(path);
    }
    return;
  }
  if (!/\.[cm]?[jt]sx?(?:\?|$)/.test(id) || !code.includes('URL') || !code.includes('import.meta'))
    return;
  const { program } = parseSync(id.split('?')[0]!, code);
  someAstNode(program, (node) => {
    if (node.type !== 'NewExpression' || astObject(node.callee)?.name !== 'URL') return false;
    const args = astList(node.arguments);
    const base = astObject(args[1]);
    const baseObject = astObject(base?.object);
    if (
      base?.type === 'MemberExpression' &&
      astObject(base.property)?.name === 'url' &&
      baseObject?.type === 'MetaProperty' &&
      astObject(baseObject.meta)?.name === 'import'
    ) {
      const path = astObject(args[0]);
      if (typeof path?.value === 'string') rejectServerAssetPath(path.value);
      // Vite expands dynamic template paths to an asset glob. The final quasi
      // still identifies a server-only extension even when the stem varies.
      if (path?.type === 'TemplateLiteral') {
        rejectServerAssetPath(
          astList(path.quasis)
            .map((quasi) => {
              const text = astObject(astObject(quasi)?.value);
              return String(text?.cooked ?? text?.raw ?? '');
            })
            .join('*'),
        );
      }
    }
    return false;
  });
}

/**
 * File-system routing options. ADR 0019.
 */
export interface RoutesOptions {
  /**
   * Path to the routes directory, relative to Vite's project root.
   * @example 'src/pages'
   */
  dir: string;
  /**
   * File extensions counted as route modules.
   * @default ['.ts', '.tsx', '.js', '.jsx']
   */
  extensions?: string[] | undefined;
  /**
   * Virtual-module specifier the manifest is exposed under.
   * @default 'purity:routes'
   */
  virtualId?: string | undefined;
  /**
   * Optional on-disk emit (ADR 0032). When set, the plugin writes the
   * generated manifest source to this path (relative to Vite's project
   * root) every time the virtual module is loaded. Apps `tsc` /
   * IDE jump-to-definition into the file directly; the virtual module
   * specifier keeps working unchanged. Skipped silently when the file
   * already matches the new content. Add the emit path to `.gitignore`.
   * @example 'src/.purity/routes.ts'
   */
  emitTo?: string | undefined;
}

/**
 * Configuration options for the Purity Vite plugin.
 */
export interface PurityPluginOptions {
  /** Refine stable searches (default true). Index during generation ('indexed') or on demand ('adaptive'). */
  incrementalFilter?: FilterMode | undefined;
  /** Reuse the row index for statically proven selection changes. Default true. */
  keyedSelection?: boolean | undefined;
  /** Window eligible keyed each() rows under data-purity-window in strict
   * client-only builds. Off by default. Offscreen row scopes are disposed. */
  windowedEach?: boolean | undefined;
  /** Opt into dependency-grouped client effects. 'wasm' also lowers eligible
   * arithmetic getters to lazy f64 kernels with a JavaScript fallback. */
  execution?: 'js' | 'wasm' | undefined;
  /** Generate DOM-adoption walkers for SSR clients. Default false.
   * Client-only builds call create factories directly and cannot hydrate server DOM. */
  hydratable?: boolean | undefined;
  /** Fail template compilation instead of falling back to JIT, and reject
   * retained Purity runtime compilation in production client output. Default true. */
  strictAot?: boolean | undefined;
  /** Show the reactive graph panel during Vite dev. Off by default; excluded from builds and preview. */
  devtools?: boolean | undefined;
  /**
   * File extensions to process for `html` tagged template compilation.
   * @default ['.ts', '.js', '.tsx', '.jsx']
   */
  include?: string[] | undefined;
  /**
   * Strip `*.server.{ts,js,tsx,jsx}` modules from client bundles
   * (replacing the file with `export {};`). Server-side builds pass
   * through unchanged. Default `true` — opt out by passing `false` for
   * apps that want a different convention. ADR 0018.
   */
  stripServerModules?: boolean | undefined;
  /**
   * Strip the inline handler body of `serverAction(url, handler)` calls
   * in client builds (ADR 0043). `.url` and `.invoke()` survive; the
   * handler body and its server-only imports are dropped via tree-shaking.
   * Server-side builds pass through unchanged. Defense-in-depth on top
   * of the `*.server.ts` filename convention (ADR 0018) for files that
   * mix server-action registration with client-bundled code. Default
   * `true` — opt out with `false`.
   */
  stripServerActions?: boolean | undefined;
  /**
   * Enable file-system routing (ADR 0019). Pass `true` for the default
   * `pages/` directory at the project root, or `{ dir, extensions?,
   * virtualId? }` to customize. When set, the plugin exposes a virtual
   * module (`purity:routes` by default) exporting a sorted route
   * manifest. Off by default — opt in.
   */
  routes?: boolean | RoutesOptions | undefined;
}

/**
 * Vite plugin for ahead-of-time (AOT) compilation of Purity `html` tagged templates.
 *
 * Transforms `html\`...\`` expressions at build time into direct `document.createElement`
 * calls, eliminating the runtime parser. The output is CSP-safe and tree-shakeable.
 *
 * The plugin skips framework internals (`@purityjs/` and `packages/core/`) — only user
 * source code is compiled.
 *
 * @param options - Optional configuration.
 * @returns A Vite plugin object with `enforce: 'pre'` (runs before other transforms).
 *
 * @example
 * ```ts
 * // vite.config.ts
 * import { purity } from '@purityjs/vite-plugin';
 * import { defineConfig } from 'vite';
 *
 * export default defineConfig({
 *   plugins: [purity()],
 * });
 * ```
 */
export function purity(options?: PurityPluginOptions) {
  const strictAot = options?.strictAot !== false;
  const stripServerModules = options?.stripServerModules !== false;
  const settings: TransformSettings = {
    incrementalFilter: options?.incrementalFilter ?? true,
    keyedSelection: options?.keyedSelection !== false,
    windowedEach: options?.windowedEach === true,
    execution: options?.execution,
    strictAot,
    hydratable: options?.hydratable === true,
    extensions: options?.include ?? ['.ts', '.js', '.tsx', '.jsx'],
    stripServerModules,
    stripServerActions: options?.stripServerActions !== false,
  };
  let serveDevtools = false;
  let isPreview = false;
  let devtoolsBase = '/';
  let serverBuild = false;
  let productionBuild = false;
  const routes = createRoutesWiring(options?.routes);

  return {
    name: 'purity',
    enforce: 'pre' as const,

    config(
      config: {
        ssr?:
          | {
              target?: string | undefined;
              resolve?:
                | { conditions?: string[] | undefined; externalConditions?: string[] | undefined }
                | undefined;
            }
          | undefined;
      },
      env: { isPreview?: boolean | undefined },
    ) {
      isPreview = env.isPreview === true;
      if (config.ssr?.target !== 'webworker') return;
      // A webworker SSR build includes Vite's browser condition. Select the
      // server exports explicitly, while retaining all user conditions.
      const resolve = config.ssr.resolve;
      return {
        ssr: {
          resolve: {
            conditions: resolve?.conditions
              ? ['purity-server']
              : ['purity-server', 'module', 'browser', 'development|production'],
            externalConditions: resolve?.externalConditions
              ? ['purity-server']
              : ['purity-server', 'node', 'module-sync'],
          },
        },
      };
    },

    configResolved(
      this: unknown,
      config: {
        root: string;
        command?: string | undefined;
        base?: string | undefined;
        resolve?: { alias?: readonly { find: string | RegExp }[] | undefined } | undefined;
        build?:
          | {
              ssr?: unknown;
              assetsInlineLimit?:
                | number
                | ((file: string, content: NodeBuffer) => boolean | undefined)
                | undefined;
            }
          | undefined;
      },
    ) {
      serverBuild = !!config.build?.ssr;
      productionBuild = config.command === 'build';
      settings.styleRoot = productionBuild && !serverBuild ? config.root : undefined;
      if (stripServerModules && !serverBuild && config.build) {
        const limit = config.build.assetsInlineLimit;
        config.build.assetsInlineLimit = (file, content) => {
          rejectServerAssetPath(file);
          return typeof limit === 'function'
            ? limit(file, content)
            : content.length < (limit ?? 4096) &&
                !content
                  .subarray(0, 40)
                  .toString()
                  .startsWith('version https://git-lfs.github.com');
        };
      }
      serveDevtools = options?.devtools === true && config.command === 'serve' && !isPreview;
      // Resolved Vite bases have a trailing slash; absolute bases use their path during dev.
      devtoolsBase = config.base ? new URL(config.base, 'http://vite.local').pathname : '/';
      routes.configResolved(config.root);
    },

    buildStart(this: unknown) {
      routes.buildStart(this);
    },

    resolveId(
      this: unknown,
      source: string,
      _importer?: string,
      opts?: { ssr?: boolean | undefined },
    ) {
      // Reject before Vite's asset loader can publish the original source.
      if (stripServerModules && opts?.ssr !== true && isServerOnlyId(source)) {
        rejectServerAsset(source);
      }
      if (serveDevtools && source === DEVTOOLS_ID) return RESOLVED_DEVTOOLS_ID;
      return routes.resolveId(source);
    },

    load(this: unknown, id: string, opts?: { ssr?: boolean | undefined }) {
      if (stripServerModules && opts?.ssr !== true && isServerOnlyId(id)) {
        rejectServerAsset(id);
        return '// Server-only module stripped from client bundle by @purityjs/vite-plugin (ADR 0018).\nexport {};\n';
      }
      if (serveDevtools && id === RESOLVED_DEVTOOLS_ID) return devtoolsClientSource;
      return routes.load(this, id);
    },

    generateBundle(this: unknown, outputOptions: PurityOutputOptions, bundle: PurityOutputBundle) {
      const ssr = serverBuild || hookContext(this)?.environment?.config?.consumer === 'server';
      if (strictAot && productionBuild && !ssr) assertStrictAotOutput(bundle, outputOptions);
      if (!stripServerModules || ssr) return;
      for (const output of Object.values(bundle)) {
        if (output.type !== 'asset') continue;
        for (const path of output.originalFileNames ?? []) rejectServerAssetPath(path);
      }
    },

    transformIndexHtml(html: string) {
      if (!serveDevtools) return html;
      return {
        html,
        tags: [
          {
            tag: 'script',
            attrs: { type: 'module', src: `${devtoolsBase}@id/__x00__${DEVTOOLS_ID}` },
            injectTo: 'body' as const,
          },
        ],
      };
    },

    configureServer(this: unknown, server: RoutesDevServer) {
      routes.configureServer(this, server);
    },

    handleHotUpdate(
      this: unknown,
      ctx: {
        file: string;
        server: RoutesDevServer;
      },
    ) {
      routes.handleHotUpdate(this, ctx.file, ctx.server);
    },

    transform(
      this: unknown,
      code: string,
      id: string,
      transformOpts?: { ssr?: boolean | undefined },
    ) {
      return transformModule(this, code, id, transformOpts?.ssr === true, settings);
    },
  } satisfies Plugin;
}

/** Options shared by every `transform` call of one plugin instance. */
interface TransformSettings {
  styleRoot?: string | undefined;
  incrementalFilter: FilterMode;
  keyedSelection: boolean;
  windowedEach: boolean;
  execution: PurityPluginOptions['execution'];
  strictAot: boolean;
  hydratable: boolean;
  extensions: readonly string[];
  stripServerModules: boolean;
  stripServerActions: boolean;
}

/**
 * Dev-server surface `handleHotUpdate` needs to invalidate the manifest.
 * `moduleGraph` is read only after the routes-dir check: Vite's getter can
 * print a future-deprecation warning, and non-routing apps never need it.
 */
interface RoutesDevServer {
  moduleGraph: {
    getModuleById(id: string): object | null | undefined;
    invalidateModule(mod: object): void;
  };
  watcher?:
    | {
        on(event: 'add' | 'unlink', listener: (file: string) => void): unknown;
      }
    | undefined;
}

/**
 * File-system routing hooks (ADR 0019, 0032, 0033, 0044). Inert when the
 * `routes` option is absent, so `purity()` can call it unconditionally.
 */
function createRoutesWiring(opt: PurityPluginOptions['routes']) {
  const routesOpts = normaliseRoutesOption(opt);
  // Resolved at configResolved time once Vite tells us the project root.
  let routesAbsDir: string | null = null;
  let routesExt: string[] = [];
  let virtualId = '';
  let resolvedVirtualId = '';
  let emitToAbs: string | null = null;

  return {
    configResolved(root: string): void {
      if (!routesOpts) return;
      routesAbsDir = resolvePath(root, routesOpts.dir);
      routesExt = routesOpts.extensions ?? ['.ts', '.tsx', '.js', '.jsx'];
      virtualId = routesOpts.virtualId ?? 'purity:routes';
      resolvedVirtualId = '\0' + virtualId;
      emitToAbs = routesOpts.emitTo ? resolvePath(root, routesOpts.emitTo) : null;
    },

    buildStart(ctx: unknown): void {
      // ADR 0033 — eager manifest emit. When `emitTo` is set we regenerate
      // the on-disk file at the start of every `vite build` / `vite dev`,
      // regardless of whether anything imports `purity:routes` in this run.
      // Enables consumers that bundle the emitted file outside Vite
      // (Cloudflare Workers via wrangler, Deno deploy, custom Node entries)
      // to drive the emit with a plain `vite build` pre-step.
      //
      // ADR 0044 — sibling `.d.ts` emit. Alongside the runtime `.ts` we
      // write a per-app type declaration that augments the virtual
      // `purity:routes` module with literal tuple types, so apps that
      // import from `'purity:routes'` get the same strong typing as apps
      // that import from the on-disk `.ts`.
      if (emitToAbs === null || routesAbsDir === null) return;
      const sources = generateManifestSources(hookContext(ctx), routesAbsDir, routesExt);
      emitManifestFiles(emitToAbs, sources, hookWarn(ctx));
    },

    resolveId(source: string): string | null {
      if (!routesOpts) return null;
      if (source === virtualId) return resolvedVirtualId;
      return null;
    },

    load(ctx: unknown, id: string): string | null {
      if (!routesOpts || id !== resolvedVirtualId) return null;
      // routesAbsDir is set in configResolved (always called before load).
      const sources = generateManifestSources(hookContext(ctx), routesAbsDir as string, routesExt);
      // ADR 0032: optional on-disk emit. Skip the write when content
      // matches to avoid filesystem-watch loops in dev. Failures are
      // non-fatal — virtual module still returns `source`.
      // ADR 0044: alongside the `.ts`, write a sibling `.d.ts` so apps
      // importing from `'purity:routes'` get the per-route typed `importFn`.
      if (emitToAbs !== null) emitManifestFiles(emitToAbs, sources, hookWarn(ctx));
      return sources.source;
    },

    handleHotUpdate(ctx: unknown, changedFile: string, server: RoutesDevServer): void {
      if (!routesAbsDir) return;
      // Only invalidate the manifest when a file under the routes dir was
      // added / removed / renamed. In-place edits to a route module HMR
      // through their own module graph and don't need a manifest regen.
      // Vite calls handleHotUpdate for every change including content
      // edits, so we discriminate on whether the file currently exists vs
      // was tracked previously. Cheap heuristic: if the changed file is
      // under the routes dir but the loaded manifest doesn't reference it
      // (or references it but the file no longer exists), invalidate.
      const file = changedFile.replace(/\\/g, '/');
      const dir = routesAbsDir.replace(/\\/g, '/');
      if (!file.startsWith(dir + '/')) return;
      const moduleGraph = server.moduleGraph;
      const mod = moduleGraph.getModuleById(resolvedVirtualId);
      if (mod) moduleGraph.invalidateModule(mod);
      // When `emitTo` is configured, consumers may import the on-disk
      // file directly (ADR 0033) instead of the virtual module. In that
      // case `load()` is never called on the virtual module after the
      // invalidate above, so the emitted .ts/.d.ts go stale until the
      // next full build. Re-run the emit here so the on-disk artefacts
      // track filesystem changes regardless of which import path
      // consumers use.
      if (emitToAbs !== null) {
        const sources = generateManifestSources(hookContext(ctx), routesAbsDir, routesExt);
        emitManifestFiles(emitToAbs, sources, hookWarn(ctx));
      }
    },

    configureServer(ctx: unknown, server: RoutesDevServer): void {
      if (!routesAbsDir || !server.watcher) return;
      const invalidate = (file: string) => {
        this.handleHotUpdate(ctx, file, server);
      };
      server.watcher.on('add', invalidate);
      server.watcher.on('unlink', invalidate);
    },
  };
}

/**
 * The `transform` hook: server-module strip (ADR 0018), asset checks,
 * serverAction body strip (ADR 0043), then the `html` template AOT pass.
 */
function transformModule(
  ctx: unknown,
  code: string,
  id: string,
  ssr: boolean,
  settings: TransformSettings,
) {
  const { strictAot, hydratable, extensions, stripServerModules, stripServerActions } = settings;
  // Strip *.server.{ts,js,tsx,jsx} modules from client builds (ADR 0018).
  // Server builds (`ssr`) pass through unchanged
  // so handler bodies still execute on the server. Runs BEFORE the
  // extension filter so the regex (which tolerates Vite query-string
  // suffixes like `?import`, `?worker`, `?url`) is the source of truth.
  if (stripServerModules && !ssr && isServerOnlyId(id)) {
    rejectServerAsset(id);
    return {
      code:
        '// Server-only module stripped from client bundle by @purityjs/vite-plugin (ADR 0018).\n' +
        'export {};\n',
      map: null,
    };
  }
  if (stripServerModules && !ssr) checkAssetReferences(code, id);

  // Security boundaries apply even to framework paths. Only skip actual
  // framework directories when compiling templates, not consumer lookalikes.
  if (isFrameworkInternal(id)) return null;

  // Match plugin extension filter (also tolerates Vite query suffixes
  // by stripping ?xxx before the suffix check).
  const cleanId = id.split('?')[0]!;
  if (!extensions.some((ext) => cleanId.endsWith(ext))) return null;

  // ADR 0043 — smart serverAction body stripping. Runs in client builds
  // only and only on files that pass the cheap precheck (mention both
  // `@purityjs/core` and `serverAction`). Returns null when nothing to
  // do, in which case we fall through to the html`` template pass.
  let workingCode = code;
  let rewritten = false;
  if (stripServerActions && !ssr) {
    const stripped = stripServerActionBodies(workingCode, id);
    if (stripped !== null) {
      workingCode = stripped.code;
      rewritten = true;
    }
  }

  // List and filter optimizations also work without tagged templates. Keep unrelated
  // modules off the module parser's path.
  const keyedSelection = !ssr && settings.keyedSelection;
  const filters =
    settings.incrementalFilter &&
    strictAot &&
    !ssr &&
    !hydratable &&
    workingCode.includes('filter') &&
    (workingCode.includes('freeze') || workingCode.includes('Array')) &&
    workingCode.includes('@purityjs/');
  if (
    !workingCode.includes('html`') &&
    !filters &&
    !(keyedSelection && workingCode.includes('@purityjs/core') && /\blist\b/.test(workingCode))
  ) {
    if (!rewritten) return null;
    // Preprocessing shifted source positions relative to the
    // original file. Returning `map: null` would let consumers fall
    // back to an identity map against the *rewritten* code, breaking
    // stack traces inside this file. Emit an empty-mappings v3 map
    // that still carries `sourcesContent` so downstream tools at least
    // know not to treat the output as 1:1.
    return { code: workingCode, map: emptyV3Map(id, code) };
  }

  const result = compileTemplates(
    workingCode,
    id,
    ssr,
    strictAot,
    hydratable,
    settings.execution,
    keyedSelection,
    settings.windowedEach &&
      strictAot &&
      !hydratable &&
      !ssr &&
      workingCode.includes('data-purity-window'),
    filters && settings.incrementalFilter,
    settings.styleRoot,
    hookContext(ctx),
  );

  // Surface compile failures: prefer the Rollup/Vite plugin context
  // (yields a proper warning in the dev overlay + build log) and fall
  // back to console.warn when called outside Vite (unit tests). Emitted
  // regardless of `changed` so a file containing only broken templates
  // still reports the failure.
  if (strictAot && result.warnings.length > 0) {
    // Preprocessing can insert imports or remove server-action bodies.
    // Recompile the original only on failure to recover source locations,
    // without rejecting templates removed from a successful client pass.
    const originalWarnings = rewritten
      ? compileTemplates(code, id, ssr, true, hydratable).warnings
      : result.warnings;
    throw new Error(
      (originalWarnings.length > 0 ? originalWarnings : result.warnings).join('\n') +
        '\n[purity] strictAot requires every template to compile. Fix the template or module syntax reported above; use strictAot: false only if runtime compilation is intended.',
    );
  }
  const warn = hookWarn(ctx);
  for (const w of result.warnings) warn(w);

  if (!result.changed) {
    if (rewritten) return { code: workingCode, map: emptyV3Map(id, code) };
    return null;
  }
  return { code: result.code, map: result.map };
}

// Check the owner of the rendered module, including symlinked packages and
// published dist/shared chunks. Names or Function calls in application code
// are not evidence of Purity runtime compilation. SSR compiler code is also
// rejected here if it accidentally reaches a client chunk.
function isCompilerPackageModule(id: string, owners: Map<string, boolean>): boolean {
  if (id.startsWith('\0')) return false;
  let dir = dirname(id.split('?')[0]!);
  const visited: string[] = [];
  let core = false;
  for (;;) {
    const known = owners.get(dir);
    if (known !== undefined) {
      core = known;
      break;
    }
    visited.push(dir);
    const manifest = resolvePath(dir, 'package.json');
    if (existsSync(manifest)) {
      core = ['@purityjs/core', '@purityjs/ssr'].includes(
        JSON.parse(readFileSync(manifest, 'utf8')).name,
      );
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const path of visited) owners.set(path, core);
  return core;
}

/** A parsed ESTree node (or nested AST object) read structurally. */
type AstObject = { readonly [field: string]: unknown };

/** `value` when it is a non-null object, else undefined. */
function astObject(value: unknown): AstObject | undefined {
  return value && typeof value === 'object' ? (value as AstObject) : undefined;
}

/** `value` when it is an array, else an empty list. */
function astList(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function isFunctionNode(node: AstObject | undefined): boolean {
  const type = node?.type;
  return (
    type === 'FunctionExpression' ||
    type === 'FunctionDeclaration' ||
    type === 'ArrowFunctionExpression'
  );
}

/** Calls `test` on every object-valued field and array item of `node`; true when any test is. */
function someAstChild(node: AstObject, test: (child: AstObject) => boolean): boolean {
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) {
        const item = astObject(child);
        if (item && test(item)) return true;
      }
    } else {
      const child = astObject(value);
      if (child && test(child)) return true;
    }
  }
  return false;
}

function someAstNode(node: unknown, predicate: (node: AstObject) => boolean): boolean {
  const current = astObject(node);
  if (!current) return false;
  if (predicate(current)) return true;
  return someAstChild(current, (child) => someAstNode(child, predicate));
}

function staticString(value: unknown): string | undefined {
  const node = astObject(value);
  if (!node) return undefined;
  if (typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && astList(node.expressions).length === 0) {
    const quasis = astList(node.quasis);
    if (quasis.length === 1) {
      const val = astObject(astObject(quasis[0])?.value);
      if (typeof val?.cooked === 'string') return val.cooked;
    }
  }
  return undefined;
}

function retainedJitImport(node: AstObject, sources: Set<string>): boolean {
  const source = staticString(node.source);
  if (typeof source !== 'string' || !sources.has(source)) return false;
  if (node.type === 'ImportExpression' || node.type === 'ExportAllDeclaration') return true;
  if (node.type !== 'ImportDeclaration' && node.type !== 'ExportNamedDeclaration') return false;
  return astList(node.specifiers).some((item) => {
    const specifier = astObject(item);
    if (
      specifier?.type === 'ImportNamespaceSpecifier' ||
      specifier?.type === 'ImportDefaultSpecifier'
    )
      return true;
    const name = astObject(specifier?.imported ?? specifier?.local);
    const spelled = name?.name ?? name?.value;
    return spelled === 'html' || spelled === 'makeDeferred';
  });
}

function globalReference(value: unknown): string | null {
  const node = astObject(value);
  if (node?.type === 'Identifier') return typeof node.name === 'string' ? node.name : null;
  if (node?.type !== 'MemberExpression') return null;
  const object = globalReference(node.object);
  const key = astObject(node.property);
  const property = node.computed ? staticString(key) : key?.name;
  return object && typeof property === 'string' ? `${object}.${property}` : null;
}

function bindsName(value: unknown, name: string): boolean {
  const pattern = astObject(value);
  if (!pattern) return false;
  if (pattern.type === 'Identifier') return pattern.name === name;
  if (pattern.type === 'RestElement') return bindsName(pattern.argument, name);
  if (pattern.type === 'AssignmentPattern') return bindsName(pattern.left, name);
  if (pattern.type === 'ArrayPattern')
    return astList(pattern.elements).some((item) => bindsName(item, name));
  if (pattern.type === 'ObjectPattern')
    return astList(pattern.properties).some((property) => {
      const item = astObject(property);
      return bindsName(item?.type === 'RestElement' ? item.argument : item?.value, name);
    });
  return false;
}

function declaresName(node: AstObject, name: string): boolean {
  return astList(node.declarations).some((declaration) =>
    bindsName(astObject(declaration)?.id, name),
  );
}

function functionVarBinds(value: unknown, name: string): boolean {
  const node = astObject(value);
  if (!node || isFunctionNode(node)) return false;
  if (node.type === 'VariableDeclaration' && node.kind === 'var' && declaresName(node, name))
    return true;
  return someAstChild(node, (child) => functionVarBinds(child, name));
}

function usesCompilerNamespace(value: unknown, namespace: string, parent?: AstObject): boolean {
  const node = astObject(value);
  if (!node) return false;
  // Follow lexical scope: minifiers reuse an outer parameter's spelling
  // for inner bindings even when those bindings never reference the import.
  if (
    isFunctionNode(node) &&
    (astObject(node.id)?.name === namespace ||
      astList(node.params).some((parameter) => bindsName(parameter, namespace)) ||
      functionVarBinds(node.body, namespace))
  )
    return false;
  if (
    node.type === 'BlockStatement' &&
    astList(node.body).some((item) => {
      const statement = astObject(item);
      return (
        (statement?.type === 'VariableDeclaration' &&
          statement.kind !== 'var' &&
          declaresName(statement, namespace)) ||
        ((statement?.type === 'FunctionDeclaration' || statement?.type === 'ClassDeclaration') &&
          astObject(statement.id)?.name === namespace)
      );
    })
  )
    return false;
  if (node.type === 'CatchClause' && bindsName(node.param, namespace)) return false;
  const loopBinding = astObject(
    node.type === 'ForStatement'
      ? node.init
      : node.type === 'ForInStatement' || node.type === 'ForOfStatement'
        ? node.left
        : null,
  );
  if (
    loopBinding?.type === 'VariableDeclaration' &&
    loopBinding.kind !== 'var' &&
    declaresName(loopBinding, namespace)
  )
    return false;
  if (node.type === 'Identifier' && node.name === namespace) {
    const parentType = parent?.type;
    // Static names are not variable reads. Computed keys and shorthand
    // properties still evaluate their identifiers and must remain checked.
    if (
      (parentType === 'Property' ||
        parentType === 'MethodDefinition' ||
        parentType === 'PropertyDefinition') &&
      parent!.key === node &&
      !parent!.computed &&
      !parent!.shorthand
    )
      return false;
    if (
      (parentType === 'LabeledStatement' ||
        parentType === 'BreakStatement' ||
        parentType === 'ContinueStatement') &&
      parent!.label === node
    )
      return false;
    if (parentType === 'MemberExpression' && parent!.object === node) {
      const key = astObject(parent!.property);
      const member = parent!.computed ? staticString(key) : key?.name;
      return (
        typeof member !== 'string' ||
        member === 'html' ||
        member === 'makeDeferred' ||
        member === 'default'
      );
    }
    if (parentType === 'MemberExpression' && parent!.property === node && !parent!.computed)
      return false;
    // Passing or exporting the whole namespace retains the compiler too.
    return true;
  }
  return someAstChild(node, (child) => usesCompilerNamespace(child, namespace, node));
}

/** `require('<source>')` whose string argument is one of `sources`. */
function requiresSource(node: AstObject, sources: Set<string>): boolean {
  const source = staticString(astList(node.arguments)[0]);
  return typeof source === 'string' && sources.has(source);
}

function isIifeCall(node: AstObject): boolean {
  const calleeType = astObject(node.callee)?.type;
  return (
    node.type === 'CallExpression' &&
    (calleeType === 'FunctionExpression' || calleeType === 'ArrowFunctionExpression')
  );
}

function hasExternalNamespaceArgument(value: unknown): boolean {
  const node = astObject(value);
  if (!node || isFunctionNode(node)) return false;
  if (
    isIifeCall(node) &&
    astList(node.arguments).some((argument) => globalReference(argument) !== null)
  )
    return true;
  return someAstChild(node, hasExternalNamespaceArgument);
}

function retainedIifeCompiler(
  program: Program,
  outputOptions: PurityOutputOptions,
  imports: readonly string[],
): boolean {
  if (outputOptions.format !== 'iife') return false;
  const globals = new Set<string>();
  for (const source of COMPILER_ENTRIES) {
    // Side-effect-only external imports remain in chunk.imports, but produce
    // no namespace argument. Require a real emitted namespace and compiler use.
    const mapped =
      typeof outputOptions.paths === 'function'
        ? outputOptions.paths(source)
        : outputOptions.paths?.[source];
    if (!imports.includes(source) && (mapped === undefined || !imports.includes(mapped))) continue;
    const global =
      typeof outputOptions.globals === 'function'
        ? outputOptions.globals(source)
        : outputOptions.globals?.[source];
    if (global) globals.add(global);
    else if (hasExternalNamespaceArgument(program)) {
      throw new Error(
        `[purity] strictAot: cannot verify external binding for ${source} in IIFE output. ` +
          'Configure an explicit output.globals mapping for this external package, or bundle it so Purity can inspect its rendered code.',
      );
    }
  }
  return someAstNode(program, (node) => {
    if (!isIifeCall(node)) return false;
    const callee = astObject(node.callee)!;
    const params = astList(callee.params);
    return astList(node.arguments).some((argument, index) => {
      if (!globals.has(globalReference(argument) ?? '')) return false;
      const namespace = astObject(params[index])?.name;
      return (
        typeof namespace === 'string' &&
        namespace !== '' &&
        usesCompilerNamespace(callee.body, namespace)
      );
    });
  });
}

function externalCompilerError(fileName: string): Error {
  return new Error(
    `[purity] strictAot: retained Purity runtime compilation import from @purityjs/core/jit, @purityjs/core/jit-client or @purityjs/ssr in ${fileName}. ` +
      'Use the named html tag and compile the importing module; import hydration helpers from @purityjs/core/runtime instead.',
  );
}

function assertStrictAotOutput(
  bundle: PurityOutputBundle,
  outputOptions: PurityOutputOptions,
): void {
  const sources = new Set(COMPILER_ENTRIES);
  for (const source of COMPILER_ENTRIES) {
    const mapped =
      typeof outputOptions.paths === 'function'
        ? outputOptions.paths(source)
        : outputOptions.paths?.[source];
    if (mapped) sources.add(mapped);
  }
  const owners = new Map<string, boolean>();
  for (const chunk of Object.values(bundle)) {
    if (chunk.type !== 'chunk') continue;
    for (const [id, rendered] of Object.entries(chunk.modules ?? {})) {
      const code = rendered.code;
      // Rendered code has already been tree-shaken. The presence of the
      // original module in the graph alone must never reject a build.
      if (!code || !isCompilerPackageModule(id, owners)) continue;
      const { program } = parseSync('purity-rendered.js', code);
      if (
        someAstNode(program, (node) => {
          const callee = astObject(node.callee);
          return (
            (node.type === 'NewExpression' || node.type === 'CallExpression') &&
            callee?.type === 'Identifier' &&
            callee.name === 'Function'
          );
        })
      ) {
        throw new Error(
          `[purity] strictAot: retained Purity runtime compilation in ${chunk.fileName}, module ${id}. ` +
            'Use the named html tag so Purity can compile it, include the source extension in purity({ include }), and remove client JIT calls.',
        );
      }
    }
    // External packages have no rendered module body. Inspect only imports
    // that survived in the emitted JavaScript, not original import records.
    const { program } = parseSync('purity-output.js', chunk.code, { preserveParens: false });
    if (
      retainedIifeCompiler(program, outputOptions, chunk.imports ?? []) ||
      someAstNode(
        program,
        (node) =>
          retainedJitImport(node, sources) ||
          (node.type === 'CallExpression' &&
            astObject(node.callee)?.name === 'require' &&
            requiresSource(node, sources)),
      )
    ) {
      throw externalCompilerError(chunk.fileName);
    }
  }
}

// ---------------------------------------------------------------------------
// File-system routing helpers (ADR 0019)
// ---------------------------------------------------------------------------

function normaliseRoutesOption(opt: PurityPluginOptions['routes']): RoutesOptions | null {
  if (!opt) return null;
  if (opt === true) return { dir: 'pages' };
  return opt;
}

/**
 * Recursively list every file under `dir`, returning POSIX-relative paths.
 * Returns an empty array when `dir` doesn't exist (the plugin tolerates a
 * missing routes dir so apps can wire the option in before adding pages).
 */
/**
 * Write the generated manifest source to disk if the existing content
 * differs (ADR 0032). Creates parent directories as needed. Failures
 * call `warn` and are otherwise non-fatal — the virtual module still
 * returns the source.
 */
/**
 * Build the manifest source string from a route directory. Shared by
 * the virtual-module `load()` hook and the `buildStart` eager-emit
 * path (ADR 0033). Uses the Rollup plugin context (`pluginCtx`) to
 * surface route-conflict warnings via `this.warn` when available.
 */
/**
 * Build both the runtime `.ts` source and the per-app `.d.ts` source for
 * the manifest in a single pass — used by `load()` (returns the `.ts`
 * to the bundler) and by the disk emitter (writes both when `emitTo` is
 * set, per ADRs 0032 + 0033 + 0044).
 */
function generateManifestSources(
  pluginCtx: { warn?: (m: string) => void } | null,
  dir: string,
  extensions: string[],
): { source: string; diskSource: string; types: string } {
  const files = listRouteFiles(dir);
  const manifest = buildRouteManifest(files, extensions, (pattern, kept, dropped) => {
    const msg =
      `[purity] route conflict: pattern ${JSON.stringify(pattern)} resolved by ` +
      `${JSON.stringify(kept)}; dropping ${JSON.stringify(dropped)}.`;
    if (pluginCtx && typeof pluginCtx.warn === 'function') pluginCtx.warn(msg);
    else console.warn(msg);
  });
  // Detect named `loader` exports per ADR 0022. Reads each route +
  // layout file's contents once per build (cached internally).
  const sourceCache = new Map<string, string | null>();
  const readRouteSource = (rel: string): string | null => {
    if (sourceCache.has(rel)) return sourceCache.get(rel)!;
    const abs = resolvePath(dir, rel);
    try {
      const source = readFileSync(abs, 'utf8');
      sourceCache.set(rel, source);
      return source;
    } catch {
      sourceCache.set(rel, null);
      return null;
    }
  };
  attachLoaderInfo(manifest, readRouteSource);
  attachRenderModeInfo(manifest, readRouteSource);
  // Normalize the routes dir to POSIX separators before joining. On
  // Windows the dir is a backslash-separated absolute path; `posix.join`
  // alone would leave the backslashes intact, producing mixed-separator
  // emit paths. TS dynamic imports and Vite both prefer forward slashes.
  // Gate on `path.sep` so we don't rewrite legitimate `\` characters in
  // POSIX filenames on Linux/macOS (rare but legal).
  const posixDir = pathSep === '\\' ? dir.replace(/\\/g, '/') : dir;
  const absPathFor = (filePath: string): string => posix.join(posixDir, filePath);
  return {
    source: generateRouteManifestSource(manifest, absPathFor),
    diskSource: generateRouteManifestSource(manifest, absPathFor, true),
    types: generateRouteManifestTypes(manifest, absPathFor),
  };
}

/**
 * Compute the sibling `.d.ts` path for a given on-disk `.ts` emit path
 * (ADR 0044). Replaces a trailing `.ts` with `.d.ts`; for any other
 * extension (or no extension) appends `.d.ts`.
 */
function typesPathFor(absPath: string): string {
  if (absPath.endsWith('.ts') && !absPath.endsWith('.d.ts')) {
    return absPath.slice(0, -3) + '.d.ts';
  }
  return absPath + '.d.ts';
}

/**
 * Write the `emitTo` manifest and its sibling `.d.ts`. A TypeScript emit
 * path gets the `as const` source so direct imports of the file keep the
 * literal types the `.d.ts` declares (ADR 0034); any other extension gets
 * the plain JS source.
 */
function emitManifestFiles(
  absPath: string,
  sources: { source: string; diskSource: string; types: string },
  warn: (m: string) => void,
): void {
  const typed = /\.[cm]?tsx?$/.test(absPath) && !absPath.endsWith('.d.ts');
  emitManifestToDisk(absPath, typed ? sources.diskSource : sources.source, warn);
  emitManifestToDisk(typesPathFor(absPath), sources.types, warn);
}

function emitManifestToDisk(absPath: string, source: string, warn: (m: string) => void): void {
  try {
    // No-op when the file already matches — avoid filesystem-watch loops.
    if (existsSync(absPath)) {
      try {
        if (readFileSync(absPath, 'utf8') === source) return;
      } catch {
        // Unreadable but exists — fall through and try to overwrite.
      }
    } else {
      // Ensure the parent directory exists. `node:path.dirname` handles
      // both `/` and `\` separators — the prior regex-based approach
      // (`/\/[^/]+$/`) silently failed on Windows backslash paths and
      // left the parent un-created, causing ENOENT on writeFileSync.
      const parent = dirname(absPath);
      if (parent && parent !== absPath) {
        mkdirSync(parent, { recursive: true });
      }
    }
    writeFileSync(absPath, source);
  } catch (err) {
    warn(`[purity] failed to write manifest to ${JSON.stringify(absPath)}: ${String(err)}`);
  }
}

function listRouteFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string, relPrefix: string): void => {
    const entries = readdirSync(current);
    for (const name of entries) {
      const abs = posix.join(current.replace(/\\/g, '/'), name);
      const rel = relPrefix ? posix.join(relPrefix, name) : name;
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs, rel);
      else if (st.isFile()) out.push(rel);
    }
  };
  walk(dir, '');
  return out;
}

// Match `*.server.ts`, `*.server.js`, `*.server.tsx`, `*.server.jsx` —
// optionally followed by Vite's query string (`?…`) so stripped modules also
// work when Vite tags imports with `?import` / `?worker` / etc. Hidden /
// dotfile-prefixed names match too. ADR 0018.
//
// Implemented with string indexOf + endsWith instead of a regex with
// alternation. CodeQL flagged the earlier regex as `js/polynomial-redos`
// because `tsx` and `ts` (and `jsx`/`js`) share prefixes, which makes the
// matcher backtrack on long inputs ending with mismatched chars. Plain
// suffix checks are linear and bounded.
const SERVER_SUFFIXES = ['.server.ts', '.server.tsx', '.server.js', '.server.jsx'] as const;

function isServerOnlyId(id: string): boolean {
  // Strip the optional `?query` so the suffix check sees the bare module path.
  const q = id.indexOf('?');
  const base = q === -1 ? id : id.slice(0, q);
  for (let i = 0; i < SERVER_SUFFIXES.length; i++) {
    if (base.endsWith(SERVER_SUFFIXES[i])) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Template compiler — finds html`...` and replaces with compiled functions
// ---------------------------------------------------------------------------

interface CompileResult {
  changed: boolean;
  code: string;
  map: PuritySourceMap | null;
  warnings: string[];
}

const CLIENT_HELPERS = [
  ['fl', 'flattenValue'],
  ['sw', 'swapSlot'],
  ['tx', 'writeText'],
  ['url', 'safeUrl'],
  ['tmpl', 'template'],
  ['untracked', 'untracked'],
  ['hslot', ''],
] as const;

type ClientHelper = (typeof CLIENT_HELPERS)[number][0];

const SSR_HELPERS = [
  ['esc', 'escHtml'],
  ['attr', 'escAttr'],
  ['toHtml', 'valueToHtml'],
  ['rawText', 'valueToRawText'],
  ['toAttr', 'valueToAttr'],
  ['isHtml', 'isSSRHtml'],
  ['mark', 'markSSRHtml'],
  ['element', 'ssrElement'],
] as const;

type SSRHelper = (typeof SSR_HELPERS)[number][0];

interface CompileContext {
  hoists: string[];
  execution: PurityPluginOptions['execution'];
  linker?: KernelLinker;
  sharedSlots: boolean;
  slotKinds?: ModuleBindings['slotKinds'];
  nextTplId: number;
  // Prefix of every identifier injected into the module. `__purity` unless the
  // source already mentions `__purity_`, in which case a numbered prefix that
  // the source does not contain keeps injected names from colliding with (or
  // being shadowed by) user bindings.
  prefix: string;
  id: string;
  lineStarts: number[];
  warnings: string[];
  // Templates that compiled. A file with none is left untouched.
  compiled: number;
  indexed?: boolean;
  windowed?: boolean;
  fixedWindow?: boolean;
  stableWindow?: boolean;
  elementWindow?: boolean;
  // A CSR template needs watch only when its generated factory references it.
  needsWatch: boolean;
  helpers: Set<ClientHelper>;
  ssrHelpers: Set<SSRHelper>;
  ssrHelperFallback: boolean;
  // Flipped on any compile failure (top-level OR nested). When true, we
  // must NOT strip the `html` import — the failed template stays in the
  // output and references it at runtime.
  failed: boolean;
  // True for the SSR build mode: emit string-builder factories that take
  // `__purity_h__` (ssrHelpers) instead of DOM-builders that take
  // `__purity_w__` (the watch fn).
  ssr: boolean;
  strictAot: boolean;
  hydratable: boolean;
}

/**
 * A parsed `html` tagged template. Only real TaggedTemplateExpression nodes
 * from the module AST are represented, so text inside comments or string
 * literals can never be compiled.
 */
interface HtmlTemplateNode {
  instance?: ModuleBindings;
  row?: ArrowFunctionExpression;
  display?: {
    folded: ReturnType<typeof foldStaticBindings>;
    reads: ReturnType<typeof displayReads>;
  };
  selection?: KeyedRow & { update: string };
  prepared?: { ast: FragmentNode } | { error: unknown };
  start: number;
  end: number;
  quasi: {
    quasis: Array<{ start: number; end: number; value: { raw: string } }>;
    expressions: Expression[];
  };
}

// AST keys holding TypeScript type nodes. They cannot contain html`` templates.
const TYPE_ONLY_KEYS = new Set([
  'typeAnnotation',
  'returnType',
  'typeArguments',
  'typeParameters',
  'superTypeArguments',
]);

function collectHtmlTemplates(root: unknown): HtmlTemplateNode[] {
  const found: HtmlTemplateNode[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const n = node as AstObject;
    const tag = astObject(n.tag);
    if (
      n.type === 'TaggedTemplateExpression' &&
      tag?.type === 'Identifier' &&
      tag.name === 'html'
    ) {
      found.push({
        start: n.start as number,
        end: n.end as number,
        quasi: n.quasi as HtmlTemplateNode['quasi'],
      });
    }
    for (const key of Object.keys(n)) {
      // Type positions never contain runtime expressions, so skip them.
      if (TYPE_ONLY_KEYS.has(key)) continue;
      const value = n[key];
      if (value && typeof value === 'object') visit(value);
    }
  };
  visit(root);
  // Sort by start so the binary search in renderSpan holds regardless of the
  // key order the parser uses for sibling nodes.
  found.sort((a, b) => a.start - b.start);
  return found;
}

type RenderNode =
  | HtmlTemplateNode
  | Edit
  | { start: number; end: number; list: KeyedList }
  | ({ start: number; end: number; windowed: true } & WindowHost);

// Index of the first node whose start is >= pos.
function lowerBound(nodes: RenderNode[], pos: number): number {
  let lo = 0;
  let hi = nodes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (nodes[mid]!.start < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Source text in [start, end) with every html template inside it compiled.
 * Templates nested in another template in the span are rendered by that
 * template, so they are skipped here.
 */
function renderSpan(
  source: string,
  start: number,
  end: number,
  nodes: RenderNode[],
  ctx: CompileContext,
): string {
  let out = '';
  let pos = start;
  for (let i = lowerBound(nodes, start); i < nodes.length && nodes[i]!.start < end; i++) {
    const node = nodes[i]!;
    if (node.start < pos) continue;
    out += source.slice(pos, node.start) + renderNode(node, source, nodes, ctx);
    pos = node.end;
  }
  return out + source.slice(pos, end);
}

// Security rejections and unsupported template shapes must fail the build
// instead of falling back to the runtime compiler.
function isFatalTemplateError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.message.startsWith('[Purity] Unsafe dynamic binding') ||
      err.message.startsWith('[Purity] Unsupported template'))
  );
}

function parseTemplate(node: HtmlTemplateNode): FragmentNode {
  const prepared = (node.prepared ??= { ast: parse(node.quasi.quasis.map((q) => q.value.raw)) });
  if ('error' in prepared) throw prepared.error;
  return prepared.ast;
}

// Only ordinary text slots can be initialized once. Attribute, event and
// raw-text consumers retain their own coercion and binding rules.
function ownsText(node: ASTNode, index: number): boolean {
  if (node.type === 'expression') return node.index === index;
  return (
    node.type === 'element' && !node.raw && node.children.some((child) => ownsText(child, index))
  );
}

// A bare accessor in a text slot is read by the renderer. In a property,
// event or two-way binding it can escape or be called with arbitrary data.
// Cloned templates also benefit from known callable children. Nested template results
// can be inserted once even when their parent uses a cloned template.
function childCandidates(nodes: HtmlTemplateNode[]): Expression[] {
  const slots: Expression[] = [];
  function collect(tree: ASTNode, expressions: Expression[], simple: boolean) {
    if (tree.type === 'expression') {
      const expr = expressions[tree.index];
      if (isCandidate(expr, simple)) slots.push(expr);
    } else if ((tree.type === 'element' && !tree.raw) || tree.type === 'fragment') {
      for (const child of tree.children) collect(child, expressions, simple);
    }
  }
  for (const node of nodes) {
    const expressions = node.quasi.expressions;
    if (!expressions.some((expr) => isCandidate(expr, true))) continue;
    try {
      const tree = condenseWhitespace(parseTemplate(node)) as FragmentNode;
      const root = tree.children[0];
      const simple =
        tree.children.length === 1 &&
        root.type === 'element' &&
        root.children.every((ch) => ch.type === 'text' || ch.type === 'expression');
      collect(tree, expressions, simple);
    } catch (error) {
      node.prepared = { error };
    }
  }
  return slots;
}

function isCandidate(expr: Expression, simple: boolean) {
  if (expr.type === 'TaggedTemplateExpression')
    return expr.tag.type === 'Identifier' && expr.tag.name === 'html';
  if (expr.type === 'CallExpression') return !expr.optional && expr.callee.type === 'Identifier';
  return (
    expr.type === 'Identifier' ||
    (simple &&
      expr.type === 'ArrowFunctionExpression' &&
      expr.body.type === 'CallExpression' &&
      expr.body.callee.type === 'Identifier' &&
      !expr.body.arguments.length)
  );
}

// A static inline size can seed a self-scrolling list. Extra or duplicate
// declarations need the cascade, so leave those to the usual measurement.
function visibleRows(style: string, stride: number) {
  const rules = style
    .toLowerCase()
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  if (rules.length !== 2 || !rules.some((s) => /^overflow(?:-y)?\s*:\s*(?:auto|scroll)$/.test(s)))
    return;
  for (const rule of rules) {
    const px = /^height\s*:\s*([1-9]\d{0,4})px$/.exec(rule);
    if (px) return Math.ceil(Number(px[1]) / stride);
  }
}

// Match the actual child slot, never a marker in a string, comment or sibling.
// Only allow pairs for which the runtime also makes valid spacer elements.
function windowHosts(nodes: HtmlTemplateNode[], allowGlobal: boolean, styles?: WindowStyles) {
  const hosts = new Map<number, WindowHost>();
  function visit(
    node: ASTNode,
    expressions: Expression[],
    parent?: ElementNode,
    outer?: ElementNode,
  ) {
    if (node.type !== 'element' || node.ns || node.raw || node.tag === 'template') return;
    const [child] = node.children;
    if (node.children.length === 1 && child.type === 'expression') {
      const expr = expressions[child.index];
      const { tag } = node;
      if (expr.type !== 'CallExpression' || (tag !== 'div' && tag !== 'ul' && tag !== 'tbody'))
        return;
      let marked = false;
      let height: number | undefined;
      let style: string | undefined;
      let available: string | undefined;
      for (const attr of node.attributes) {
        const name = attr.name.toLowerCase();
        if (name === 'is') return;
        if (name === 'style')
          style = style === undefined && attr.kind === 'static' ? attr.value : '';
        if (name === 'data-purity-window-height')
          available = available === undefined && attr.kind === 'static' ? attr.value : '';
        if (name === 'data-purity-row-height') {
          // Unproven hints retain the existing measured window.
          height =
            height === undefined && attr.kind === 'static' && /^[1-9]\d{0,4}$/.test(attr.value)
              ? Number(attr.value)
              : 0;
        }
        if (name !== 'data-purity-window') continue;
        if (marked || attr.kind !== 'static' || attr.value !== '') return;
        marked = true;
      }
      if (!marked) return;
      const host: WindowHost = {
        tag: tag === 'ul' ? 'li' : tag === 'tbody' ? 'tr' : 'div',
        height,
      };
      const capacity = (stride: number) => {
        if (style && tag !== 'tbody') return visibleRows(style, stride);
        if (style === undefined && styles)
          return windowCapacity(styles, node, parent, outer, stride, allowGlobal);
      };
      if (height === undefined && available === undefined && (styles || style)) {
        host.infer = (row) => {
          const stride = rowStride(row, styles);
          if (!stride) return;
          const visible = capacity(stride);
          if (visible) return { height: stride, visible };
        };
      } else if (height) {
        if (available !== undefined) {
          if (allowGlobal && /^--[a-zA-Z_][\w-]*$/.test(available)) host.visible = available;
        } else host.visible = capacity(height);
      }
      hosts.set(expr.start, host);
      return;
    }
    for (const nested of node.children) visit(nested, expressions, node, parent);
  }
  for (const node of nodes) {
    if (!node.quasi.quasis.some((q) => q.value.raw.includes('data-purity-window'))) continue;
    try {
      const tree = condenseWhitespace(parseTemplate(node)) as FragmentNode;
      for (const child of tree.children) visit(child, node.quasi.expressions);
    } catch (error) {
      node.prepared = { error };
    }
  }
  return hosts;
}

// Only read a stable record directly if every use is a call. Reject
// shadowing, aliasing, writes and nested template transformations.
// The row matcher already checked the arrow's simple parameter list.
function directRow(render: ArrowFunctionExpression, edits: RenderNode[]) {
  const [item] = render.params;
  if (item.type !== 'Identifier') return;
  const reads = new Map<number, Edit>();
  const position = render.params[2];
  let current = false;
  let templates = 0;
  if (
    someAstNode(render.body, (node) => {
      if (node.type === 'TaggedTemplateExpression') return ++templates > 1;
      if (node.type === 'UnaryExpression' && node.operator === 'delete') return true;
      if (node.type === 'CallExpression') {
        const callee = astObject(node.callee);
        if (
          callee?.type === 'Identifier' &&
          callee.start === node.start &&
          callee.name === item.name &&
          !node.optional &&
          !astList(node.arguments).length &&
          !node.typeArguments
        )
          // Preserve the identifier at statement boundaries and separate
          // adjacent tokens (for example, item()instanceof Record).
          reads.set(Number(callee.start), {
            start: Number(node.start),
            end: Number(node.end),
            out: item.name + ' ',
          });
      }
      if (
        node.type === 'Identifier' &&
        position?.type === 'Identifier' &&
        node.name === position.name
      )
        current = true;
      return (
        node.type === 'Identifier' && node.name === item.name && !reads.has(Number(node.start))
      );
    })
  )
    return;
  for (const read of reads.values()) edits.push(read);
  return current ? 2 : 1;
}

function canInline(bindings: ModuleBindings, node: HtmlTemplateNode, prefix: string) {
  return (
    prefix === '__purity' &&
    !['document', 'String', 'Array', 'Object'].some((name) => bindings.shadowed(name, node.start))
  );
}

function indexLists(
  bindings: ModuleBindings,
  nodes: HtmlTemplateNode[],
  hosts: ReadonlyMap<number, WindowHost> | undefined,
  ctx: CompileContext,
): RenderNode[] {
  const directRows = !ctx.execution && ctx.strictAot && !ctx.ssr && !ctx.hydratable;
  const { rows, lists, windows } = keyedSelections(bindings, hosts);
  const extra: RenderNode[] = [];
  const directHosts = new Set<number>();
  for (const node of nodes) {
    const candidate = rows.get(node.start);
    const viewport = windows.get(node.start);
    if ((!candidate && !viewport) || (node.prepared && 'error' in node.prepared)) continue;
    try {
      const ast = condenseWhitespace(parseTemplate(node)) as FragmentNode;
      const root = ast.children[0];
      if (
        ast.children.length !== 1 ||
        root?.type !== 'element' ||
        root.ns ||
        root.tag.includes('-') ||
        root.tag.toLowerCase() === 'template' ||
        root.attributes.some((attr) => attr.name.toLowerCase() === 'is')
      )
        continue;
      const update = candidate && selectionUpdate(root.attributes, candidate);
      if (candidate && update) {
        // A proven direct return and a property-only key contain no other templates
        // after this tag. Own the tail so nested each() calls still use one edit.
        candidate.keyText = candidate.keyText?.filter((slot) => ownsText(root, slot));
        node.selection = { ...candidate, update };
        node.end = candidate.call.end;
      }
      if (viewport && root.tag === viewport.tag) {
        // Replacing only the identifier preserves generics, nested templates,
        // and the indexed selection callback appended to the same call.
        const inferred = viewport.infer?.(root);
        const direct = inferred && directRows ? directRow(viewport.render, extra) : undefined;
        if (direct) {
          node.instance = bindings;
          node.row = viewport.render;
          directHosts.add(viewport.callee.start);
          // The window call precedes its row in the output. Plan once here
          // so the lifecycle and the emitted DOM writes use the same proof.
          const [item] = viewport.render.params;
          if (
            direct === 1 &&
            !node.selection &&
            viewport.fields &&
            item.type === 'Identifier' &&
            !item.name.startsWith('_') &&
            canInline(bindings, node, ctx.prefix)
          ) {
            const { expressions } = node.quasi;
            const folded = foldStaticBindings(ast, expressions);
            const remaining = folded ? folded.slots.map((i) => expressions[i]) : expressions;
            node.display = {
              folded,
              reads: displayReads(
                folded?.ast ?? ast,
                remaining,
                viewport.fields,
                item.name,
                bindings.standardString,
              ),
            };
          }
        }
        extra.push({
          start: viewport.callee.start,
          end: viewport.callee.end,
          windowed: true,
          tag: viewport.tag,
          height: inferred?.height ?? viewport.height,
          visible: inferred?.visible ?? viewport.visible,
          stable: !!inferred,
          direct:
            node.display?.reads &&
            bindings.standardDOM &&
            viewport.render.body.type === 'TaggedTemplateExpression'
              ? 3
              : direct,
        });
      }
    } catch (error) {
      node.prepared = { error };
    }
  }
  if (!lists.length && !extra.length) return nodes;
  if (directHosts.size) {
    for (const node of nodes) {
      if (node.quasi.expressions.some((e) => directHosts.has(e.start))) node.instance = bindings;
    }
  }
  // Start at the exact state read. The argument prefix stays intact, and
  // later callbacks may themselves contain lists or tagged templates.
  const combined: RenderNode[] = [...nodes, ...extra];
  for (const list of lists)
    combined.push({ start: list.selectedRead.start, end: list.call.end, list });
  return combined.sort((a, b) => a.start - b.start);
}

function selectionLiteral(value: string | number): string {
  return JSON.stringify(value).replace(
    /[<>\u2028\u2029]/g,
    (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}

function choice({ active, inactive }: KeyedRow['bindings'][number] | KeyedList) {
  return `on?${selectionLiteral(active)}:${selectionLiteral(inactive)}`;
}

// Reflected properties can overwrite the same DOM attribute. Keep competing
// bindings in their original evaluation order, including ARIA reflection.
function selectionUpdate(attrs: AttributeNode[], row: KeyedRow) {
  let update = '';
  for (const binding of row.bindings) {
    const attr = attrs.find((a) => a.kind !== 'static' && a.index === binding.slot);
    if (!attr) return;
    const { name, kind } = attr;
    const target = bindingTarget(name);
    if (attrs.some((a) => a !== attr && bindingTarget(a.name) === target)) return;
    const strings = typeof binding.active === 'string' && typeof binding.inactive === 'string';
    if (
      kind === 'dynamic' &&
      ((strings && /^(class|aria-selected|aria-pressed|aria-current)$/.test(name)) ||
        name === 'tabindex')
    )
      update += `el.setAttribute("${name}",${choice(binding)});`;
    else if (
      (kind === 'prop' || kind === 'reactive-prop') &&
      ((name === 'tabIndex' &&
        typeof binding.active === 'number' &&
        typeof binding.inactive === 'number') ||
        (name === 'className' && strings))
    )
      update += `el.${name}=${choice(binding)};`;
    else return;
  }
  return update;
}

function selectionTail(
  source: string,
  selection: KeyedRow | KeyedList,
  update: string,
  ctx: CompileContext,
) {
  const { call, selected } = selection;
  const p = ctx.prefix;
  if (!ctx.indexed) {
    ctx.indexed = true;
    ctx.needsWatch = true;
    // Map uses SameValueZero. NaN never matches the source's strict equality.
    ctx.hoists.push(`function ${p}_select__(read,write){return get=>{
      let last=read.peek();
      return ${p}_watch__(()=>{
        const next=read();
        if(next===last)return;
        const before=last===last&&get(last),after=next===next&&get(next);
        if(before)write(before,false);
        if(after)write(after,true);
        last=next;
      })
    }}`);
  }
  let pos = skipWsAndComments(source, call.arguments.at(-1)!.end);
  while (pos < call.end - 1 && source[pos] === ')') pos = skipWsAndComments(source, pos + 1);
  const pad = call.arguments.length === 2 || 'getter' in selection ? 'void 0,' : '';
  return `${source[pos] === ',' ? '' : ','}${pad}${p}_select__(${selected},(el,on)=>{${update}}))`;
}

function renderNode(
  node: RenderNode,
  source: string,
  nodes: RenderNode[],
  ctx: CompileContext,
): string {
  if ('out' in node) return node.out;
  if ('windowed' in node) {
    if (node.height) {
      const host = node.tag === 'tr' ? ',"tbody"' : node.tag === 'li' ? ',"ul"' : '';
      let visible = node.visible;
      if (typeof visible === 'string') {
        // A registered root length resolves responsive CSS without measuring
        // the detached tree. Unsupported or unresolved values keep the default.
        const value = `globalThis.getComputedStyle(globalThis.document.documentElement).getPropertyValue(${JSON.stringify(visible)})`;
        visible = `globalThis.Math.ceil(${value}.match(/^(\\d+(?:\\.\\d+)?)px$/)?.[1]/${node.height})`;
      } else if (typeof visible === 'object') visible = visible.expression;
      if (node.stable) {
        const args = `${node.height}${host || ',void 0'},${visible ?? 'void 0'}`;
        if (node.direct === 3) {
          const update = `${ctx.prefix}_elements__`;
          if (!ctx.elementWindow) ctx.hoists.push(elementWindow(update));
          ctx.elementWindow = true;
          return `${ctx.prefix}_element__(${args},${update})`;
        }
        const slide = `${ctx.prefix}_slide__`;
        if (!ctx.stableWindow) ctx.hoists.push(windowSlide(slide));
        ctx.stableWindow = true;
        const mode = node.direct ? `,${node.direct}` : '';
        return `${ctx.prefix}_stable__(${args},${slide}${mode})`;
      }
      ctx.fixedWindow = true;
      const args = visible ? `${host || ',void 0'},${visible}` : host;
      return `${ctx.prefix}_fixed__(${node.height}${args})`;
    }
    ctx.windowed = true;
    return `${ctx.prefix}_window__`;
  }
  if (!('list' in node)) return renderTemplate(node, source, nodes, ctx);
  const { list } = node;
  const tail = renderSpan(source, list.selectedRead.end, list.call.end - 1, nodes, ctx);
  return (
    `${list.selected}.peek()${tail}` +
    selectionTail(source, list, `el.className=${choice(list)};`, ctx)
  );
}

// Only the hydratable client needs a module-wide decision. Cache the parsed
// templates up to the threshold and surface failures in normal source order,
// including skipping nested templates if their containing template failed.
function useSharedSlots(nodes: HtmlTemplateNode[]): boolean {
  let slots = 0;
  let skipUntil = -1;
  for (const node of nodes) {
    if (node.start < skipUntil) continue;
    try {
      const ast = parseTemplate(node);
      slots += countHydrationSlots(ast);
      if (slots >= 2) return true;
    } catch (error) {
      node.prepared = { error };
      skipUntil = node.end;
    }
  }
  return false;
}

// Under a colliding prefix, bind the factory's free helper names as parameters.
// All user expressions are evaluated outside the generated factory.
function bindClient(
  { code: body, helpers: used }: { code: string; helpers: Set<ClientHelper> },
  ctx: CompileContext,
): string {
  for (const name of used) ctx.helpers.add(name);
  if (ctx.prefix === '__purity' || !used.size) return body;
  const helpers = [...used];
  return `((${helpers.map((name) => `__purity_${name}__`).join(', ')}) => (${body}))(${helpers.map((name) => `${ctx.prefix}_${name}__`).join(', ')})`;
}

/**
 * Compile one html`` template to its runtime factory call. A template whose
 * parse or codegen fails is left as written and the file is marked failed.
 */
function renderTemplate(
  node: HtmlTemplateNode,
  source: string,
  nodes: RenderNode[],
  ctx: CompileContext,
): string {
  const { quasis, expressions } = node.quasi;
  let fnBody: string;
  let plan: ReturnType<typeof planBindings> | undefined;
  let folded: ReturnType<typeof foldStaticBindings>;
  let hydrateBody: string | undefined;
  let needsWatch = false;
  const bindings = node.instance;
  const inline = bindings && canInline(bindings, node, ctx.prefix);
  const once = node.display?.reads;
  try {
    const ast = parseTemplate(node);
    if (ctx.ssr) {
      const server = generateSSR(ast, { metadata: true });
      // A generator returning only source cannot declare its helper contract.
      if (typeof server === 'string') {
        fnBody = server;
        ctx.ssrHelperFallback = true;
      } else {
        fnBody = server.code;
        for (const name of server.helpers) {
          if (SSR_HELPERS.some(([known]) => name === known)) ctx.ssrHelpers.add(name);
          else ctx.ssrHelperFallback = true;
        }
      }
    } else {
      // Keep the server's marker and adoption contract intact. Selection
      // plans still address original source slots.
      if (!ctx.hydratable)
        folded = node.display ? node.display.folded : foldStaticBindings(ast, expressions);
      const tree = folded?.ast ?? ast;
      const remaining = folded ? folded.slots.map((i) => expressions[i]) : expressions;
      if (ctx.execution) plan = planBindings(tree, remaining, ctx.execution === 'wasm');
      // Use the original source slots to classify indexed rows. Object keys
      // can defer String coercion, so their text still needs both paths.
      const getters = ctx.hydratable
        ? undefined
        : remaining.map((expr, index) => {
            const i = folded ? folded.slots[index] : index;
            // The fragment path appends a finished Node, with no placeholder.
            if (once) return once[index].textNode ? 'fragment' : false;
            if (node.selection?.bindings.some((binding) => binding.slot === i)) return false;
            if (node.selection?.keyText?.includes(i)) return;
            return ctx.slotKinds?.get(expr.start) ?? getterKind(expr);
          });
      const groups = plan ? { bindingGroups: plan.bindingGroups } : undefined;
      const create = generateLinked(tree, {
        metadata: true,
        ...groups,
        // An expression inside a comment still runs even without a DOM slot.
        cloneElement: !!folded || !!once,
        getters,
      });
      fnBody = bindClient(create, ctx);
      needsWatch = !ctx.hydratable && create.watch;
      if (ctx.hydratable) {
        const hydrate = generateHydrateLinked(ast, {
          ...groups,
          sharedSlots: ctx.sharedSlots,
          metadata: true,
        });
        hydrateBody = bindClient(hydrate, ctx);
      }
    }
  } catch (err) {
    // Security failures must not fall back to an uncompiled template.
    if (isFatalTemplateError(err) && !ctx.strictAot) throw err;
    ctx.failed = true;
    const { line, column } = offsetToLineCol(ctx.lineStarts, node.start);
    const msg = err instanceof Error ? err.message : String(err);
    ctx.warnings.push(
      `[purity] ${ctx.id}:${line + 1}:${column + 1} — failed to compile html\`\`: ${msg}`,
    );
    return source.slice(node.start, node.end);
  }

  // Hoist the compiled-template factory to module scope so the IIFE (and its
  // document.createElement('template') / innerHTML parse) only runs once per
  // file, not per call from inside a loop or arrow fn.
  ctx.compiled++;
  ctx.needsWatch ||= needsWatch;
  const p = ctx.prefix;
  const tplVar = `${p}_tpl_${ctx.nextTplId++}`;
  const reads = inline && needsWatch ? new Map<number, string>() : undefined;
  const hoist = ctx.hoists.push('') - 1;
  if (hydrateBody !== undefined) ctx.hoists.push(`const ${tplVar}_hydrate = ${hydrateBody};`);

  // OXC includes `${` and `}` in TypeScript quasi spans but excludes them in
  // JavaScript spans. Retain the original text outside lowered getter bodies.
  const slots: string[] = [];
  const count = folded ? folded.slots.length : expressions.length;
  for (let index = 0; index < count; index++) {
    const i = folded ? folded.slots[index] : index;
    if (once) {
      const {
        value: { start, end },
        textNode,
      } = once[index];
      const value = renderSpan(source, start, end, nodes, ctx);
      slots.push(textNode ? `document.createTextNode(${value})` : `(${value})`);
      continue;
    }
    let start = quasis[i]!.end;
    let end = quasis[i + 1]!.start;
    if (source.startsWith('${', start)) {
      start += 2;
      end--;
    }
    // Each interpolation is one array element even when it is a sequence
    // expression such as `${a, b}`.
    const kernel = plan?.kernels.get(index);
    const value = kernel
      ? (ctx.linker ??= new KernelLinker(p, ctx.hoists)).render(kernel, source, start, end)
      : renderSpan(source, start, end, nodes, ctx);
    if (node.selection?.bindings.some((binding) => binding.slot === i)) {
      // Only the list-level effect tracks selection.
      ctx.helpers.add('untracked');
      slots.push(`${p}_untracked__(${value})`);
    } else if (!ctx.hydratable && node.selection?.keyText?.includes(i)) {
      // A primitive key is stable for this row's lifetime. Object coercion
      // can itself read signals. Hydration must also repair stale SSR text.
      const key = `${p}_key__`;
      // keyRead is the compiler's own item() or item().field projection.
      const keyRead = node.row ? node.selection.keyRead.replace('()', '') : node.selection.keyRead;
      slots.push(
        `${p}_untracked__(()=>{const ${key}=${keyRead};return ${key}!==null&&(typeof ${key}==="object"||typeof ${key}==="function")?()=>String(${keyRead}):String(${key})})`,
      );
    } else {
      slots.push(`(${value})`);
      const expr = expressions[i];
      if (
        reads &&
        expr.type === 'ArrowFunctionExpression' &&
        !expr.async &&
        !expr.params.length &&
        expr.body.type !== 'BlockStatement' &&
        !someAstNode(
          expr.body,
          (n) =>
            isFunctionNode(n) ||
            n.type === 'TaggedTemplateExpression' ||
            n.type === 'ClassExpression' ||
            n.type === 'ThisExpression' ||
            n.type === 'Super' ||
            n.type === 'MetaProperty' ||
            (n.type === 'Identifier' && /^(?:_|v\d+$|arguments$|eval$)/.test(String(n.name))),
        )
      )
        reads.set(index, `(${renderSpan(source, expr.body.start, expr.body.end, nodes, ctx)})`);
    }
  }
  const specialized =
    bindings &&
    (reads || once) &&
    windowInstance(
      fnBody,
      tplVar,
      slots,
      reads,
      (index) => {
        const expr = expressions[folded ? folded.slots[index] : index];
        return expr.type === 'Identifier' && !!bindings.fromState(expr.name, expr.start, node);
      },
      ctx.hoists,
      // A bare expression body can become a block. Parenthesized templates,
      // local predicates and generated-name collisions keep a separate scope.
      node.row?.body.type === 'TaggedTemplateExpression' &&
        node.row.params.every(
          (param) => param.type === 'Identifier' && !param.name.startsWith('_'),
        ) &&
        /=>\s*$/.test(source.slice(node.row.start, node.start)) &&
        node.row.end === node.row.body.end,
    );
  if (!specialized) ctx.hoists[hoist] = `const ${tplVar} = ${fnBody};`;
  const rendered =
    specialized ||
    (ctx.ssr
      ? `${tplVar}([${slots.join(', ')}], ${p}_h__)`
      : ctx.hydratable
        ? `${p}_renderCompiled__(${tplVar}, ${tplVar}_hydrate, [${slots.join(', ')}])`
        : slots.length
          ? `${tplVar}([${slots.join(', ')}]${needsWatch ? `, ${p}_watch__` : ''})`
          : `${tplVar}()`);
  const { selection } = node;
  if (!selection) return rendered;
  return (
    rendered +
    source.slice(selection.template.end, selection.call.end - 1) +
    selectionTail(source, selection, selection.update, ctx)
  );
}

type ModuleLang = 'ts' | 'tsx' | 'jsx';

const MODULE_LANG_BY_EXT: Record<string, ModuleLang> = {
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.js': 'jsx',
  '.mjs': 'jsx',
  '.cjs': 'jsx',
  '.jsx': 'jsx',
};

// Grammar for a module id, or undefined when the id is a raw non-JS container.
//
// JS/TS files are modules by extension. Other formats (for example a Vue
// single-file component) reach this transform as raw source. A container
// plugin such as @vitejs/plugin-vue then emits each script as a virtual
// submodule, e.g. `Card.vue?vue&type=script&setup=true&lang.ts`, and that
// pure-JS submodule is the only code purity compiles.
function moduleLangOf(id: string): ModuleLang | undefined {
  const q = id.indexOf('?');
  const filename = q === -1 ? id : id.slice(0, q);
  const dot = filename.lastIndexOf('.');
  const ext = dot === -1 ? '' : filename.slice(dot).toLowerCase();
  const moduleLang = MODULE_LANG_BY_EXT[ext];
  if (moduleLang) return moduleLang;
  if (q === -1) return undefined;
  const params = id.slice(q + 1).split('&');
  if (!params.includes('type=script')) return undefined;
  const lang = params.find((p) => p.startsWith('lang.'))?.slice('lang.'.length);
  return lang === 'ts' ? 'ts' : lang === 'tsx' ? 'tsx' : 'jsx';
}

function compileTemplates(
  source: string,
  id: string,
  ssr: boolean,
  strictAot: boolean,
  hydratable: boolean,
  execution?: PurityPluginOptions['execution'],
  keyedSelection = false,
  windowedEach = false,
  filters: FilterMode = false,
  styleRoot?: string,
  context?: PurityHookContext | null,
): CompileResult {
  const warnings: string[] = [];
  const lineStarts = buildLineStarts(source);
  const filename = id.split('?')[0]!;

  const lang = moduleLangOf(id);
  if (lang === undefined) return { changed: false, code: source, map: null, warnings };
  const { program, errors } = parseSync(filename, source, { lang, preserveParens: false });
  if (errors.length > 0) {
    // A list-only optimization must not turn a syntax diagnostic from a later
    // transform into a strict template compilation failure.
    if (!source.includes('html`')) return { changed: false, code: source, map: null, warnings };
    // Syntax errors are reported by Vite itself. Do not guess at templates.
    const { line, column } = offsetToLineCol(lineStarts, errors[0]?.labels?.[0]?.start ?? 0);
    warnings.push(
      `[purity] ${id}:${line + 1}:${column + 1} — could not parse module; html\`\` templates were not compiled: ${errors[0]?.message ?? 'invalid syntax'}`,
    );
    return { changed: false, code: source, map: null, warnings };
  }

  const nodes = collectHtmlTemplates(program);
  // Identifiers may be spelled with Unicode escapes (`__purity_tpl_0`), so
  // look for the prefix in the source with escapes decoded.
  const decoded = source.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (raw, a, b) => {
    const point = parseInt(a ?? b, 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : raw;
  });
  let prefix = '__purity';
  for (let n = 0; decoded.includes(`${prefix}_`); n++) prefix = `__purity${n}`;
  // Kernels live at module scope. Conservatively skip lowering for any
  // declaration or import of globalThis, including destructuring and escapes.
  if (
    !ssr &&
    execution === 'wasm' &&
    decoded.includes('globalThis') &&
    someAstNode(program, (n) => bindsName(n.id, 'globalThis') || bindsName(n.local, 'globalThis'))
  ) {
    execution = 'js';
  }
  const styles =
    windowedEach && styleRoot ? readWindowStyles(program, id, styleRoot, context) : undefined;
  const hosts = windowedEach
    ? windowHosts(nodes, !decoded.includes('globalThis'), styles)
    : undefined;
  const slots = !ssr && !hydratable && strictAot ? childCandidates(nodes) : [];
  const bindings =
    filters || keyedSelection || hosts?.size || slots.length
      ? analyzeBindings(program, keyedSelection, !!hosts?.size, slots, filters)
      : undefined;
  const ctx: CompileContext = {
    hoists: [],
    execution,
    slotKinds: bindings?.slotKinds,
    sharedSlots: !ssr && hydratable && useSharedSlots(nodes),
    nextTplId: 0,
    prefix,
    failed: false,
    ssr,
    strictAot,
    hydratable,
    id,
    lineStarts,
    warnings,
    compiled: 0,
    needsWatch: false,
    helpers: new Set(),
    ssrHelpers: new Set(),
    ssrHelperFallback: false,
  };
  const renderNodes = bindings?.candidates.length ? indexLists(bindings, nodes, hosts, ctx) : nodes;
  const edits: Edit[] = [];
  let lastEnd = -1;
  for (const node of renderNodes) {
    // Templates nested in an outer one are rendered by that outer template.
    if (node.start < lastEnd) continue;
    edits.push({
      start: node.start,
      end: node.end,
      out: renderNode(node, source, renderNodes, ctx),
    });
    lastEnd = node.end;
  }

  const beforeFilters = edits.length;
  if (bindings?.computes.length) refineFilters(bindings, source, prefix, edits, ctx.hoists);
  if (ctx.compiled === 0 && !ctx.indexed && edits.length === beforeFilters) {
    return { changed: false, code: source, map: null, warnings };
  }

  if (ctx.helpers.has('hslot')) {
    // Rewrite only the linked identifiers. Runtime brand names are fixed.
    ctx.hoists.unshift(
      hydrationSlotHelper.replace(/__purity_(hslot|hscratch|sw)__/g, `${prefix}_$1__`),
    );
  }

  // Preserve the order of user imports, including imports after statements.
  // Hoists must nevertheless precede executable statements that use them.
  const helperImports = CLIENT_HELPERS.filter(([name]) => name !== 'hslot' && ctx.helpers.has(name))
    .map(([name, exported]) => `${exported} as ${prefix}_${name}__`)
    .join(', ');
  const helperImport = helperImports
    ? `import { ${helperImports} } from '@purityjs/core/csr-runtime';\n`
    : '';
  const ssrImports = SSR_HELPERS.filter(([name]) => ctx.ssrHelpers.has(name));
  const ssrRuntimeImport = ctx.ssrHelperFallback
    ? `import { ssrHelpers as ${prefix}_h__ } from '@purityjs/ssr/runtime';\n`
    : `import { ${ssrImports.map(([name, exported]) => `${exported} as ${prefix}_ssr_${name}__`).join(', ')} } from '@purityjs/ssr/runtime';\n`;
  const ssrRuntimeInit =
    ssr && !ctx.ssrHelperFallback
      ? `const ${prefix}_h__ = { ${ssrImports.map(([name]) => `${name}: ${prefix}_ssr_${name}__`).join(', ')} };\n`
      : '';
  const watchImport = ctx.needsWatch
    ? `import { watchEffectInternal as ${prefix}_watch__ } from '@purityjs/core/csr-runtime';\n`
    : '';
  const windows = [];
  if (ctx.windowed) windows.push(`virtualEach as ${prefix}_window__`);
  if (ctx.fixedWindow) windows.push(`fixedEach as ${prefix}_fixed__`);
  if (ctx.stableWindow) windows.push(`stableEach as ${prefix}_stable__`);
  if (ctx.elementWindow) windows.push(`elementEach as ${prefix}_element__`);
  const windowImport = windows.length
    ? `import { ${windows.join(', ')} } from '@purityjs/core/virtual';\n`
    : '';
  const runtimeImport = ssr
    ? `${ssrRuntimeImport}import '@purityjs/ssr';\n`
    : hydratable && ctx.compiled
      ? `import { renderCompiledTemplateAot as ${prefix}_renderCompiled__ } from '@purityjs/core/runtime';\n${watchImport}${helperImport}`
      : watchImport + helperImport + windowImport;
  /* v8 ignore next -- edits.length > 0 implies at least one hoist was pushed */
  const hoistsBlock = ctx.hoists.length > 0 ? `${ctx.hoists.join('\n')}\n` : '';
  const hoistPos = findHoistInsertionOffset(source, program);
  const importPos = program.body.some((node) => node.type === 'ImportDeclaration')
    ? findImportInsertionOffset(source, program)
    : hoistPos;
  if (importPos === hoistPos) {
    edits.push({
      start: importPos,
      end: importPos,
      out: '\n' + runtimeImport + ssrRuntimeInit + hoistsBlock,
    });
  } else {
    edits.push({ start: importPos, end: importPos, out: '\n' + runtimeImport });
    edits.push({ start: hoistPos, end: hoistPos, out: '\n' + ssrRuntimeInit + hoistsBlock });
  }

  // Removing `html` from `@purityjs/core/jit` import statements — but ONLY when
  // every template compiled. If any failed, the failed `html\`\`` is left in
  // the output as runtime code and still needs the import to resolve.
  if (ctx.compiled && !ctx.failed) edits.push(...findHtmlImportEdits(source, program));

  // Sort: by start ASC, then by length ASC (insertions before replacements at
  // the same offset). Stable order for same-start same-length is fine.
  edits.sort((a, b) => a.start - b.start || a.end - a.start - (b.end - b.start));

  const { code, map } = applyEdits(source, edits, lineStarts, id);
  return { changed: true, code, map, warnings };
}

function lineCommentEnd(code: string, pos: number): number {
  while (pos < code.length && !/[\n\r\u2028\u2029]/.test(code[pos]!)) pos++;
  return pos;
}

/**
 * Skip whitespace, block comments, and line comments
 * starting at `pos`. Returns the next non-trivia offset. Unterminated block
 * comments fall through to the end of input — the caller's structural check
 * will then bail naturally.
 */
function skipWsAndComments(code: string, pos: number): number {
  let p = pos;
  while (p < code.length) {
    const c = code[p];
    if (/\s/.test(c!)) {
      p++;
      continue;
    }
    if (c === '/' && p + 1 < code.length) {
      const c2 = code[p + 1];
      if (c2 === '*') {
        const close = code.indexOf('*/', p + 2);
        if (close === -1) return code.length;
        p = close + 2;
        continue;
      }
      if (c2 === '/') {
        p = lineCommentEnd(code, p + 2);
        continue;
      }
    }
    break;
  }
  return p;
}

/** Strip only the compiled binding, using the module's parsed import ranges. */
function findHtmlImportEdits(code: string, program: Program): Edit[] {
  const edits: Edit[] = [];
  for (const node of program.body) {
    if (
      node.type !== 'ImportDeclaration' ||
      node.importKind === 'type' ||
      !COMPILER_ENTRIES.includes(node.source.value)
    )
      continue;
    const named = node.specifiers.filter((specifier) => specifier.type === 'ImportSpecifier');
    const index = named.findIndex(
      (specifier) =>
        specifier.importKind !== 'type' &&
        specifier.local.name === 'html' &&
        (specifier.imported.type === 'Identifier'
          ? specifier.imported.name
          : specifier.imported.value) === 'html',
    );
    if (index === -1) continue;
    const specifier = named[index]!;
    if (node.specifiers.length === 1) {
      edits.push({ start: node.start, end: node.end, out: '' });
    } else if (named.length === 1) {
      // The default binding remains. Remove its comma and the named clause.
      let close = skipWsAndComments(code, specifier.end);
      if (code[close] === ',') close = skipWsAndComments(code, close + 1);
      edits.push({ start: node.specifiers[0]!.end, end: close + 1, out: '' });
    } else {
      edits.push({ start: specifier.start, end: specifier.end, out: '' });
      // Trivia may contain commas/braces; scan only between parsed bindings.
      const after = skipWsAndComments(code, specifier.end);
      const comma = code[after] === ',' ? after : skipWsAndComments(code, named[index - 1]!.end);
      edits.push({ start: comma, end: comma + 1, out: '' });
    }
  }
  return edits;
}

function findImportInsertionOffset(code: string, program: Program): number {
  let end = program.hashbang?.end ?? 0;
  let hasImport = false;
  for (const node of program.body) {
    if (node.type === 'ImportDeclaration') {
      end = node.end;
      hasImport = true;
    }
  }
  if (!hasImport) return end;
  // Keep a same-line import comment before the insertion. Leading comments
  // on the next statement (including PURE annotations) must stay with it.
  let tail = end;
  while (tail < code.length && /[^\S\r\n\u2028\u2029]/.test(code[tail]!)) tail++;
  return code.startsWith('//', tail) ? lineCommentEnd(code, tail + 2) : end;
}

function findHoistInsertionOffset(code: string, program: Program): number {
  let end = program.hashbang?.end ?? 0;
  let inDirectives = true;
  let hasBoundary = false;
  for (const node of program.body) {
    if (inDirectives && node.type === 'ExpressionStatement' && typeof node.directive === 'string') {
      end = node.end;
      hasBoundary = true;
      continue;
    }
    inDirectives = false;
    if (node.type !== 'ImportDeclaration') break;
    end = node.end;
    hasBoundary = true;
  }
  if (!hasBoundary) return end;
  // Preserve a same-line comment on the preceding directive or import.
  let tail = end;
  while (tail < code.length && /[^\S\r\n\u2028\u2029]/.test(code[tail]!)) tail++;
  return code.startsWith('//', tail) ? lineCommentEnd(code, tail + 2) : end;
}

export type { LayoutEntry, RouteEntry } from './routes.ts';
export type { RouteParams } from './route-params.ts';
export type { LoaderDataOf, LoaderDataOfEntry } from './loader-data-of.ts';

export default purity;
