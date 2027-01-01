import { parseSync, Visitor, type Expression } from 'oxc-parser';
import type { Edit } from './text-edits.ts';

// Specialize the linked CSR factory at its only call site. The compiler
// still owns all DOM writes, URL checks, memoization and watch ordering.
// Fuse single-use getter locals into that same watch or substitute proven
// display values directly into the compiler's one-time DOM writes.
export function windowInstance(
  factory: string,
  template: string,
  slots: string[],
  reads: Map<number, string> | undefined,
  isState: (index: number) => boolean,
  hoists: string[],
  block: boolean,
): string | undefined {
  if (reads && !reads.size) return;
  const once = !reads;
  const code = '(' + factory + ')';
  const { program, errors } = parseSync('factory.js', code, { preserveParens: false });
  const [stmt] = program.body;
  if (errors.length || stmt?.type !== 'ExpressionStatement') return;
  let instance: Expression = stmt.expression;
  const params = once ? [] : ['_w'];
  const args = once ? [] : ['__purity_watch__'];
  const shared: string[] = [];
  // Keep the prototype and shared attribute writer at module scope.
  if (instance.type === 'CallExpression' && instance.callee.type === 'FunctionExpression') {
    for (const part of instance.callee.body?.body ?? []) {
      if (part.type === 'VariableDeclaration') {
        const [tpl] = part.declarations;
        if (
          part.declarations.length !== 1 ||
          tpl.id.type !== 'Identifier' ||
          tpl.id.name !== '_t' ||
          !tpl.init
        )
          return;
        shared.push(`const ${template}=${code.slice(tpl.init.start, tpl.init.end)};`);
        params.push('_t');
        args.push(template);
      } else if (part.type === 'FunctionDeclaration' && part.id?.name === '_attr') {
        const helper = `const __purity_attr__=${code.slice(part.start, part.end)};`;
        if (!hoists.includes(helper)) shared.push(helper);
        params.push('_attr');
        args.push('__purity_attr__');
      } else if (part.type === 'ReturnStatement' && part.argument) instance = part.argument;
      else return;
    }
  }
  if (instance.type !== 'FunctionExpression' || !instance.body) return;
  const { body } = instance;
  const aliases = new Map<string, number>();
  const uses = new Map<string, number>();
  const calls = new Map<string, Edit>();
  const refs = new Map<number, { end: number; index: number }>();
  const edits: Edit[] = [];
  let valid = true;
  function slot(expr: Expression | null | undefined) {
    if (
      expr?.type === 'MemberExpression' &&
      expr.object.type === 'Identifier' &&
      expr.object.name === '_v' &&
      expr.computed &&
      expr.property.type === 'Literal' &&
      typeof expr.property.value === 'number'
    )
      return expr.property.value;
  }
  new Visitor({
    VariableDeclarator({ id, init }) {
      if (!reads) return;
      const i = slot(init);
      if (
        id.type === 'Identifier' &&
        /^_(a|x)v\d+$/.test(id.name) &&
        i !== undefined &&
        reads.has(i)
      )
        aliases.set(id.name, i);
    },
    Identifier({ name, start }) {
      if (start <= body.start || start >= body.end) return;
      // Raw-text bindings still use the deferred inflater. Group bindings
      // and other consumers of the full slot vector need the regular ABI.
      if ((once && name === '_w') || name === '_d' || (name === '_v' && !refs.has(start)))
        valid = false;
      uses.set(name, (uses.get(name) ?? 0) + 1);
    },
    MemberExpression(node) {
      const i = slot(node);
      if (i !== undefined) refs.set(node.start, { end: node.end, index: i });
    },
    CallExpression(call) {
      const { callee } = call;
      const i = slot(callee);
      // ::value invokes its signal with the slots array as receiver. Only
      // a known state accessor can safely lose this receiver.
      if (i !== undefined && !isState(i)) valid = false;
      if (reads && callee.type === 'Identifier' && !call.arguments.length) {
        const index = aliases.get(callee.name);
        if (index !== undefined)
          calls.set(callee.name, { start: call.start, end: call.end, out: reads.get(index)! });
      }
    },
  }).visit(program);
  if (!valid) return;
  const fused = new Set(once ? slots.keys() : []);
  for (const [alias, call] of calls) {
    if (uses.get(alias) !== 2) continue;
    fused.add(aliases.get(alias)!);
    edits.push(call);
  }
  if (!fused.size) return;
  // Evaluate every other interpolation as an argument in source order,
  // including event handlers and one-time selection initializers.
  slots.forEach((value, i) => {
    if (fused.has(i)) return;
    params.push('_p' + i);
    args.push(value);
  });
  for (const [start, { end, index }] of refs) {
    edits.push({ start, end, out: once ? slots[index] : fused.has(index) ? '0' : '_p' + index });
  }
  let out = '';
  let pos = body.start;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    if (edit.start < pos || edit.end > body.end) return;
    out += code.slice(pos, edit.start) + edit.out;
    pos = edit.end;
  }
  hoists.push(...shared);
  const source = out + code.slice(pos, body.end);
  if (block && fused.size === slots.length) {
    if (!params.length) return source;
    const imports = params.map((param, i) => param + '=' + args[i]).join(',');
    return `{const ${imports};${source.slice(1)}`;
  }
  return `((${params.join(',')})=>${source})(${args.join(',')})`;
}
