// ---------------------------------------------------------------------------
// Purity Compiler — Template Parser
//
// Parses the static strings from a tagged template literal into an AST.
// Expression positions are tracked by index (matching the values array).
//
// This parser is designed for speed:
// - Single pass, no regex for main parsing loop
// - Character codes for tokens, indexOf for literal runs
// - Minimal allocations — reuses state variables
// ---------------------------------------------------------------------------

import type { ASTNode, AttributeNode, ElementNode, FragmentNode } from './ast.ts';
import { childNamespace, elementNamespace, rawEnd, type Namespace } from './escape.ts';

// Void elements that cannot have children. Shared with codegen.
import { VOID_TAGS } from './ast.ts';
export { VOID_TAGS } from './ast.ts';

// Char codes for fast comparison
const GT = 62; // >
const SLASH = 47; // /
const DASH = 45; // -
const EQ = 61; // =
const QUOTE = 34; // "
const APOS = 39; // '
const DOT = 46; // .
const COLON = 58; // :
const SPACE = 32;
const TAB = 9;
const NL = 10;
const CR = 13;

const bindingKinds = new Map<string, Exclude<AttributeNode['kind'], 'static'>>([
  ['@', 'event'],
  ['?', 'bool'],
  ['.', 'prop'],
  [':', 'reactive-prop'],
  ['::', 'bind'],
]);

function isWhitespace(c: number): boolean {
  return c === SPACE || c === TAB || c === NL || c === CR;
}

