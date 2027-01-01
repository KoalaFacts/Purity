import { condenseWhitespace, type ASTNode, type FragmentNode } from '@purityjs/compiler';
import type { Expression } from 'oxc-parser';

type Constant = string | number | boolean | null;

// Evaluate only a bounded tree of primitives. Never call application code,
// look up globals, read object properties or evaluate arbitrary JS source.
function constant(expr: Expression, depth = 0): Constant | undefined {
  if (depth > 12) return;
  switch (expr.type) {
    case 'Literal': {
      if ('regex' in expr || 'bigint' in expr) return;
      const value = expr.value;
      if (
        value === null ||
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        typeof value === 'number'
      )
        return value;
      return;
    }
    case 'TemplateLiteral':
      if (!expr.expressions.length) return expr.quasis[0].value.cooked ?? undefined;
      return;
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSTypeAssertion':
      return constant(expr.expression, depth + 1);
    case 'UnaryExpression': {
      const value = constant(expr.argument, depth + 1);
      if (value === undefined) return;
      if (expr.operator === '!') return !value;
      if (typeof value === 'number') {
        if (expr.operator === '-') return -value;
        if (expr.operator === '+') return value;
      }
      return;
    }
    case 'BinaryExpression': {
      if (expr.left.type === 'PrivateIdentifier') return;
      const a = constant(expr.left, depth + 1);
      const b = constant(expr.right, depth + 1);
      if (a === undefined || b === undefined) return;
      if (expr.operator === '+' && (typeof a === 'string' || typeof b === 'string'))
        return String(a) + String(b);
      if (typeof a !== 'number' || typeof b !== 'number') return;
      switch (expr.operator) {
        case '+':
          return a + b;
        case '-':
          return a - b;
        case '*':
          return a * b;
        case '/':
          return a / b;
        case '%':
          return a % b;
      }
    }
  }
}

function literal(expr: Expression): Constant | undefined {
  if (expr.type !== 'ArrowFunctionExpression') return constant(expr);
  if (!expr.async && !expr.params.length && expr.body.type !== 'BlockStatement')
    return constant(expr.body);
}

// Classify the result, never the operands. A call can return a Node even
// when TypeScript or the spelling of its callee suggests a primitive.
export function primitiveResult(expr: Expression, depth = 0): boolean {
  if (depth > 12) return false;
  switch (expr.type) {
    case 'Literal':
      return !('regex' in expr);
    case 'TemplateLiteral':
    case 'UnaryExpression':
    case 'BinaryExpression':
      return true;
    case 'ConditionalExpression':
      return (
        primitiveResult(expr.consequent, depth + 1) && primitiveResult(expr.alternate, depth + 1)
      );
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
      return primitiveResult(expr.expression, depth + 1);
    default:
      return false;
  }
}

export function getterKind(expr: Expression): true | 'text' | undefined {
  if (expr.type === 'FunctionExpression') return true;
  if (expr.type !== 'ArrowFunctionExpression') return;
  return !expr.async && expr.body.type !== 'BlockStatement' && primitiveResult(expr.body)
    ? 'text'
    : true;
}

// Only fold ordinary display attributes. URL checks, form state, events,
// properties and two-way bindings keep their original compiler paths.
const DISPLAY = /^(?:class|title|role|aria-[a-z-]+|data-[a-z0-9_-]+)$/;
const SPECIAL =
  /^(?:script|style|template|pre|textarea|title|noscript|xmp|plaintext|listing|iframe|noembed|noframes|table|tbody|thead|tfoot|tr|colgroup|select|option|optgroup)$/i;
const safeText = (text: string) => !/[\0\r]/.test(text);

// Reflected properties and their attributes can write the same DOM state.
export function bindingTarget(name: string) {
  if (/^class(name|list)?$/i.test(name)) return 'class';
  return name.toLowerCase().replace(/^aria-/, 'aria');
}

// A fully static template switches from HTML parsing to DOM construction.
// Do not change how raw text, custom elements or parser-sensitive trees mount.
function ordinary(node: ASTNode, tableRow = false): boolean {
  if (node.type !== 'element') return true;
  if (
    node.ns ||
    node.raw ||
    node.tag.includes('-') ||
    (SPECIAL.test(node.tag) && !(tableRow && node.tag === 'tr'))
  )
    return false;
  const targets = node.attributes.length > 1 ? new Set<string>() : undefined;
  for (const a of node.attributes) {
    const name = bindingTarget(a.name);
    if (name === 'is' || targets?.has(name)) return false;
    if (
      (a.kind === 'prop' || a.kind === 'reactive-prop') &&
      /^(?:textcontent|innertext|outertext|innerhtml|outerhtml|aria.*elements?)$/.test(name)
    )
      return false;
    targets?.add(name);
  }
  return node.children.every((child) => ordinary(child));
}

export type FrozenFields = Map<string, 'display' | 'primitive'>;
interface DisplayRead {
  value: Expression;
  textNode: boolean;
}

