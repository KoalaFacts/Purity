import type { ASTNode, FragmentNode } from '@purityjs/compiler';
import type { Expression } from 'oxc-parser';
import { emitNumericKernel, type NumericInstruction } from './numeric-kernel.ts';

interface Kernel {
  body: Expression;
  reads: Expression[];
  program: NumericInstruction[];
}

interface BindingPlan {
  bindingGroups: number[];
  kernels: Map<number, Kernel>;
}

// Static paths are local to a template. Preserve the distinction between
// reading a row, its id and its label accessor. Never dereference the path.
function readPath(node: Expression, depth = 0): string | undefined {
  if (depth > 16) return;
  if (node.type === 'Identifier' && node.name !== 'eval') return node.name;
  if (node.type === 'CallExpression' && !node.optional && !node.arguments.length) {
    const callee = readPath(node.callee, depth + 1);
    if (callee) return callee + '()';
  }
  if (
    node.type === 'MemberExpression' &&
    !node.optional &&
    !node.computed &&
    node.property.type === 'Identifier'
  ) {
    const object = readPath(node.object, depth + 1);
    if (object) return object + '.' + node.property.name;
  }
}

// Only partition watches. Runtime tracking still records every read, including
// those hidden inside accessors. Collect an arithmetic program in the same
// walk. Falling back to JS need not discard the dependency set.
function analyze(body: Expression, wasm: boolean) {
  const paths = new Set<string>();
  let kernel: Kernel | undefined =
    wasm && body.type === 'BinaryExpression' ? { body, reads: [], program: [] } : undefined;
  let reducedFirstRead = false;
  let remaining = 64;
  function visit(node: Expression): boolean {
    if (--remaining < 0) return false;
    if (node.type === 'Literal') {
      if (typeof node.value === 'number' && Number.isFinite(node.value))
        kernel?.program.push(node.value);
      else kernel = undefined;
      return true;
    }
    if (node.type === 'BinaryExpression' && node.left.type !== 'PrivateIdentifier') {
      if (!visit(node.left) || !visit(node.right)) return false;
      const op = node.operator;
      if (kernel && (op === '+' || op === '-' || op === '*' || op === '/')) {
        if (kernel.reads.length === 1) reducedFirstRead = true;
        kernel.program.push(op);
      } else kernel = undefined;
      return true;
    }
    // A literal choice such as a class toggle reads only its condition.
    // Dynamic branches with the same union can have different active inputs.
    if (
      node.type === 'ConditionalExpression' &&
      node.consequent.type === 'Literal' &&
      node.alternate.type === 'Literal'
    ) {
      kernel = undefined;
      return visit(node.test);
    }
    if (
      node.type === 'CallExpression' &&
      !node.optional &&
      node.callee.type === 'Identifier' &&
      ['String', 'Number', 'Boolean'].includes(node.callee.name) &&
      node.arguments.length === 1 &&
      node.arguments[0].type !== 'SpreadElement'
    ) {
      kernel = undefined;
      paths.add(node.callee.name);
      return visit(node.arguments[0]);
    }
    const path = readPath(node);
    if (!path) return false;
    paths.add(path);
    // Never move a second read before a coercion of the first operand.
    // Preserve observable valueOf calls and the order of thrown errors.
    if (
      kernel &&
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier' &&
      !reducedFirstRead &&
      kernel.reads.length < 2
    ) {
      kernel.program.push(kernel.reads.length ? 'y' : 'x');
      kernel.reads.push(node);
    } else kernel = undefined;
    return true;
  }
  if (!visit(body) || !paths.size) return;
  return { key: JSON.stringify([...paths].sort()), kernel };
}

export function planBindings(
  ast: FragmentNode,
  expressions: Expression[],
  wasm: boolean,
): BindingPlan {
  const bindingGroups = new Array<number>(expressions.length).fill(0);
  const groups = new Map<string, number>();
  const kernels = new Map<number, Kernel>();
  function plan(index: number) {
    const expr = expressions[index]!;
    let key: string | undefined;
    if (expr.type === 'Identifier' || expr.type === 'MemberExpression') {
      const path = readPath(expr);
      if (path) key = JSON.stringify([path + '()']);
    } else if (expr.type === 'ArrowFunctionExpression') {
      if (!expr.async && !expr.params.length && expr.body.type !== 'BlockStatement') {
        const result = analyze(expr.body, wasm);
        key = result?.key;
        if (result?.kernel) kernels.set(index, result.kernel);
      }
      // Never merge an opaque getter with another getter on a guess.
      if (!key) bindingGroups[index] = -index - 1;
    }
    if (!key) return;
    if (!groups.has(key)) groups.set(key, groups.size + 1);
    bindingGroups[index] = groups.get(key)!;
  }
  function walk(node: ASTNode) {
    if (node.type === 'expression') plan(node.index);
    if (node.type === 'element') {
      for (const attr of node.attributes) {
        if (attr.kind !== 'static' && attr.kind !== 'event' && attr.kind !== 'bind')
          plan(attr.index);
      }
      if (node.raw) return;
    }
    if (node.type === 'element' || node.type === 'fragment') node.children.forEach(walk);
  }
  walk(ast);
  return { bindingGroups, kernels };
}

// Link only after the template compiled successfully. Identical programs
// share an instance across templates without moving reads out of the getter.
export class KernelLinker {
  private readonly names = new Map<string, string>();

  private readonly prefix: string;
  private readonly hoists: string[];

  constructor(prefix: string, hoists: string[]) {
    this.prefix = prefix;
    this.hoists = hoists;
  }

  render({ body, program, reads }: Kernel, source: string, start: number, end: number): string {
    const key = JSON.stringify(program);
    let name = this.names.get(key);
    if (!name) {
      name = `${this.prefix}_kernel_${this.names.size}`;
      this.hoists.push(emitNumericKernel(name, program));
      this.names.set(key, name);
    }
    const args = reads.map((read) => source.slice(read.start, read.end));
    return (
      source.slice(start, body.start) + `${name}(${args.join(',')})` + source.slice(body.end, end)
    );
  }
}
