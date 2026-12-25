// ---------------------------------------------------------------------------
// Purity Compiler — Code Generator
//
// Client templates take one of three paths:
//   Static: built once with DOM APIs into a <template> (no innerHTML, so no
//     Trusted Types sink and no parser rewrites), cloneNode per instance.
//   Simple (one element whose children are text/expressions): createElement
//     per instance, with text-only update code (measurably faster updates).
//   Dynamic: innerHTML with markers parsed once into a <template>, cloneNode
//     per instance, then positional paths (firstChild/nextSibling) to reach
//     dynamic parts — no TreeWalker search.
// ---------------------------------------------------------------------------

import type { ASTNode, AttributeNode, ElementNode, FragmentNode } from './ast.ts';
import { VOID_TAGS as VOID } from './parser.ts';
import { escAttr as escapeAttr, escHtml as escapeHtml } from './escape.ts';

/** Linkage information requested by build tools. JIT callers only need source. */
interface ClientDependencies {
  helpers: Set<'fl' | 'sw' | 'url' | 'tmpl' | 'hslot'>;
  watch: boolean;
}

type ClientFactory = ClientDependencies & { code: string };
type SSRHelper = 'mark' | 'toHtml' | 'toAttr' | 'rawText' | 'element';
type SSRFactory = { code: string; helpers: Set<SSRHelper> };
type WithMetadata = { metadata: true };
type ClientOptions = WithMetadata & {
  /** AOT may fold all bindings of a single element. Preserve its return type. */
  cloneElement?: boolean;
  /** Client-only AOT marks getters (true) and initial string/number writes
   * (false). Unknown slots and hydration retain runtime dispatch. */
  getters?: readonly (boolean | undefined)[];
  /** Optional build-time group ID per interpolation. Adjacent reactive
   * bindings with equal IDs share a watcher, in original evaluation order. */
  bindingGroups?: readonly number[];
};

