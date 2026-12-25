// ---------------------------------------------------------------------------
// Purity Compiler — Template Parser
//
// Parses the static strings from a tagged template literal into an AST.
// Expression positions are tracked by index (matching the values array).
//
// This parser is designed for speed:
// - Single pass, no regex for main parsing loop
// - CharCode comparisons instead of string methods
// - Minimal allocations — reuses state variables
// ---------------------------------------------------------------------------

import type { ASTNode, AttributeNode, ElementNode, FragmentNode } from './ast.ts';
import { childNamespace, elementNamespace, rawEnd, type Namespace } from './escape.ts';

// Void elements that cannot have children. Shared with codegen.
import { VOID_TAGS } from './ast.ts';
export { VOID_TAGS } from './ast.ts';

// Char codes for fast comparison
const LT = 60; // <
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
  // Namespace the current children are parsed in. Outside HTML, style/script/
  // title/textarea are foreign elements whose content is markup.
  #ns: Namespace = 'html';
  #parent: [string, Namespace] | undefined;
  // Set once an end tag does not match the element it closes. The browser may
  // then keep an element (e.g. <svg>) open that this parser closed, so later
  // namespace decisions cannot be trusted: no element is treated as raw text
  // (its content stays escaped).
  #mismatched = false;
  // Inside an element the browser reads as raw text (xmp, iframe, noembed,
  // noframes, noscript, plaintext) while this parser reads markup: nested
  // elements are not raw text, so their content stays escaped.
  #opaque = 0;

  constructor(strings: readonly string[]) {
    this.#strings = strings;
  }

  // Current char code, or -1 if at expression boundary or end
  #peek(): number {
    const s = this.#current();
    return this.#pos < s.length ? s.charCodeAt(this.#pos) : -1;
  }

  #advance(): void {
    this.#pos++;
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

  #atEnd(): boolean {
    return this.#strIdx >= this.#strings.length - 1 && this.#pos >= this.#current().length;
  }

  #skipWhitespace(): void {
    while (isWhitespace(this.#peek())) this.#advance();
  }

  // Read until a char code, returning the collected string
  #readUntil(stop: number): string {
    const s = this.#current();
    const start = this.#pos;
    while (this.#pos < s.length && s.charCodeAt(this.#pos) !== stop) {
      this.#pos++;
    }
    return s.slice(start, this.#pos);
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

  #parseChildren(): ASTNode[] {
    const children: ASTNode[] = [];

    while (!this.#atEnd()) {
      if (this.#atExprBoundary()) {
        // Expression in content position
        children.push({ type: 'expression', index: this.#consumeExpr() });
        continue;
      }

      const c = this.#peek();

      if (c === LT) {
        // Could be: opening tag, closing tag, or comment
        const s = this.#current();

        // Closing tag — stop and let parent handle it
        if (s.startsWith('</', this.#pos)) {
          break;
        }

        // Comment
        if (s.startsWith('<!--', this.#pos)) {
          children.push(this.#parseComment());
          continue;
        }

        // SGML-style declaration: `<!doctype ...>`, `<![CDATA[...]]>`, etc.
        // Captured verbatim so SSR codegen can emit the original bytes
        // (DOCTYPE is the common case — letting a template literal start
        // with `<!doctype html>` is the obvious way to ship a full HTML
        // document from a single `html\`\`` template). Without this we
        // fall through to `parseElement`, where `readName()` can't
        // consume `!` and `parseAttribute()` spins forever (no advance).
        if (s.startsWith('<!', this.#pos)) {
          children.push(this.#parseDeclaration());
          continue;
        }

        // Opening tag
        children.push(this.#parseElement());
        continue;
      }

      // Text content
      children.push(this.#parseText());
    }

    return children;
  }

  #parseText(): ASTNode {
    return { type: 'text', value: this.#readUntil(LT) };
  }

  #parseDeclaration(): ASTNode {
    this.#pos += 2;
    const body = this.#readUntil(GT);
    if (this.#peek() === GT) this.#advance();
    return { type: 'text', value: `<!${body}>`, raw: true };
  }

  #parseComment(): ASTNode {
    // Skip <!--
    this.#pos += 4;
    let value = '';
    for (;;) {
      const s = this.#current();
      const endIdx = s.indexOf('-->', this.#pos);
      if (endIdx !== -1) {
        value += s.slice(this.#pos, endIdx);
        this.#pos = endIdx + 3;
        return { type: 'comment', value };
      }
      value += s.slice(this.#pos);
      this.#pos = s.length;
      if (!this.#atExprBoundary()) return { type: 'comment', value };
      // Expressions inside comments are dropped, but their indices must be
      // consumed so later live template slots stay aligned.
      this.#consumeExpr();
    }
  }

  #parseElement(): ElementNode {
    // Skip <
    this.#advance();

    // Tag name
    const tag = this.#readName();
    const attributes = this.#parseAttributes();

    // Self-closing or void? (whitespace already skipped above)
    let selfClosing = false;
    if (this.#peek() === SLASH) {
      selfClosing = true;
      this.#advance();
    }

    // Skip >
    if (this.#peek() === GT) {
      this.#advance();
    }

    // HTML built-in tag names are ASCII case-insensitive, so `<BR>` is the
    // same void element as `<br>`. `VOID_TAGS` is lowercase, so normalise
    // before the membership test — otherwise the parser would hunt for a
    // `</BR>` close tag and swallow following siblings as children. Custom
    // elements (which must contain a `-`) are never in VOID_TAGS, so the
    // lowercase doesn't affect them.
    const lower = tag.toLowerCase();
    const isVoid = VOID_TAGS.has(lower) || selfClosing;
    const namespace = elementNamespace(this.#ns, lower, this.#parent?.[0], this.#parent?.[1]);
    // Only HTML-namespace elements are raw text. When unsure, treat content as
    // markup: SSR then escapes it, which is safe; misreading foreign content as
    // raw would emit it unescaped where the browser parses tags.
    const raw: ElementNode['raw'] =
      namespace !== 'html' || this.#mismatched || this.#opaque > 0
        ? undefined
        : lower === 'style' || lower === 'script'
          ? 'text'
          : lower === 'textarea' || lower === 'title'
            ? 'rcdata'
            : undefined;

    let children: ASTNode[] = [];
    if (!isVoid) {
      const outer = this.#ns;
      const parent = this.#parent;
      // HTML parsing keeps the first duplicate attribute; an earlier dynamic
      // encoding must not gain HTML raw-text privileges from a later literal.
      const encoding = attributes.find((a) => a.name.toLowerCase() === 'encoding');
      this.#ns = childNamespace(
        namespace,
        lower,
        encoding?.kind === 'static' ? encoding.value : undefined,
      );
      this.#parent = [lower, namespace];
      const opaque = /^(?:xmp|iframe|noembed|noframes|noscript|plaintext)$/.test(lower);
      if (opaque) this.#opaque++;
      children = raw ? this.#parseRawChildren(lower) : this.#parseChildren();
      if (opaque) this.#opaque--;
      this.#ns = outer;
      this.#parent = parent;
      // Consume closing tag </tag>
      this.#consumeClosingTag(lower);
    }

    const element: ElementNode = { type: 'element', tag, attributes, children, isVoid };
    if (namespace !== 'html') element.ns = namespace;
    if (raw) element.raw = raw;
    if (this.#ns === 'html' && /^(?:textarea|pre|listing)$/.test(lower)) {
      element.preserveLeadingNewline = true;
    }
    return element;
  }

  // Raw-text / RCDATA content (style, script, textarea, title): the HTML parser
  // reads it as text up to the element's own end tag — `</` + the tag name
  // (ASCII case-insensitive) + whitespace, `/`, `>` or the end. Markup and
  // comments inside are plain text; expressions still split it.
  #parseRawChildren(tag: string): ASTNode[] {
    const children: ASTNode[] = [];
    while (!this.#atEnd()) {
      if (this.#atExprBoundary()) {
        children.push({ type: 'expression', index: this.#consumeExpr() });
        continue;
      }
      const s = this.#current();
      // Compare candidates in place: lower-casing the whole segment could change
      // its length (e.g. U+0130) and shift every offset after it.
      const until = rawEnd(s, this.#pos, tag);
      if (until > this.#pos) children.push({ type: 'text', value: s.slice(this.#pos, until) });
      this.#pos = until;
      if (until < s.length) break;
    }
    return children;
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
      if (this.#peek() === GT) {
        this.#advance();
      }
    }
  }

  #parseAttributes(): AttributeNode[] {
    const attrs: AttributeNode[] = [];

    while (true) {
      this.#skipWhitespace();

      const c = this.#peek();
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
      this.#advance();
      return { kind: 'static', name: '', value: '' };
    }

    // Check for = (value assignment)
    this.#skipWhitespace();

    if (this.#peek() !== EQ) {
      // Boolean attribute with no value: <input disabled>
      return { kind: 'static', name, value: '' };
    }

    // Skip =
    this.#advance();

    // Skip optional quote
    this.#skipWhitespace();
    let quoteChar = 0;
    const qc = this.#peek();
    if (qc === QUOTE || qc === APOS) {
      quoteChar = qc;
      this.#advance();
    }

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
      if (quoteChar) this.#advance();

      return { kind: kind ?? 'dynamic', name, index: exprIdx };
    }

    // Static value
    let value: string;
    if (quoteChar) {
      value = this.#readUntil(quoteChar);
      // Literal text followed by an expression, e.g. `class="x-${y}-z"`.
      // There is no concatenated-attribute AST node, so this is rejected
      // rather than emitting a truncated static attribute.
      if (this.#atExprBoundary()) throw interpolatedAttrError(name);
      if (this.#peek() === quoteChar) {
        this.#advance();
      }
    } else {
      // Unquoted — read until whitespace or >
      const start = this.#pos;
      while (
        this.#pos < s.length &&
        !isWhitespace(s.charCodeAt(this.#pos)) &&
        s.charCodeAt(this.#pos) !== GT &&
        s.charCodeAt(this.#pos) !== SLASH
      ) {
        this.#pos++;
      }
      value = s.slice(start, this.#pos);
      // e.g. `class=a-${b}`: the value runs into an expression.
      if (this.#atExprBoundary()) throw interpolatedAttrError(name);
    }

    return { kind: 'static', name, value };
  }
}