function isAlpha(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isAlphaNumeric(c: number): boolean {
  return isAlpha(c) || (c >= 48 && c <= 57);
}

function isNameChar(c: number): boolean {
  return isAlphaNumeric(c) || c === DASH || c === DOT || c === 95 /* _ */ || c === COLON;
}

// Prefix for template shapes the compiler refuses instead of silently
// dropping. The AOT plugin keys on this prefix to surface the error at build
// time rather than falling back to the runtime compiler.
const UNSUPPORTED_TEMPLATE = '[Purity] Unsupported template:';

// Replaced by the consumer's bundler (same pattern as signals.ts); the example
// in the error message is dropped from production bundles.
declare const process: { env: { NODE_ENV?: string } };

function interpolatedAttrError(name: string): Error {
  return new Error(
    `${UNSUPPORTED_TEMPLATE} interpolated attribute "${name}"; bind the whole value` +
      (process.env.NODE_ENV !== 'production' ? `, e.g. ${name}=\${() => \`x \${v()} y\`}` : '') +
      '.',
  );
}

// ---------------------------------------------------------------------------
// parse(strings) — parse template strings into AST
//
// `strings` is the TemplateStringsArray from html`...`.
// Expression boundaries are between strings[i] and strings[i+1].
// ---------------------------------------------------------------------------

export function parse(strings: readonly string[]): FragmentNode {
  const parser = new Parser(strings);
  return parser.parse();
}

class Parser {
  #strings: readonly string[];
  #strIdx = 0; // current string index
  #pos = 0; // position within current string
  // Set once an end tag does not match the element it closes. The browser may
  // then keep an element (e.g. <svg>) open that this parser closed, so later
  // namespace decisions cannot be trusted: no element is treated as raw text
  // (its content stays escaped).
  #mismatched = false;

  constructor(strings: readonly string[]) {
    this.#strings = strings;
  }

  // Current char code, or -1 if at expression boundary or end
  #peek(): number {
    const s = this.#current();
    return this.#pos < s.length ? s.charCodeAt(this.#pos) : -1;
  }

  #consume(code: number): boolean {
    if (this.#peek() !== code) return false;
    this.#pos++;
    return true;
  }

  #current(): string {
    return this.#strings[this.#strIdx];
  }

  // Are we at the boundary between two template strings (expression position)?
  #atExprBoundary(): boolean {
    return this.#pos >= this.#current().length && this.#strIdx < this.#strings.length - 1;
  }

  // `/>` directly after the current position, within the same string segment.
  // A bare `/` starts literal text (e.g. `href=${base}/users`) and must not end
  // an unquoted value.
  #atSelfClosingSlash(): boolean {
    return this.#current().startsWith('/>', this.#pos);
  }

  // The boundary after segment i always corresponds to expression i.
  #consumeExpr(): number {
    this.#pos = 0;
    return this.#strIdx++;
  }

  #skipWhitespace(): number {
    let c = this.#peek();
    while (isWhitespace(c)) {
      this.#pos++;
      c = this.#peek();
    }
    return c;
  }

  // Search within the current segment, stopping before any expression.
  #until(stop: string): number {
    const s = this.#current();
    const end = s.indexOf(stop, this.#pos);
    return end < 0 ? s.length : end;
  }

  // Read a name (tag name, attribute name)
  #readName(): string {
    const s = this.#current();
    const start = this.#pos;
    while (this.#pos < s.length && isNameChar(s.charCodeAt(this.#pos))) {
      this.#pos++;
    }
    return s.slice(start, this.#pos);
  }

  parse(): FragmentNode {
    const children = this.#parseChildren();
    return { type: 'fragment', children };
  }

  // Raw/RCDATA elements split at expressions just like ordinary children,
  // but only their own closing tag ends a text run.
  // Pass the namespace and parent down the stack so siblings never need
  // parser state restored or a parent tuple allocated for each element.
  #parseChildren(
    ns: Namespace = 'html',
    parent?: string,
    parentNS?: Namespace,
    opaque = false,
    rawTag?: string,
  ): ASTNode[] {
    const children: ASTNode[] = [];

    for (;;) {
      const s = this.#current();
      if (this.#pos >= s.length) {
        if (this.#strIdx === this.#strings.length - 1) break;
        children.push({ type: 'expression', index: this.#consumeExpr() });
        continue;
      }

      // Keep offsets in the original segment. Lowercasing can change its length.
      const until = rawTag ? rawEnd(s, this.#pos, rawTag) : this.#until('<');
      if (until > this.#pos) {
        children.push({ type: 'text', value: s.slice(this.#pos, until) });
        this.#pos = until;
      }
      if (until === s.length) continue;
      // The parent consumes the closing tag.
      if (rawTag || s.startsWith('</', until)) break;
      if (s.startsWith('<!--', until)) children.push(this.#parseComment());
      else if (s.startsWith('<!', until)) children.push(this.#parseDeclaration());
      else children.push(this.#parseElement(ns, parent, parentNS, opaque));
    }

    return children;
  }

  #parseDeclaration(): ASTNode {
    this.#pos += 2;
    const start = this.#pos;
    this.#pos = this.#until('>');
    const body = this.#current().slice(start, this.#pos);
    this.#consume(GT);
    return { type: 'text', value: `<!${body}>`, raw: true };
  }

  #parseComment(): ASTNode {
    // Skip <!--
    this.#pos += 4;
    let value = '';
    for (;;) {
      const s = this.#current();
      const endIdx = this.#until('-->');
      value += s.slice(this.#pos, endIdx);
      if (endIdx < s.length) {
        this.#pos = endIdx + 3;
        break;
      }
      this.#pos = s.length;
      if (!this.#atExprBoundary()) break;
      // Expressions inside comments are dropped, but their indices must be
      // consumed so later live template slots stay aligned.
      this.#consumeExpr();
    }
    return { type: 'comment', value };
  }

  #parseElement(
    ns: Namespace,
    parent: string | undefined,
    parentNS: Namespace | undefined,
    opaque: boolean,
  ): ElementNode {
    // Skip <
    this.#pos++;

    // Tag name
    const tag = this.#readName();
    const attributes = this.#parseAttributes();

    // Self-closing or void? (whitespace already skipped above)
    const selfClosing = this.#consume(SLASH);
    this.#consume(GT);

    // HTML built-in tag names are ASCII case-insensitive, so `<BR>` is the
    // same void element as `<br>`. `VOID_TAGS` is lowercase, so normalise
    // before the membership test — otherwise the parser would hunt for a
    // `</BR>` close tag and swallow following siblings as children. Custom
    // elements (which must contain a `-`) are never in VOID_TAGS, so the
    // lowercase doesn't affect them.
    const lower = tag.toLowerCase();
    const isVoid = VOID_TAGS.has(lower) || selfClosing;
    const namespace = elementNamespace(ns, lower, parent, parentNS);
    // Only HTML-namespace elements are raw text. When unsure, treat content as
    // markup: SSR then escapes it, which is safe; misreading foreign content as
    // raw would emit it unescaped where the browser parses tags.
    const raw: ElementNode['raw'] =
      namespace !== 'html' || this.#mismatched || opaque
        ? undefined
        : lower === 'style' || lower === 'script'
          ? 'text'
          : lower === 'textarea' || lower === 'title'
            ? 'rcdata'
            : undefined;

    let children: ASTNode[];
    if (isVoid) children = [];
    else {
      let childNS = namespace;
      if (namespace !== 'html') {
        // Only MathML annotation-xml uses encoding. The first attribute wins
        // even if it is dynamic and a later literal would allow HTML raw text.
        const encoding =
          lower === 'annotation-xml' && attributes.find((a) => a.name.toLowerCase() === 'encoding');
        childNS = childNamespace(
          namespace,
          lower,
          encoding && encoding.kind === 'static' ? encoding.value : undefined,
        );
      }
      // A browser treats opaque elements as text. Keep nested markup escaped.
      children = this.#parseChildren(
        childNS,
        lower,
        namespace,
        opaque || /^(?:xmp|iframe|noembed|noframes|noscript|plaintext)$/.test(lower),
        raw ? lower : undefined,
      );
      // Consume closing tag </tag>
      this.#consumeClosingTag(lower);
    }

    const element: ElementNode = { type: 'element', tag, attributes, children, isVoid };
    if (namespace !== 'html') element.ns = namespace;
    if (raw) element.raw = raw;
    if (ns === 'html' && /^(?:textarea|pre|listing)$/.test(lower)) {
      element.preserveLeadingNewline = true;
    }
    return element;
  }

  #consumeClosingTag(tag: string): void {
    const s = this.#current();
    // Expect </tagname>
    if (s.startsWith('</', this.#pos)) {
      this.#pos += 2;
      if (this.#readName().toLowerCase() !== tag) this.#mismatched = true;
      // Skip whitespace
      this.#skipWhitespace();
      // Skip >
      this.#consume(GT);
    }
  }

  #parseAttributes(): AttributeNode[] {
    const attrs: AttributeNode[] = [];

    while (true) {
      const c = this.#skipWhitespace();
      if (c === GT || c === SLASH) break;
      if (c === -1) {
        if (!this.#atExprBoundary()) break;
        // Unsupported spreads have no AST node. Consume their expression
        // and continue parsing any following attributes in the same list.
        this.#consumeExpr();
        continue;
      }

      attrs.push(this.#parseAttribute());
    }

    return attrs;
  }

  #parseAttribute(): AttributeNode {
    const s = this.#current();
    // Detect prefix: @event, ?bool, .prop, ::two-way, :one-way
    const prefix = s.startsWith('::', this.#pos) ? '::' : s[this.#pos];
    const kind = bindingKinds.get(prefix);
    if (kind) this.#pos += prefix.length;

    // Read attribute name
    const name = this.#readName();

    // Defensive guard: if we couldn't make progress AND there's no
    // prefix that already advanced us, skip one char so the
    // `parseAttributes()` loop terminates. Without this, an
    // unrecognized character at attribute position (e.g. `<!doctype>`
    // mistakenly routed to parseElement before the declaration
    // handler shipped) would spin forever.
    if (!name && !kind) {
      this.#pos++;
      return { kind: 'static', name: '', value: '' };
    }

    // Check for = (value assignment)
    this.#skipWhitespace();

    if (!this.#consume(EQ)) {
      // Boolean attribute with no value: <input disabled>
      return { kind: 'static', name, value: '' };
    }

    // Skip optional quote
    const qc = this.#skipWhitespace();
    const quoteChar = qc === QUOTE || qc === APOS ? qc : 0;
    if (quoteChar) this.#pos++;

    // Check if value is an expression
    if (this.#atExprBoundary()) {
      const exprIdx = this.#consumeExpr();

      // The value must end right after the expression (and the closing quote,
      // when quoted). Anything else mixes literal text or a second expression
      // into the value, e.g. `"${a} x"`, `"${a}${b}"` or `${a}x`.
      const next = this.#peek(); // -1 at a segment end
      const closes = quoteChar
        ? next === quoteChar
        : next === -1 || isWhitespace(next) || next === GT || this.#atSelfClosingSlash();
      if (this.#atExprBoundary() || !closes) throw interpolatedAttrError(name);
      if (quoteChar) this.#pos++;

      return { kind: kind ?? 'dynamic', name, index: exprIdx };
    }

    // Static value
    const start = this.#pos;
    if (quoteChar) {
      this.#pos = this.#until(s[start - 1]);
    } else {
      // Unquoted — read until whitespace or >
      while (this.#pos < s.length) {
        const c = s.charCodeAt(this.#pos);
        if (isWhitespace(c) || c === GT || c === SLASH) break;
        this.#pos++;
      }
    }
    // A quoted or unquoted literal cannot run into an expression.
    if (this.#atExprBoundary()) throw interpolatedAttrError(name);
    const value = s.slice(start, this.#pos);
    if (quoteChar) this.#consume(quoteChar);
    return { kind: 'static', name, value };
  }
}