// JSON quoting protects JavaScript syntax; HTML delimiters must also be escaped
// when a caller embeds generated code in an inline script. This only runs at
// compile time, and evaluating the literal preserves the original string.
function jsString(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// ---------------------------------------------------------------------------
// Codegen safety contract — relevant for the GitHub Advanced Security
// "code injection" finding on the function-string returns below.
//
// The codegen emits JS source that is later run via `new Function()` in
// compile.ts. Every value spliced into that source is constrained at
// emission time:
//
//   * Tag names and attribute names come from the parsed AST and pass
//     through assertSafeName below before any interpolation. The regex
//     [a-zA-Z_][\w-]* disallows everything that could escape an
//     identifier or single-quoted string — no dots, brackets, quotes,
//     parentheses, semicolons, whitespace, or control chars. Anything
//     non-conforming throws at compile time.
//   * Names are additionally passed through jsString at every
//     emission site (qname / qevt / json-quoted tag), and used as
//     bracket-notation property keys (`_e[${qname}]`) rather than dot
//     access. Layered defense: even if the regex were ever loosened,
//     the splices still produce well-formed string literals.
//   * String LITERAL values (text content, attribute values) are
//     JSON quoted and HTML-delimiter escaped by jsString before splicing.
//   * Variables like `_v[N]`, `_av${id}`, `_n${id}` are framework-
//     internal identifiers, not user data.
//
// CodeQL's code-injection analysis cannot follow the validated-name contract
// in every emitter, so the relevant return statements carry a per-line
// suppression directive pointing back here.
// ---------------------------------------------------------------------------

const SAFE_NAME = /^[a-zA-Z_][\w-]*$/;
function assertSafeName(name: string, kind: string): void {
  if (!SAFE_NAME.test(name)) throw new Error(`[Purity] Invalid ${kind} name: "${name}"`);
}

function assertSafeBinding(name: string, kind: string): void {
  assertSafeName(name, 'attribute');
  if (kind !== 'event' && (/^on/i.test(name) || name.toLowerCase() === 'srcdoc')) {
    throw new Error(
      `[Purity] Unsafe dynamic binding "${name}"; use @event listeners or explicit DOM APIs for trusted HTML.`,
    );
  }
}

const UNSAFE_SCRIPT_BINDING =
  '[Purity] Unsafe dynamic binding in <script>; keep code static and serialize data separately.';

function assertSafeScriptContent(node: ASTNode, inScript = false): void {
  if (node.type === 'expression' && inScript) {
    // HTML escaping cannot make data safe as JavaScript source in a raw-text element.
    throw new Error(UNSAFE_SCRIPT_BINDING);
  }
  if (node.type !== 'element' && node.type !== 'fragment') return;
  const script = inScript || (node.type === 'element' && node.tag.toLowerCase() === 'script');
  if (script && node.type === 'element') {
    for (const attr of node.attributes) {
      if (
        attr.kind !== 'static' &&
        /^(?:innerhtml|outerhtml|text|textcontent|innertext)$/i.test(attr.name)
      ) {
        throw new Error(UNSAFE_SCRIPT_BINDING);
      }
    }
  }
  for (const child of node.children) assertSafeScriptContent(child, script);
}

const URL_BINDINGS = new Set(
  'href src action formaction poster background cite data codebase manifest longdesc profile usemap'.split(
    ' ',
  ),
);

function safeBindingValue(name: string, expr: string, deps?: ClientDependencies): string {
  if (!URL_BINDINGS.has(name.toLowerCase())) return expr;
  deps?.helpers.add('url');
  // Escape-only attribute binding does not stop executable URL schemes.
  // Return the checked string so stateful toString() cannot change it later.
  return `__purity_url__(${expr})`;
}

// ---------------------------------------------------------------------------
// Positional path: encode the DOM position of each dynamic part
// as a string of firstChild (0) and nextSibling (1) steps from root.
// Paths serve directly as keys for sharing navigation prefixes.
// ---------------------------------------------------------------------------

const navigationStep = (step: string): string => (step === '0' ? '.firstChild' : '.nextSibling');

interface ExprSlot {
  type: 'expr';
  index: number;
  path: string;
  // True when the placeholder at `path` is a Text node (the EXPR_PLACEHOLDER
  // optimization). False when it is a Comment node — needed when the
  // expression has a text or expression sibling, since the HTML parser
  // would coalesce adjacent text nodes and break path navigation.
  textPlaceholder: boolean;
}

interface AttrSlot {
  type: 'attr';
  tag: string;
  attrs: AttributeNode[];
  path: string;
}

// A raw-text / RCDATA element with expression children. The HTML parser makes
// its content a single text node, so the expressions cannot have positional
// slots. The element gets one slot instead, and its text is rebuilt from parts.
interface RawContentSlot {
  type: 'raw';
  children: ASTNode[];
  path: string;
}

type Slot = ExprSlot | AttrSlot | RawContentSlot;

// ---------------------------------------------------------------------------
// condenseWhitespace — strip whitespace-only text nodes containing a newline
// from anywhere in the tree. These are template formatting artifacts (the
// indentation between sibling tags) that the HTML parser would turn into
// real text nodes when we hand the markup to innerHTML — adding ~5 nodes
// per row in a typical table template (50k extra DOM nodes for 10k rows).
//
// Conservative: we only strip text nodes that (a) trim to empty AND (b)
// contain a newline. A single space without a newline (e.g. `${a} ${b}`)
// is treated as deliberate whitespace and preserved.
//
// Inline-context caveat: between adjacent inline elements written across
// lines (e.g. `<span>a</span>\n<span>b</span>`), removing the indentation
// text removes the rendered space too. Authors who need the space must
// write the elements on one line or use `&nbsp;`. This matches Vue's
// default `whitespace: 'condense'` behavior and Svelte's compiler.
// ---------------------------------------------------------------------------

const PRESERVE_WS_TAGS = /^(?:pre|textarea|script|style)$/;

function isIndentation(n: ASTNode): boolean {
  return n.type === 'text' && n.value.trim() === '' && n.value.includes('\n');
}

// U+200B ZERO WIDTH SPACE — used as the inline placeholder character for
// reactive `${...}` expressions. The HTML parser turns it into a single Text
// node so we can navigate to it positionally and either keep it (reactive
// text) or replaceWith it (Node / Array values) without an extra
// createTextNode + replaceWith pair.
const EXPR_PLACEHOLDER = '​';

// Raw-text elements (`ElementNode.raw`, set by the parser for HTML-namespace
// style/script/textarea/title): the HTML parser does not parse markup inside
// them. RAWTEXT ('text': style, script) does not decode entities either, so
// text is emitted verbatim. RCDATA ('rcdata': textarea, title) decodes
// entities, so text is escaped. Neither can carry hydration markers or
// placeholders (they would become literal text), so their dynamic content is
// rebuilt as one text node.
const hasExpressionChild = (node: ElementNode): boolean =>
  node.children.some((c) => c.type === 'expression');
// Source for one raw-content part: the parser gives raw-text / RCDATA elements
// only text and expression children (see parseRawChildren).
const rawPart = (node: ASTNode, value: (index: number) => string): string =>
  node.type === 'expression' ? value(node.index) : jsString(node.type === 'text' ? node.value : '');

export function condenseWhitespace(node: ASTNode): ASTNode {
  if (node.type === 'fragment' || node.type === 'element') {
    if (node.type === 'element' && PRESERVE_WS_TAGS.test(node.tag.toLowerCase())) return node;
    let changed = false;
    const next: ASTNode[] = [];
    for (const ch of node.children) {
      if (isIndentation(ch)) {
        changed = true;
        continue;
      }
      const recursed = condenseWhitespace(ch);
      if (recursed !== ch) changed = true;
      next.push(recursed);
    }
    if (!changed) return node;
    return { ...node, children: next } as ASTNode;
  }
  return node;
}

// ---------------------------------------------------------------------------
// generate(ast)
// ---------------------------------------------------------------------------

/**
 * Client factory source that references `__purity_fl__` / `__purity_sw__` as
 * free names. Host code must bind them: compile.ts for JIT, an import for AOT
 * modules. Static templates reference neither.
 */
export function generateLinked(ast: FragmentNode, options: ClientOptions): ClientFactory;
export function generateLinked(ast: FragmentNode): string;
export function generateLinked(ast: FragmentNode, options?: ClientOptions): string | ClientFactory {
  return linkClient(ast, options, emitClient);
}

function linkClient(
  ast: FragmentNode,
  options: Partial<ClientOptions> | undefined,
  emit: (ast: FragmentNode, ctx: Bindings) => string,
): string | ClientFactory {
  assertSafeScriptContent(ast);
  // Strip pure-indentation text nodes from the entire tree (not just edges).
  // Indentation between sibling tags becomes real text nodes after innerHTML,
  // multiplying per-item DOM cost in each() — a row template with whitespace
  // between 5 sibling tags adds 5 text nodes per row.
  const deps: ClientDependencies | undefined = options?.metadata
    ? { helpers: new Set(), watch: false }
    : undefined;
  const ctx: Bindings = {
    ...options,
    deps,
    setup: [],
    runs: [],
    groups: [],
  };
  const code = emit(condenseWhitespace(ast) as FragmentNode, ctx);
  return deps ? { code, ...deps } : code;
}

function emitClient(ast: FragmentNode, ctx: Bindings): string {
  const root =
    ast.children.length === 1 && ast.children[0].type === 'element' ? ast.children[0] : null;
  const dynamic = hasDynamic(ast);
  if (root && !root.raw && (dynamic || ctx.cloneElement) && root.children.every(isTextSlot))
    return genSimpleTemplate(root, ctx, dynamic);
  if (!dynamic) {
    // Only an empty or whitespace-only fragment vanishes. No serialization
    // pass is needed for the DOM API path.
    if (ast.children.every((ch) => ch.type === 'text' && !ch.value.trim())) {
      return 'function(){return document.createDocumentFragment();}';
    }
    // Only the first clone needs to build the prototype.
    const stmts: string[] = ["var _t=document.createElement('template').content;"];
    genStaticDOM(ast.children, '_t', stmts, 0);
    const prototype = ctx.cloneElement && root ? '_t.firstChild' : '_t';
    // codeql[js/code-injection] — see "Codegen safety contract" near SAFE_NAME.
    return `(function(){var r;return function(){if(!r){${stmts.join('')}r=${prototype}}return r.cloneNode(true)}})()`;
  }

  // Complex template — lazy __purity_tmpl__ clone + positional paths.
  // Single-root HTML elements clone the root Element directly (skipping the
  // outer DocumentFragment allocation per clone and shortening every slot path
  // by 1 `.firstChild` step).
  const singleRoot = root && !root.ns && root.tag.toLowerCase() !== 'template';
  const slots: Slot[] = [];
  const html = buildHtml(singleRoot ? root : ast, slots);

  ctx.deps?.helpers.add('tmpl');
  const bindCode = genPositionalBindings(slots, ctx);
  const templatePrep = genTemplateCommentToTextConversion(slots, !!singleRoot);
  const prepArg = templatePrep ? `,function(_c){${templatePrep}}` : '';
  const singleArg = singleRoot ? ',1' : prepArg ? ',0' : '';

  // codeql[js/code-injection] — see "Codegen safety contract" near SAFE_NAME.
  // `html` was built by buildHtml then quoted by jsString.
  // `bindCode` interpolates
  // only validated names through JSON.stringify and bracket notation.
  const init = `var _t=__purity_tmpl__(${jsString(html)}${singleArg}${prepArg});`;
  return withGroupHelper(ctx, `function(_v,_w,_d){var _r=_t();${bindCode}return _r;}`, init);
}

// One-time template prep: convert each comment placeholder (used for
// expression slots that have a text/expression sibling, where the parser
// would coalesce) into an empty Text node inside `_c` (`_t.content`). After this,
// every reactive expression slot — text-placeholder OR comment-placeholder
// — is a Text node when cloned, so the per-row binding code never has to
// createTextNode + replaceWith. For a 10k-row table with two such slots
// per row, that's 40k DOM ops eliminated (the cost paid is two replaceWith
// calls once at first template instantiation).
function genTemplateCommentToTextConversion(slots: Slot[], singleRoot = false): string {
  const stmts: string[] = [];
  for (const slot of slots) {
    if (slot.type !== 'expr' || slot.textPlaceholder) continue;
    const id = bindVarCounter++;
    let nav = singleRoot ? '_c.firstChild' : '_c';
    for (const step of slot.path) nav += navigationStep(step);
    stmts.push(
      `var _cs${id}=${nav};_cs${id}.parentNode.replaceChild(document.createTextNode(''),_cs${id});`,
    );
  }
  return stmts.join('');
}

// ---------------------------------------------------------------------------
// generateHydrate(ast)
//
// Emits a factory `function (_v, _w, _r, ..., _s) { ...; return _r; }` that walks the
// SSR-rendered DOM subtree `_r`, attaching reactive bindings to existing
// nodes instead of building new ones. Mirrors generate()'s slot semantics
// against the marker-wrapped SSR layout: every `${...}` slot in the SSR
// output is `<!--[--> ...content... <!--]-->`, and the generator walks
// siblings between markers to discover the actual content nodes (which may
// be empty, a single text node, or arbitrary subtrees).
//
// `_r` is a Node container whose direct children are the SSR roots for this
// template instance (a DocumentFragment for top-level hydrate, the parent
// fragment of a slot's content for nested templates).
//
// The generator walks the AST in order and threads a "cursor" variable
// through siblings — element children consume one DOM node, expression
// children consume marker-open + content + marker-close, advancing the
// cursor past the close marker. Path-based navigation (used by generate())
// can't be reused because per-slot content sizes vary at runtime.
// ---------------------------------------------------------------------------

interface Bindings extends Partial<ClientOptions> {
  sharedSlots?: boolean;
  deps?: ClientDependencies;
  setup: string[];
  runs: Array<{ id?: number; flags: string[]; body: string }>;
  groups: Array<{ position: number; code: string }>;
}

function addBinding(ctx: Bindings, index: number, { setup, reactive, flag }: BindingParts): void {
  if (setup) ctx.setup.push(setup);
  if (flag === undefined) return;
  if (ctx.deps) ctx.deps.watch = true;
  // Compare IDs only at compile time. Reopening an earlier watcher across
  // another group would reorder the synchronous first reads and DOM writes.
  const id = ctx.bindingGroups?.[index];
  let run = ctx.runs.at(-1);
  if (!run || run.id !== id) {
    run = { id, flags: [], body: '' };
    ctx.runs.push(run);
  }
  run.body += flag ? `if(${flag}){${reactive}}` : reactive;
  run.flags.push(flag);
}

function addAttribute(ctx: Bindings, el: string, attr: AttributeNode, tag: string): void {
  if (attr.kind === 'static') return;
  if (attr.kind === 'bind' && attr.name === 'group') {
    ctx.groups.push({ position: ctx.setup.length, code: `_gb(${el},_v,${attr.index},_w);` });
  }
  addBinding(ctx, attr.index, genAttrBinding(el, attr, tag, ctx));
}

function finishBindings({ setup, runs, groups }: Bindings): string {
  if (groups.length > 1) for (const group of groups) setup[group.position] = group.code;
  // An eager watcher cleans up its own failed initial read. Stop earlier
  // watchers too, even without an owner. Use locals to avoid an array per row.
  let rollback = '';
  if (runs.length > 1) setup.push('try{');
  for (let i = 0; i < runs.length; i++) {
    const { flags, body } = runs[i];
    const guard = flags.includes('') ? '' : `if(${flags.join('||')})`;
    const watch = `_w(function(){${body}});`;
    if (i + 1 < runs.length) {
      setup.push(`var _stop${i};${guard}_stop${i}=${watch}`);
      rollback += `if(_stop${i})_stop${i}();`;
    } else setup.push(guard + watch);
  }
  if (rollback) setup.push(`}catch(e){${rollback}throw e}`);
  return setup.join('');
}

interface HydrateCtx extends Bindings {
  id: number;
}

function walksHydrationChildren(node: ElementNode): boolean {
  return node.children.length > 0 && !node.tag.includes('-') && !VOID.has(node.tag.toLowerCase());
}

/** Count only marker ranges visited by this template's hydration walker.
 * Raw content is rebuilt as text and custom-element interiors hydrate separately. */
export function countHydrationSlots(node: ASTNode): number {
  if (node.type === 'expression') return 1;
  if (node.type !== 'element' && node.type !== 'fragment') return 0;
  if (node.type === 'element' && (node.raw || !walksHydrationChildren(node))) return 0;
  let count = 0;
  for (const child of node.children) count += countHydrationSlots(child);
  return count;
}

/** Hydrate factory source with the same free-name contract as generateLinked. */
export function generateHydrateLinked(
  ast: FragmentNode,
  options: ClientOptions & { sharedSlots?: boolean },
): ClientFactory;
export function generateHydrateLinked(
  ast: FragmentNode,
  options?: { sharedSlots?: boolean },
): string;
export function generateHydrateLinked(
  ast: FragmentNode,
  options?: Partial<ClientOptions> & { sharedSlots?: boolean },
): string | ClientFactory {
  return linkClient(ast, options, emitHydrateFactory);
}

function emitHydrateFactory(ast: FragmentNode, bindings: Bindings): string {
  if (!hasDynamic(ast)) {
    return 'function(_v,_w,_r,_i,_c,_e,_m,_s){return _r;}';
  }

  const ctx: HydrateCtx = {
    ...bindings,
    id: 0,
  };
  // Top-level cursor = first child of the SSR root container.
  ctx.setup.push('var _c0=_s===undefined?_r.firstChild:_s;');
  emitHydrateChildren(ast.children, ctx, '_c0');

  const body = finishBindings(ctx) + 'return _r;';
  // All identifiers spliced into `body` are framework-internal counters
  // (_c0, _el<id>, _open<id>, …) or have been validated/JSON.stringify'd by
  // the genAttrBinding / inline emitters used here. `_i` is the runtime
  // inflateDeferred helper, `_c` the optional cursor-check fn, `_e` the
  // inflateDeferredEach helper, and `_m` the inflateDeferredMatch helper —
  // all threaded through by compile.ts. See "Codegen safety contract"
  // near SAFE_NAME for the full audit.
  // Parsed indices are numeric; names are validated above and literal text
  // is emitted with JSON.stringify.
  // codeql[js/bad-code-sanitization]
  return withGroupHelper(ctx, `function(_v,_w,_r,_i,_c,_e,_m,_s,_p){${body}}`);
}

function withGroupHelper(ctx: Bindings, factory: string, init = ''): string {
  if (ctx.groups.length > 1) init += GROUP_BINDING_HELPER;
  return init ? `(function(){${init}return ${factory};})()` : factory;
}

// Standalone helper definitions, equivalent to flattenValue / swapSlot /
// safeUrl / template in csr-runtime.ts (the conformance switching tests run
// both). Used only to make the public generate()/generateHydrate() output
// evaluable on its own.
const FL_DEF =
  'var __purity_fl__=function(v,o,s){if(typeof v==="function")v=v();if(v==null||v===false)return o;' +
  'if(Array.isArray(v)){if(s===null)s=new WeakSet();if(s.has(v))return o;s.add(v);' +
  'for(var i=0;i<v.length;i++)__purity_fl__(v[i],o,s)}else o.push(v);return o};';
const SW_DEF =
  'var __purity_sw__=function(c,v,m){var N=[],t=1,s="",O=Array.isArray(c)?c:[c],l=O[O.length-1],' +
  'p=l.parentNode,a=l.nextSibling,f=document.createDocumentFragment(),K;' +
  '(Array.isArray(v)?__purity_fl__(v,[],null):v==null||v===false?[]:[v]).forEach(function(y){' +
  'if(m&&y&&y.__purity_deferred__===true)m(y,y=document.createDocumentFragment(),false,true);' +
  'if(!(y instanceof Node)){s+=y=String(y);N.push(y)}else if(y.nodeType!==11){t=0;N.push(y)}' +
  'else for(t=0,y=y.firstChild;y;y=y.nextSibling)N.push(y)});' +
  // Text fast path (CQ-08, as in swapSlot): reuse the Text node, skip equal writes.
  'if(t&&c.nodeType===3){c.data===s||(c.data=s);return c}' +
  'N=t?[document.createTextNode(s)]:N.map(function(y){return typeof y=="string"?document.createTextNode(y):y});' +
  'N[0]||N.push(document.createTextNode(""));' +
  'if(p){K=new Set(N);O.forEach(function(o){K.has(o)||o.remove()});N.forEach(function(n){f.appendChild(n)});p.insertBefore(f,a)}' +
  'return N[1]?N:N[0]};';
const URL_DEF =
  "var __purity_url__=function(v){if(v==null||v===false)return v;if(v===true)return '';" +
  "var s=String(v),p=s.replace(/[\\u0000-\\u0020\\u007f]/g,'');" +
  'if(/^(?:javascript|vbscript):/i.test(p)||(/^data:/i.test(p)&&!/^data:image\\/(?:png|jpeg|gif|webp|avif|bmp|x-icon);base64,/i.test(p)))' +
  "throw new Error('[Purity] Unsafe URL binding');return s};";
const TMPL_DEF =
  "var __purity_tmpl__=function(h,s,p){var r;return function(){if(!r){var t=document.createElement('template');t.innerHTML=h;if(p)p(t.content);r=s?t.content.firstChild:t.content}return r.cloneNode(true)}};";

// Wrap linked source so it evaluates on its own, binding the helpers once per
// factory. Output without helper references is returned unchanged.
// Shared generated-code fragments for dynamic text/node slots. Each was
// emitted from several generator paths; keeping one copy keeps the runtime
// compiler small and the paths from drifting.

// Re-render a slot from its accessor through the shared swapSlot helper,
// which keeps `tn` pointing at the slot's current Text node or Node list.
// Hydration passes `_i` so templates captured as deferred are built.
function slotUpdate(xv: string, tn: string, hydrating = false): string {
  return `${tn}=__purity_sw__(${tn},${xv}()${hydrating ? ',_i' : ''});`;
}

// Raw-text / RCDATA element content: rewrite the element's text from the parts
// on every change. `value(i)` is the source expression for template value i on
// the calling path. A value is coerced to text like valueToHtml: functions are
// called (inside the watch, so their signals are tracked) and arrays flattened;
// a Node leaf (nested template, each(), when()/match()) is kept in a detached
// holder and contributes its live textContent, re-read by a MutationObserver
// when its own bindings update it.
// During hydration (`hydrating`) nested templates and control flow arrive as
// deferred carriers and are rendered into a fragment first.
function rawContentBinding(
  el: string,
  children: ASTNode[],
  value: (index: number) => string,
  hydrating: boolean,
  deps?: ClientDependencies,
): string {
  if (deps) {
    deps.watch = true;
    deps.helpers.add('fl');
  }
  const id = bindVarCounter++;
  const parts = `_rp${id}`;
  const write = `_rw${id}`;
  const observer = `_ro${id}`;
  const leaf = `_rl${id}`;
  let setup =
    `var ${parts}=[],${observer}=new MutationObserver(function(){${write}();});` +
    `var ${write}=function(){var t='';for(var i=0;i<${parts}.length;i++){var p=${parts}[i];t+=p instanceof Node?p.textContent:p;}${el}.textContent=t;};` +
    `var ${leaf}=function(y){` +
    `if(typeof y==='object'&&!(y instanceof Node)){var f=document.createDocumentFragment();` +
    // Branded SSR HTML (e.g. a retained eachSSR() result): parse it for its text.
    `if(typeof y.__purity_ssr_html__==='string'){var t=document.createElement('template');t.innerHTML=y.__purity_ssr_html__;y=t.content;}` +
    (hydrating
      ? `else if(y.__purity_deferred__===true){_i(y,f,false,true);y=f;}` +
        `else if(y.__purity_deferred_each__===true||y.__purity_deferred_match__===true){` +
        `var m=f.appendChild(document.createComment(''));(y.__purity_deferred_each__?_e:_m)(y,[],m);y=f;}`
      : '') +
    `}` +
    // One holder per Node, so a Node used in two slots counts twice instead of
    // being moved out of the first holder.
    `if(y instanceof Node){var h=y.__purity_raw__;if(!h){h=y.__purity_raw__=document.createElement('div');h.appendChild(y);}` +
    `${observer}.observe(h,{subtree:true,childList:true,characterData:true});return h;}` +
    `return String(y);};`;
  const list: string[] = [];
  for (const ch of children) {
    if (ch.type !== 'expression') list.push(rawPart(ch, value));
    else {
      const x = `_rx${id}_${ch.index}`;
      setup += `var ${x}=${value(ch.index)};`;
      // Flatten (calling functions, dropping null/false), then coerce each leaf.
      list.push(`__purity_fl__(${x},[],null).map(${leaf})`);
    }
  }
  // Its own watch, so the cleanup disconnects the observer on every re-run and
  // when the owner is disposed.
  return `${setup}_w(function(){${parts}=[].concat(${list.join(',')});${write}();return function(){${observer}.disconnect();};});`;
}

function standalone({ code, helpers }: ClientFactory): string {
  let defs = '';
  if (helpers.has('fl') || helpers.has('sw')) defs += FL_DEF;
  if (helpers.has('sw')) defs += SW_DEF;
  if (helpers.has('url')) defs += URL_DEF;
  if (helpers.has('tmpl')) defs += TMPL_DEF;
  if (!defs) return code;
  return `(function(){${defs}return ${code};})()`;
}

/** Public: standalone client factory source, evaluable with `new Function`. */
export function generate(ast: FragmentNode): string {
  return standalone(generateLinked(ast, { metadata: true }));
}

/** Public: standalone hydrate factory source, evaluable with `new Function`. */
export function generateHydrate(ast: FragmentNode): string {
  return standalone(generateHydrateLinked(ast, { metadata: true }));
}

function emitHydrateChildren(children: ASTNode[], ctx: HydrateCtx, cursor: string): void {
  for (const ch of children) {
    emitHydrate(ch, ctx, cursor);
  }
}

function emitHydrate(node: ASTNode, ctx: HydrateCtx, cursor: string): void {
  switch (node.type) {
    case 'text': {
      // Pass the AST's text value as `detail` so the runtime helper can
      // flag silent content divergence (SSR sent different bytes for the
      // same structural slot). Codegen safety: JSON.stringify of an AST
      // string literal — the same form used everywhere else in this file.
      ctx.setup.push(
        `_c&&_c(${cursor},'text',${jsString(node.value)});`,
        `${cursor}=${cursor}.nextSibling;`,
      );
      return;
    }
    case 'comment': {
      ctx.setup.push(`_c&&_c(${cursor},'comment');`, `${cursor}=${cursor}.nextSibling;`);
      return;
    }

    case 'expression': {
      const id = ctx.id++;
      const open = `_open${id}`;
      const close = `_close${id}`;
      const cont = `_cn${id}`;
      const xv = `_xv${id}`;
      const fl = `_xf${id}`;
      const tn = `_tn${id}`;
      const w = `_w${id}`;
      const depth = `_depth${id}`;
      const val = `_v[${node.index}]`;
      const binding = { setup: '', reactive: slotUpdate(xv, tn, true), flag: fl };

      ctx.deps?.helpers.add('sw');
      if (ctx.sharedSlots) {
        ctx.deps?.helpers.add('hslot');
        const result = `_hs${id}`;
        ctx.setup.push(
          `var ${result}=__purity_hslot__(${cursor},_v,${node.index},_i,_c,_e,_m,_p);`,
          `var ${close}=${result}[0],${xv}=${result}[1],${fl}=${result}[2],${tn}=${result}[3];`,
          `${result}.length=0;`,
          `${cursor}=${close}.nextSibling;`,
        );
        addBinding(ctx, node.index, binding);
        return;
      }

      // Cursor is on the open marker `<!--[-->`. Walk siblings until we hit
      // the matching `<!--]-->`, collecting content nodes (may be empty).
      ctx.setup.push(
        `_c&&_c(${cursor},'open');`,
        `var ${open}=${cursor};`,
        `var ${cont}=[];`,
        `var ${depth}=1;`,
        `var ${w}=${open}.nextSibling;`,
        `while(${w}){if(${w}.nodeType===8){if(${w}.data==='[')${depth}++;else if(${w}.data===']'&&--${depth}===0)break;}${cont}.push(${w});${w}=${w}.nextSibling;}`,
        `var ${close}=${w};`,
      );

      // What swapSlot starts from: the slot's SSR nodes, or an empty Text node
      // holding the position of an empty slot.
      const hold = `${cont}.length>1?${cont}:${cont}[0]||${close}.parentNode.insertBefore(document.createTextNode(''),${close})`;
      // Bind based on the user's value. Mirrors generate()'s genExprBinding
      // type-dispatch plus a deferred-template branch for nested `html\`\``
      // and an SSR-branded escape hatch for users who left an `eachSSR(...)`
      // in client code.
      ctx.setup.push(
        `var ${xv}=${val};`,
        `var ${fl}=typeof ${xv}==='function';`,
        // Reactive accessor: the watch's first run adopts a single SSR text
        // node and re-renders anything else.
        `var ${tn};if(${fl})${tn}=${hold};`,
        // Static value branches.
        `else if(${xv}!=null&&typeof ${xv}==='object'){`,
        `if(${xv}.__purity_deferred__===true){`,
        // A range-aware host passes _p. Keep existing nodes connected so
        // active inputs retain focus. Older two-argument inflaters need an
        // isolated fragment, as does fresh rendering into an empty range.
        `if(_p&&${cont}.length)_i(${xv},${close}.parentNode,false,false,${cont}[0],${close});`,
        `else{var _df${id}=document.createDocumentFragment();_df${id}.append.apply(_df${id},${cont});_i(${xv},_df${id});${close}.before(_df${id});}`,
        `}`,
        // Deferred each() — adopt SSR rows in place rather than rebuild.
        `else if(${xv}.__purity_deferred_each__===true){_e(${xv},${cont},${close});}`,
        // Deferred match()/when() — adopt the SSR-rendered case in place.
        `else if(${xv}.__purity_deferred_match__===true){_m(${xv},${cont},${close});}`,
        // Branded SSR HTML wrapper (e.g. eachSSR result) — SSR DOM is already
        // correct; nothing to bind on the client.
        `else if(typeof ${xv}.__purity_ssr_html__==='string'){}`,
        // A Node or an array replaces the SSR content; templates in an array
        // were captured as deferred and are built by swapSlot.
        `else __purity_sw__(${hold},${xv},_i);`,
        `}`,
        // Primitive — SSR text already correct (or correctly empty); no-op.
      );

      addBinding(ctx, node.index, binding);

      // Advance cursor past the close marker.
      ctx.setup.push(`${cursor}=${close}.nextSibling;`);
      return;
    }

    case 'element': {
      assertSafeName(node.tag, 'tag');
      const id = ctx.id++;
      const el = `_el${id}`;
      ctx.setup.push(`_c&&_c(${cursor},${jsString(node.tag.toLowerCase())});`);
      ctx.setup.push(`var ${el}=${cursor};`);

      // Apply attribute bindings — events install listeners; dynamic/prop/
      // bind/bool reuse the existing genAttrBinding emitter, which is
      // correct against an existing element (setAttribute on an already-set
      // attribute is a no-op; props weren't set by SSR and need to be).
      for (const attr of node.attributes) {
        addAttribute(ctx, el, attr, node.tag);
      }

      // Raw-text / RCDATA content with dynamic parts: SSR wrote no markers, so
      // rebuild the element's text from its parts instead of walking children.
      if (node.raw && hasExpressionChild(node)) {
        ctx.setup.push(rawContentBinding(el, node.children, (i) => `_v[${i}]`, true, ctx.deps));
      } else if (walksHydrationChildren(node)) {
        // Recurse into children. Hyphenated tags are Custom Elements — their
        // shadow root is opaque to the outer hydrator; the element's own
        // connectedCallback handles its interior. Skip walking children here.
        const child = `_ch${id}`;
        ctx.setup.push(`var ${child}=${el}.firstChild;`);
        emitHydrateChildren(node.children, ctx, child);
      }

      ctx.setup.push(`${cursor}=${el}.nextSibling;`);
      return;
    }

    case 'fragment': {
      emitHydrateChildren(node.children, ctx, cursor);
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Simple template detection — single element with text/expression children
// e.g. <li>${text}</li>, <span>${a} ${b}</span>, <div class=${cls}>${x}</div>
// ---------------------------------------------------------------------------

function isTextSlot(ch?: ASTNode): boolean {
  return ch?.type === 'text' || ch?.type === 'expression';
}

function genSimpleTemplate(tpl: ElementNode, ctx: Bindings, dynamic: boolean): string {
  const setupParts = ctx.setup;
  createElement(tpl, '_e', setupParts);

  // Dynamic attributes — folded into the shared watch where possible
  for (const a of tpl.attributes) addAttribute(ctx, '_e', a, tpl.tag);

  for (const ch of tpl.children) {
    if (ch.type === 'text') {
      setupParts.push(`_e.appendChild(document.createTextNode(${jsString(ch.value)}));`);
    } else if (ch.type === 'expression') {
      addExpression(ctx, "_e.appendChild(document.createTextNode(''))", ch.index);
    }
  }
  const body = finishBindings(ctx) + 'return _e;';
  // codeql[js/code-injection] — see "Codegen safety contract" comment near
  // SAFE_NAME / assertSafeName at the top of this file. All names and
  // values spliced into `body` are regex-validated and/or JSON.stringify'd
  // before reaching this point; user input cannot escape the literal.
  return withGroupHelper(ctx, `function(${dynamic ? '_v,_w,_d' : ''}){${body}}`);
}

// ---------------------------------------------------------------------------
// hasDynamic
// ---------------------------------------------------------------------------

function hasDynamic(node: ASTNode, customElements = false): boolean {
  if (node.type === 'expression') return true;
  // SSR must dispatch even static custom elements through the registry.
  if (
    node.type === 'element' &&
    ((customElements && node.tag.includes('-')) || node.attributes.some((a) => a.kind !== 'static'))
  )
    return true;
  return (
    (node.type === 'element' || node.type === 'fragment') &&
    node.children.some((child) => hasDynamic(child, customElements))
  );
}

// ---------------------------------------------------------------------------
// genStaticDOM — generate DOM API calls for static templates (no innerHTML)
// ---------------------------------------------------------------------------

function createElement(node: ElementNode, id: string, stmts: string[]) {
  assertSafeName(node.tag, 'tag');
  const namespace = node.ns
    ? 'NS(' +
      jsString('http://www.w3.org/' + (node.ns === 'svg' ? '2000/svg' : '1998/Math/MathML')) +
      ','
    : '(';
  stmts.push(`var ${id}=document.createElement${namespace}${jsString(node.tag)});`);
  for (const a of node.attributes) {
    if (a.kind === 'static')
      stmts.push(`${id}.setAttribute(${jsString(a.name)},${jsString(a.value)});`);
  }
}

function genStaticDOM(
  children: ASTNode[],
  parent: string,
  stmts: string[],
  counter: number,
): number {
  for (const node of children) {
    if (node.type === 'fragment') {
      counter = genStaticDOM(node.children, parent, stmts, counter);
      continue;
    }
    const id = `_n${counter++}`;
    if (node.type === 'element') {
      createElement(node, id, stmts);
      counter = genStaticDOM(
        node.children,
        !node.ns && node.tag.toLowerCase() === 'template' ? `${id}.content` : id,
        stmts,
        counter,
      );
    } else if (node.type === 'text' || node.type === 'comment') {
      const create = node.type === 'text' ? 'createTextNode' : 'createComment';
      stmts.push(`${parent}.appendChild(document.${create}(${jsString(node.value)}));`);
      continue;
    }
    stmts.push(`${parent}.appendChild(${id});`);
  }
  return counter;
}

// ---------------------------------------------------------------------------
// buildHtml — serialize static markup for SSR and DOM, recording positional
// paths and emitting placeholders when the client requests dynamic slots.
//
// currentPath tracks the position of the current node relative to root.
// Each child increments via nextSibling, entering a child uses firstChild.
// ---------------------------------------------------------------------------

// useTextPlaceholder is decided by the parent (element/fragment) based on the
// expression's siblings. False forces a `<!---->` comment so the HTML parser
// won't merge an adjacent text node into the placeholder.
function buildHtml(
  node: ASTNode,
  slots?: Slot[],
  path = '',
  textPlaceholder = true,
  rawParent?: ElementNode['raw'],
): string {
  switch (node.type) {
    case 'text': {
      // Declarations and RAWTEXT are verbatim. Protect RCDATA CRs from
      // normalization by the HTML parser.
      const text = node.raw || rawParent === 'text' ? node.value : escapeHtml(node.value);
      return rawParent === 'rcdata' ? text.replace(/\r/g, '&#13;') : text;
    }
    case 'comment':
      return `<!--${node.value.replace(/--!?>/g, '--&gt;')}-->`;

    case 'expression': {
      if (!slots) return '';
      slots.push({ type: 'expr', index: node.index, path, textPlaceholder });
      return textPlaceholder ? EXPR_PLACEHOLDER : '<!---->';
    }

    case 'element': {
      assertSafeName(node.tag, 'tag');
      let s = `<${node.tag}`;

      const dynamicAttrs: AttributeNode[] = [];
      for (const a of node.attributes) {
        if (a.kind === 'static') {
          s += attrMarkup(a);
        } else {
          dynamicAttrs.push(a);
        }
      }

      if (dynamicAttrs.length > 0) {
        slots?.push({ type: 'attr', tag: node.tag, attrs: dynamicAttrs, path });
      }

      if (VOID.has(node.tag.toLowerCase())) return `${s}/>`;
      s += node.preserveLeadingNewline ? '>\n' : '>';
      if (slots && node.raw && hasExpressionChild(node)) {
        // Dynamic raw content is a single text node with no placeholders.
        slots.push({ type: 'raw', children: node.children, path });
      } else {
        s += emitChildrenHtml(node, slots, path);
      }
      return `${s}</${node.tag}>`;
    }

    case 'fragment':
      return emitChildrenHtml(node, slots, path);

    default:
      /* v8 ignore next -- defensive fallthrough; AST has no other types */
      return '';
  }
}

// HTML elements whose parser insertion mode does not keep non-whitespace
// character data as a child: text in table / tbody / thead / tfoot / tr is
// foster-parented to before the table, and text in colgroup closes the
// colgroup and is then foster-parented. A text placeholder there would leave
// the element, so its slot path would point at the wrong node. Comments are
// inserted in place in all of these modes.
const TEXT_HOSTILE_TAGS = /^(?:table|tbody|thead|tfoot|tr|colgroup)$/i;

// Emit children of an element or fragment, deciding per-child whether an
// expression can use the cheap text-node placeholder. An expression that
// touches a text or expression sibling must use a comment placeholder so the
// DOM parser doesn't coalesce adjacent text nodes and shift our path
// navigation. `textHostile` (see TEXT_HOSTILE_TAGS) forces comment
// placeholders for every expression child.
function emitChildrenHtml(
  node: ElementNode | FragmentNode,
  slots: Slot[] | undefined,
  path: string,
): string {
  const { children } = node;
  let s = '';
  const raw = node.type === 'element' ? node.raw : undefined;
  if (!slots || raw) {
    for (const ch of children) s += buildHtml(ch, undefined, '', true, raw);
    return s;
  }
  const textHostile = node.type === 'element' && !node.ns && TEXT_HOSTILE_TAGS.test(node.tag);
  path += '0';
  for (let i = 0; i < children.length; i++) {
    const isolated = !textHostile && !isTextSlot(children[i - 1]) && !isTextSlot(children[i + 1]);
    s += buildHtml(children[i], slots, path, isolated);
    path += '1';
  }
  return s;
}

// ---------------------------------------------------------------------------
// genPositionalBindings — navigate to each slot via firstChild/nextSibling
// No TreeWalker, no querySelector, no switch/case — just direct path walk.
//
// By default reactive bindings within the same template instance are folded
// into a single _w() call. With N reactive bindings (typical row template: 3-5),
// this collapses N Computed allocations + N observer registrations into
// one. A typical 10k-row table goes from ~50k watches to ~10k watches at
// instantiation time.
//
// Tradeoff: when a downstream signal changes, the body of the shared watch
// re-runs all reactive lines (gated by per-line `_f*` booleans frozen at
// setup), so every accessor is called again. Attribute and property bindings
// keep their last value (`_l*`, CQ-03) and skip unchanged writes; text slots
// skip unchanged writes in swapSlot (CQ-04). AOT can delimit independent
// runs when unrelated fields would otherwise invalidate one another.
// ---------------------------------------------------------------------------

let bindVarCounter = 0;

interface BindingParts {
  setup: string; // synchronous code: typeof checks, text-node creation, static assignments
  reactive: string;
  flag?: string; // omitted for setup only, empty for unconditional reads
}

function groupBinding(el: string, value: string, watch: string): string {
  return (
    `if(typeof ${value}==='function'){` +
    `if(${el}.type==='radio'){${watch}(function(){${el}.checked=${value}()===${el}.value;});${el}.addEventListener('change',function(){if(${el}.checked)${value}(${el}.value);});}` +
    `else{${watch}(function(){${el}.checked=${value}().includes(${el}.value);});${el}.addEventListener('change',function(){var a=[...${value}()],j=a.indexOf(${el}.value);if(${el}.checked){if(j===-1)a.push(${el}.value);}else if(j!==-1)a.splice(j,1);${value}(a);});}}`
  );
}

const GROUP_BINDING_HELPER = `function _gb(e,v,i,w){${groupBinding('e', 'v[i]', 'w')}}`;

function genPositionalBindings(slots: Slot[], ctx: Bindings): string {
  const { deps } = ctx;
  // Locate every slot before a binding can replace a placeholder with nodes.
  const navigationParts: string[] = [];
  const sharedPaths = new Map<string, string>();
  for (const [index, slot] of slots.entries()) {
    // Slots follow DOM order. All paths sharing a prefix are consecutive, so
    // one lookahead is enough to decide whether to cache a traversal step.
    const next = slots[index + 1]?.path;
    let prefix = '';
    let nodeVar = '_r';
    for (const step of slot.path) {
      prefix += step;
      const cached = sharedPaths.get(prefix);
      if (cached) {
        nodeVar = cached;
        continue;
      }
      nodeVar += navigationStep(step);
      if (prefix === slot.path || next?.startsWith(prefix)) {
        const local = `_n${bindVarCounter++}`;
        navigationParts.push(`var ${local}=${nodeVar};`);
        sharedPaths.set(prefix, local);
        nodeVar = local;
      }
    }

    if (slot.type === 'expr') {
      addExpression(ctx, nodeVar, slot.index);
    } else if (slot.type === 'raw') {
      ctx.setup.push(
        rawContentBinding(nodeVar, slot.children, (i) => `_d?_d(_v[${i}]):_v[${i}]`, false, deps),
      );
    } else {
      for (const attr of slot.attrs) addAttribute(ctx, nodeVar, attr, slot.tag);
    }
  }
  return navigationParts.join('') + finishBindings(ctx);
}

// ---------------------------------------------------------------------------
// Expression binding — substitute the placeholder with dynamic content.
//
// When `textPlaceholder` is true the slot is already a Text node (the
// EXPR_PLACEHOLDER zero-width space) so the reactive-text case can keep it
// in place and just write .data — saves a createTextNode + replaceWith per
// expression vs the comment-placeholder path. When false (expression has a
// text/expression sibling that would coalesce in the parser), we keep the
// old comment-placeholder behavior.
// ---------------------------------------------------------------------------

function addExpression(ctx: Bindings, slotVar: string, index: number): void {
  ctx.deps?.helpers.add('sw');
  // The slot is always a Text node by the time the per-row factory runs:
  // - textPlaceholder=true: ZWSP text node stamped directly in the HTML.
  // - textPlaceholder=false: was a comment in the HTML, but converted to a
  //   Text node once at module init by genTemplateCommentToTextConversion.
  // So the setup is the same in both cases: function values keep the text
  // node and let the reactive watch write .data; Node/Array values do a
  // single replaceWith.
  const id = bindVarCounter++;
  const xv = `_xv${id}`;
  const tn = `_tn${id}`;
  const fl = ctx.getters?.[index] ? '' : `_f${id}`;
  const val = `_v[${index}]`;

  // Only JIT and hydratable factories accept an optional deferred inflater.
  const read = ctx.getters ? val : `_d?_d(${val}):${val}`;
  const setup =
    `var ${xv}=${read},${tn}=${slotVar};` +
    (fl ? `var ${fl}=typeof ${xv}==='function';if(!${fl})__purity_sw__(${tn},${xv});` : '');
  addBinding(ctx, index, { setup, reactive: slotUpdate(xv, tn), flag: fl });
}

// ---------------------------------------------------------------------------
// Attribute binding (complex template path).
// Returns setup and optional work for the shared watch.
// ---------------------------------------------------------------------------

function genAttrBinding(
  el: string,
  attr: Exclude<AttributeNode, { kind: 'static' }>,
  tag: string,
  { deps, getters }: Bindings,
): BindingParts {
  assertSafeBinding(attr.name, attr.kind);

  const id = bindVarCounter++;
  const av = `_av${id}`;
  const getter = getters?.[attr.index];
  const fl = getter ? '' : `_af${id}`;
  const val = `_v[${attr.index}]`;
  const qname = jsString(attr.name);
  // Custom-element properties are typed component data, not native URL sinks.
  const propertyValue = (expr: string): string =>
    tag.includes('-') ? expr : safeBindingValue(attr.name, expr, deps);

  // CQ-03: per-binding last value for the shared watch, so a sibling's change
  // does not re-apply this binding (attribute writes invalidate style; `.value`
  // writes reset caret, selection and IME state). Reactive value bindings
  // start at 0/0 (NaN): strict inequality always forces the first write,
  // even when an accessor returns the caller-owned `_v` array or NaN.
  const last = `_l${id}`;
  // Cache the original accessor result only after a DOM write/URL check succeeds.
  // Otherwise a throwing setter or rejected URL incorrectly suppresses retries.
  const value = `v${id}`;
  const remove = `${el}.removeAttribute(${qname});`;
  const memo = (guard: string, initial: string, write: string, bool = false): BindingParts => {
    const head = `var ${av}=${val}`;
    if (getter === false) return { setup: head + ';' + initial, reactive: '' };
    return {
      setup:
        head +
        `,${last}=0/0` +
        (fl ? `,${fl}=typeof ${av}==='function';if(!${fl}${guard})${initial}` : ';'),
      reactive: `var ${value}=${bool ? '!!' : ''}${av}();if(${value}!==${last}){${write}${last}=${value};}`,
      flag: fl,
    };
  };

  switch (attr.kind) {
    case 'event':
      return { setup: `${el}.addEventListener(${qname},${val});`, reactive: '' };

    case 'dynamic': {
      const set = (x: string) =>
        `${el}.setAttribute(${qname},${x}===true?'':String(${safeBindingValue(attr.name, x, deps)}));`;
      return memo(
        `&&${av}!=null&&${av}!==false`,
        set(av),
        `if(${value}==null||${value}===false)${remove}else ${set(value)}`,
      );
    }

    case 'bool': {
      const set = `${el}.setAttribute(${qname},'');`;
      return memo(`&&${av}`, set, `if(${value})${set}else ${remove}`, true);
    }

    case 'prop':
    case 'reactive-prop': {
      const set = (x: string) => `${el}[${qname}]=${propertyValue(x)};`;
      return memo('', set(av), set(value));
    }

    case 'bind': {
      if (deps) deps.watch = true;
      // Bind keeps its own watch — its reactive read is asymmetric (signal ->
      // element) AND it installs an event listener that writes the signal.
      // The setup includes both. Folding doesn't help here because the
      // listener is per-input.
      const evt = attr.name === 'checked' ? 'change' : 'input';
      const qevt = jsString(evt);
      if (attr.name === 'group') {
        return {
          setup: groupBinding(el, val, '_w'),
          reactive: '',
        };
      }
      const readSrc = `${el}[${qname}]`;
      // codeql[js/code-injection] — qname/qevt are JSON.stringify'd and
      // attr.name has passed assertSafeName. `el`/`val` are framework-
      // generated identifiers (`_n${id}`, `_v[${idx}]`), never user data.
      // See "Codegen safety contract" near SAFE_NAME.
      return {
        // codeql[js/bad-code-sanitization] -- qname is restricted by assertSafeName
        // to identifier characters; el/val are compiler-generated references.
        // No URL value or arbitrary HTML is interpolated into this source.
        setup: `if(typeof ${val}==='function'){_w(function(){${el}[${qname}]=${propertyValue(`${val}()`)};});${el}.addEventListener(${qevt},function(){${val}(${readSrc});});}`,
        reactive: '',
      };
    }

    default:
      /* v8 ignore next -- defensive fallthrough; parser only emits known kinds */
      return { setup: '', reactive: '' };
  }
}

// ---------------------------------------------------------------------------
// generateSSR(ast)
//
// Emits a factory `function (_v, _h) { var _o = ''; ...; return _o; }` that
// walks the same AST as generate() but produces an HTML string instead of DOM
// nodes. Used by @purityjs/ssr's renderToString.
//
// _h is the helpers bundle from ssr-runtime.ts (esc, attr, toHtml, toAttr).
// Branded `__purity_ssr_html__` results from nested templates and SSR
// control-flow helpers (eachSSR / whenSSR / matchSSR) concatenate raw via
// _h.toHtml.
//
// Reactive expression slots are wrapped in HYDRATION_OPEN / HYDRATION_CLOSE
// comment markers so the PR 4 hydrator can locate binding sites without
// path drift from HTML-parser text coalescing.
// ---------------------------------------------------------------------------

export function generateSSR(ast: FragmentNode, options: WithMetadata): SSRFactory;
export function generateSSR(ast: FragmentNode): string;
export function generateSSR(ast: FragmentNode, options?: WithMetadata): string | SSRFactory {
  if (!options?.metadata) return emitSSRFactory(ast);
  const helpers = new Set<SSRHelper>();
  return { code: emitSSRFactory(ast, helpers), helpers };
}

function emitSSRFactory(ast: FragmentNode, helpers?: Set<SSRHelper>): string {
  assertSafeScriptContent(ast);
  ast = condenseWhitespace(ast) as FragmentNode;
  helpers?.add('mark');
  const ctx: SSRGenCtx = {
    code: '',
    counter: 0,
    out: '_o',
    spans: '_r',
    literal: '',
    helpers,
    needsUrl: false,
  };
  // Static-prefix optimization: if the entire tree is static AND contains no
  // hyphenated tags (which require runtime component dispatch), emit a closure
  // returning the prebuilt string. Avoids per-call work and skips the _v / _h
  // arguments entirely.
  if (!hasDynamic(ast, true)) {
    const html = buildHtml(ast);
    // `html` is built by buildHtml which assertSafeName-validates
    // tag/attr names and escapeHtml/escapeAttr-escapes text/attribute literals
    // from the parser. JSON.stringify wraps the result in a valid JS string
    // literal — the only interpolated value below. See "Codegen safety
    // contract" near SAFE_NAME at the top.
    // codeql[js/code-injection] — see "Codegen safety contract" near SAFE_NAME.
    return `(function(){var _s;return function(_v,_h){return _s||(_s=_h.mark(${jsString(html)}));};})()`;
  }
  buildSSRBody(ast, ctx);
  pushRaw(ctx);
  // Every part appended to ctx.code is either (a) a JSON.stringify'd string
  // literal, (b) a regex-validated identifier, or (c) a framework-internal
  // variable reference (`_v[N]`, `_av${id}`). See "Codegen safety contract"
  // near SAFE_NAME at the top.
  // codeql[js/code-injection] — see "Codegen safety contract" near SAFE_NAME.
  const code = `function(_v,_h){var _o='',_r=[];${ctx.code}return _h.mark(_o,_r);}`;
  return ctx.needsUrl ? `(function(){${URL_DEF}return ${code};})()` : code;
}

interface SSRGenCtx {
  helpers?: Set<SSRHelper>;
  needsUrl: boolean;
  code: string; // JS source that mutates the active output var
  counter: number; // unique-id counter for emitted local variables
  out: string; // current output variable name (default '_o', changes for slot capture)
  spans: string; // original raw-text spans belonging to the active output
  literal: string; // pending HTML for this output, quoted once when flushed
}

// Flush before a dynamic statement or output switch. Quoting every static
// prefix repeatedly would take quadratic work for long static stretches.
function pushRaw(ctx: SSRGenCtx, code = ''): void {
  if (ctx.literal) {
    ctx.code += `${ctx.out}+=${jsString(ctx.literal)};`;
    ctx.literal = '';
  }
  ctx.code += code;
}

function buildSSRBody(node: ASTNode, ctx: SSRGenCtx): void {
  switch (node.type) {
    case 'text':
    case 'comment':
      ctx.literal += buildHtml(node);
      return;

    case 'expression': {
      // Reactive slot: wrapped in hydration markers so PR 4 can locate it.
      // _h.toHtml handles signal-accessor calls, branded HTML, arrays, and
      // primitive escaping in one place.
      ctx.literal += '<!--[-->';
      ctx.helpers?.add('toHtml');
      pushRaw(ctx, `${ctx.out}+=_h.toHtml(_v[${node.index}],${ctx.spans},${ctx.out}.length);`);
      ctx.literal += '<!--]-->';
      return;
    }

    case 'fragment':
      for (const ch of node.children) buildSSRBody(ch, ctx);
      return;

    case 'element': {
      assertSafeName(node.tag, 'tag');
      // Hyphenated tags route through _h.element, which dispatches to a
      // registered component (DSD-wrapped output) or falls back to plain
      // custom-element markup. PR 3 component SSR hangs off this path.
      if (node.tag.includes('-')) {
        emitCustomElement(node, ctx);
        return;
      }
      ctx.literal += `<${node.tag}`;
      for (const a of node.attributes) emitSSRAttr(a, ctx, node);
      if (VOID.has(node.tag.toLowerCase())) {
        ctx.literal += '/>';
        return;
      }
      ctx.literal += node.preserveLeadingNewline ? '>\n' : '>';
      if (node.raw) {
        // Raw-text / RCDATA content is one text node: no hydration markers
        // (they would become literal text), and the whole content is coerced
        // in one call so an end tag split across adjacent values (`</sty` +
        // `le>`) is still neutralised. Hydrate rebuilds the element's text.
        // Static raw text is the author's own source (dynamic <script> content
        // is rejected), so it is emitted as written.
        if (node.raw === 'text' && !hasExpressionChild(node)) {
          for (const ch of node.children) if (ch.type === 'text') ctx.literal += ch.value;
        } else {
          const parts = node.children.map((ch) => rawPart(ch, (i) => `_v[${i}]`));
          const spanArgs = `,undefined,${ctx.spans},${ctx.out}.length`;
          ctx.helpers?.add('rawText');
          pushRaw(
            ctx,
            `${ctx.out}+=_h.rawText([${parts}]${node.raw === 'text' ? spanArgs : ',1'});`,
          );
        }
      } else {
        for (const ch of node.children) buildSSRBody(ch, ctx);
      }
      ctx.literal += `</${node.tag}>`;
      return;
    }
  }
}

// Custom-element emission: assemble props from non-event attributes, build the
// child slot HTML into a separate string, and dispatch through _h.element. The
// helper registers a renderer hook that @purityjs/ssr installs on import.
function emitCustomElement(node: import('./ast.ts').ElementNode, ctx: SSRGenCtx): void {
  ctx.helpers?.add('element');
  const id = ctx.counter++;
  const attrsVar = `_attrs${id}`;
  const slotVar = `_slot${id}`;

  // Build attrs object literal — static + dynamic (events skipped server-side).
  // Static: literal value. Dynamic/prop/reactive-prop/bind: pass the raw value
  // (function or scalar); valueToAttr / the host renderer handles it.
  pushRaw(ctx, `var ${attrsVar}={};`);
  for (const a of node.attributes) {
    if (a.kind === 'static') {
      pushRaw(ctx, `${attrsVar}[${jsString(a.name)}]=${jsString(a.value)};`);
      continue;
    }
    if (a.kind === 'event') continue;
    assertSafeBinding(a.name, a.kind);
    if (a.kind === 'bool') {
      // Boolean attribute: resolve any signal-accessor function and
      // coerce to a real boolean BEFORE handing it to the renderer.
      // valueToAttr only collapses `true → ''` (bare name); a truthy
      // non-boolean (e.g. `?disabled=${'yes'}`) would otherwise SSR as
      // `disabled="yes"` while the client setAttribute emits
      // `disabled=""` — a silent hydration mismatch. With the !! coerce,
      // both sides agree: truthy → bare name, falsy → omitted.
      const bv = `_b${a.index}`;
      pushRaw(ctx, readSSRValue(bv, a.index) + `${attrsVar}[${jsString(a.name)}]=!!${bv};`);
    } else {
      const val = `_v[${a.index}]`;
      const resolved = a.kind === 'dynamic' ? ssrBindingValue(a.name, val, ctx) : val;
      pushRaw(ctx, `${attrsVar}[${jsString(a.name)}]=${resolved};`);
    }
  }

  // Capture children into a slot string. Temporarily swap the active output
  // variable so all nested emissions append to slotVar; restore afterward.
  const slotSpans = `_sr${id}`;
  pushRaw(ctx, `var ${slotVar}='',${slotSpans}=[];`);
  const prevOut = ctx.out;
  const prevSpans = ctx.spans;
  ctx.out = slotVar;
  ctx.spans = slotSpans;
  for (const ch of node.children) buildSSRBody(ch, ctx);
  pushRaw(ctx);
  ctx.out = prevOut;
  ctx.spans = prevSpans;

  pushRaw(
    ctx,
    `${ctx.out}+=_h.element(${jsString(node.tag)},${attrsVar},${slotVar},${slotSpans},${ctx.spans},${ctx.out}.length);`,
  );
}

// DOM properties that do NOT reflect to a same-named HTML attribute. For
// `prop` / `reactive-prop` / `bind`, the client codegen assigns `_e[name]=value`
// (or, for these, writes child content). Emitting `name="value"` server-side is
// a no-op the browser never interprets as the property — worse for `innerHTML`,
// where the markup is HTML-escaped into a dead attribute. Skip them during SSR;
// the property assignment runs client-side at hydration. (Reflecting props such
// as `value` / `checked` / `selected` keep their existing attribute emission.)
const NON_REFLECTING_PROPS = /^(?:innerHTML|outerHTML|innerText|textContent)$/;

// A static attribute as markup, shared by the static, cloned and SSR paths.
function attrMarkup(a: import('./ast.ts').StaticAttribute): string {
  return a.value ? ` ${a.name}="${escapeAttr(a.value)}"` : ` ${a.name}`;
}

function readSSRValue(local: string, index: number): string {
  return `var ${local}=_v[${index}];if(typeof ${local}==='function')${local}=${local}();`;
}

function ssrBindingValue(name: string, val: string, ctx: SSRGenCtx): string {
  if (!URL_BINDINGS.has(name.toLowerCase())) return val;
  ctx.needsUrl = true;
  return safeBindingValue(name, `(typeof ${val}==='function'?${val}():${val})`);
}

function emitSSRAttr(a: AttributeNode, ctx: SSRGenCtx, node: import('./ast.ts').ElementNode): void {
  if (a.kind === 'static') {
    ctx.literal += attrMarkup(a);
    return;
  }

  assertSafeBinding(a.name, a.kind);
  const id = ctx.counter++;
  const av = `_av${id}`;
  const val = `_v[${a.index}]`;
  // Pre-escape the leading space + name once at codegen time. The trailing
  // `="..."` is appended at runtime so we can omit the attribute when the
  // value resolves to null/false.
  const namePrefix = jsString(` ${a.name}`);

  switch (a.kind) {
    case 'event':
      // Server has no listeners — skip entirely. The expression itself is
      // never evaluated, matching the client behavior of installing it via
      // addEventListener at hydration time (PR 4).
      return;

    case 'dynamic':
    case 'prop':
    case 'reactive-prop':
    case 'bind': {
      // `::group=${signal}` is radio/checkbox group binding, not an attribute.
      // The client sets `_e.checked` from `signal() === value` (radio) or
      // `signal().includes(value)` (checkbox). SSR has no such branch and
      // previously emitted a bogus `group="…"` attribute with no `checked`, so
      // the prerendered group showed no selection. Resolve it to a `checked`
      // attribute server-side using the element's static `type` + `value`.
      if (a.kind === 'bind' && a.name === 'group') {
        emitGroupBindSSR(a, ctx, node);
        return;
      }
      // Non-reflecting DOM properties (`.innerHTML`, `.textContent`, …) are
      // assigned as properties on the client; serializing them as attributes
      // is a no-op (and escapes markup into a dead attribute). Skip server-side
      // for the property-ish kinds — `dynamic` keeps true setAttribute semantics.
      if (a.kind !== 'dynamic' && NON_REFLECTING_PROPS.test(a.name)) return;
      // The remaining kinds read the current value (calling the accessor if
      // it's a function) and emit it as a quoted attribute. `bind` skips the
      // listener install — that's a hydration-time concern.
      const resolved = ssrBindingValue(a.name, val, ctx);
      ctx.helpers?.add('toAttr');
      pushRaw(ctx, `var ${av}=_h.toAttr(${resolved});`);
      pushRaw(ctx, `if(${av}!==null)${ctx.out}+=${namePrefix}+(${av}===''?'':'="'+${av}+'"');`);
      return;
    }

    case 'bool': {
      // Boolean attribute: present (no value) when truthy, absent otherwise.
      pushRaw(ctx, readSSRValue(av, a.index));
      pushRaw(ctx, `if(${av})${ctx.out}+=${namePrefix};`);
      return;
    }

    /* v8 ignore next 2 -- defensive fallthrough; parser only emits known kinds */
    default:
      return;
  }
}

/**
 * SSR for `::group=${signal}` radio/checkbox binding. Mirrors the client setup
 * (codegen.ts `bind` case, `name === 'group'`): emits a bare `checked`
 * attribute when the signal currently selects this input, and never emits the
 * non-existent `group` attribute. Radio vs checkbox is decided from the static
 * `type` attribute, and the comparison value from the static `value` attribute.
 * When either is dynamic / absent the server can't resolve selection — it omits
 * `checked` and lets hydration set it client-side (no bogus attribute either way).
 */
function emitGroupBindSSR(
  a: import('./ast.ts').BindAttribute,
  ctx: SSRGenCtx,
  node: import('./ast.ts').ElementNode,
): void {
  const staticAttr = (name: string): string | null => {
    for (const attr of node.attributes) {
      if (attr.name === name) return attr.kind === 'static' ? attr.value : null;
    }
    return null;
  };
  const type = staticAttr('type');
  const value = staticAttr('value');
  // Need a concrete value to compare the signal against. Checkbox membership and
  // radio equality both read it; without it, defer entirely to client hydration.
  if (value === null) return;

  const id = ctx.counter++;
  const gv = `_g${id}`;
  const qval = jsString(value);
  // Resolve the signal (call accessor if function) once.
  pushRaw(ctx, readSSRValue(gv, a.index));
  const selected =
    type === 'radio'
      ? `${gv}===${qval}`
      : // checkbox (default for ::group when not explicitly radio): membership.
        `${gv}!=null&&typeof ${gv}.includes==='function'&&${gv}.includes(${qval})`;
  pushRaw(ctx, `if(${selected})${ctx.out}+=" checked";`);
}