// Return the expressions to read once, in compacted slot order. Reject the
// whole row on uncertainty so the shared watch keeps its original read order.
export function displayReads(
  tree: FragmentNode,
  expressions: Expression[],
  fields: FrozenFields,
  item: string,
  standardString: boolean,
): DisplayRead[] | undefined {
  // A proven table row keeps the compiler's original parsed prototype.
  // An empty result also proves a literal or fully folded single root.
  if (!standardString || (expressions.length && !fields.size)) return;
  const { children } = condenseWhitespace(tree) as FragmentNode;
  const [root] = children;
  if (children.length !== 1 || root.type !== 'element' || !ordinary(root, true)) return;
  const attributes = new Set<number>();
  let count = 0;
  function display(node: ASTNode): boolean {
    if (node.type === 'expression') count++;
    if (node.type !== 'element') return true;
    for (const attr of node.attributes) {
      if (attr.kind === 'static') continue;
      if (attr.kind !== 'dynamic' || !DISPLAY.test(attr.name)) return false;
      attributes.add(attr.index);
    }
    return node.children.every(display);
  }
  if (!display(root) || attributes.size + count !== expressions.length) return;
  const simple = root.children.every((ch) => ch.type === 'text' || ch.type === 'expression');
  const reads: DisplayRead[] = [];
  for (const [index, expr] of expressions.entries()) {
    if (
      expr.type !== 'ArrowFunctionExpression' ||
      expr.async ||
      expr.params.length ||
      expr.body.type === 'BlockStatement'
    )
      return;
    const body = expr.body;
    const convert =
      body.type === 'CallExpression' &&
      !body.optional &&
      body.callee.type === 'Identifier' &&
      body.callee.name === 'String' &&
      body.arguments.length === 1;
    const field = convert ? body.arguments[0] : body;
    if (
      field.type !== 'MemberExpression' ||
      field.optional ||
      field.computed ||
      field.property.type !== 'Identifier' ||
      field.object.type !== 'CallExpression' ||
      field.object.callee.type !== 'Identifier' ||
      field.object.callee.name !== item
    )
      return;
    const kind = fields.get(field.property.name);
    // The one-time attribute writer expects a string or number. A bare
    // null/false needs removal, while text already has scalar semantics.
    const attr = attributes.has(index);
    if (!kind || (attr && !convert && kind !== 'display')) return;
    // Both setAttribute and createTextNode already coerce strings/numbers.
    // Cloned rows retain their existing text placeholders and swap helper.
    reads.push({
      value: kind === 'display' ? field : body,
      textNode: simple && !attr && (convert || kind === 'display'),
    });
  }
  return reads;
}

export function foldStaticBindings(ast: FragmentNode, expressions: Expression[]) {
  if (!expressions.length) return;
  const values = expressions.map(literal);
  if (!values.some((value) => value !== undefined)) return;

  const tree = condenseWhitespace(ast) as FragmentNode;
  const root = tree.children[0];
  // Keep fragments and foreign elements on their current creation path.
  if (tree.children.length !== 1 || root.type !== 'element' || !ordinary(root)) return;

  const simple = root.children.every((ch) => ch.type === 'text' || ch.type === 'expression');
  const removed = new Map<number, string>();
  const needsDOM: number[] = [];
  function visit(node: ASTNode) {
    if (node.type !== 'element') return;
    for (const attr of node.attributes) {
      if (attr.kind !== 'dynamic' || !DISPLAY.test(attr.name)) continue;
      const value = values[attr.index];
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      const text = String(value);
      if (safeText(text)) removed.set(attr.index, text);
    }
    node.children.forEach((child, i) => {
      if (child.type !== 'expression') return visit(child);
      const value = values[child.index];
      if (value === undefined) return;
      const text = value === null || value === false ? '' : String(value);
      if (!safeText(text) || (!text.trim() && text.includes('\n'))) return;
      // Mixed complex factories parse HTML. Keep their empty or adjacent
      // text slots distinct so later positional bindings still line up.
      const prev = node.children[i - 1];
      if (
        !text ||
        prev?.type === 'text' ||
        node.children[i + 1]?.type === 'text' ||
        (prev?.type === 'expression' && removed.has(prev.index))
      )
        needsDOM.push(child.index);
      removed.set(child.index, text);
    });
  }
  visit(root);
  if (!simple && removed.size !== expressions.length)
    for (const index of needsDOM) removed.delete(index);
  if (!removed.size) return;

  // Keep source slots for rendering nested tags. Compact the runtime value
  // array without discarding unused expressions that may have side effects.
  const slots: number[] = [];
  const index = expressions.map((_, i) => (removed.has(i) ? -1 : slots.push(i) - 1));
  function remap(node: ASTNode): ASTNode {
    if (node.type === 'expression') {
      const value = removed.get(node.index);
      return value === undefined ? { ...node, index: index[node.index] } : { type: 'text', value };
    }
    if (node.type !== 'element') return node;
    return {
      ...node,
      attributes: node.attributes.map((attr) => {
        if (attr.kind === 'static') return attr;
        const value = removed.get(attr.index);
        return value === undefined
          ? { ...attr, index: index[attr.index] }
          : { kind: 'static', name: attr.name, value };
      }),
      children: node.children.map(remap),
    };
  }
  return { ast: { ...tree, children: [remap(root)] }, slots };
}
