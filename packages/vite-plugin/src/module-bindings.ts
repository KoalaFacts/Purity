import {
  Visitor,
  type ArrowFunctionExpression,
  type CallExpression,
  type Expression,
  type Function as Fn,
  type ParamPattern,
  type Program,
} from 'oxc-parser';
import { getterKind, primitiveResult } from './static-bindings.ts';

function importsOf(program: Program) {
  const imports = new Map<string, string>();
  for (const stmt of program.body) {
    if (stmt.type !== 'ImportDeclaration' || stmt.importKind === 'type') continue;
    const from = stmt.source.value;
    const core = from === '@purityjs/core' || from === '@purityjs/core/csr';
    for (const spec of stmt.specifiers) {
      if (
        spec.type !== 'ImportSpecifier' ||
        spec.importKind === 'type' ||
        spec.imported.type !== 'Identifier'
      )
        continue;
      const name = spec.imported.name;
      if (
        (name === 'virtualEach' && from === '@purityjs/core/virtual') ||
        (name === 'each' && (core || from === '@purityjs/core/list-runtime')) ||
        (name === 'list' && core) ||
        ((name === 'state' || name === 'compute') && (core || from === '@purityjs/signals')) ||
        (name === 'html' &&
          spec.local.name === 'html' &&
          (from === '@purityjs/core/jit' || from === '@purityjs/core/jit-client'))
      )
        imports.set(spec.local.name, name);
    }
  }
  return imports;
}

interface Scope {
  type: string;
  parent?: Scope;
  // Null shadows a name without proving an immutable initializer.
  bindings?: Map<string, Expression | null>;
}

// Direct state calls can read, write a primitive, or use a primitive updater.
// Passing a function to .set stores it as data, so member calls stay opaque.
function scalarCall(call: CallExpression) {
  if (!call.arguments.length) return true;
  const [arg] = call.arguments;
  return (
    call.arguments.length === 1 &&
    arg.type !== 'SpreadElement' &&
    (primitiveResult(arg) || getterKind(arg) === 'text')
  );
}

// Lists and text use one module walk. Resolve after traversal so even a
// later declaration shadows a candidate.
export function analyzeBindings(
  program: Program,
  keyedSelection: boolean,
  windowed: boolean,
  slots: readonly Expression[],
) {
  const imports = importsOf(program);
  const helpers = new Set(imports.values());
  const select = keyedSelection && helpers.has('state');
  const canMatchRows =
    (select || windowed) &&
    (helpers.has('each') || helpers.has('virtualEach')) &&
    helpers.has('html');
  const text = slots.length > 0 && helpers.has('html');
  if (
    !text &&
    !(select && (canMatchRows || helpers.has('list'))) &&
    !(windowed && canMatchRows && helpers.has('each'))
  )
    return;

  const root: Scope = { type: 'Program' };
  let scope = root;
  const at = new Map<number, Scope>();
  function enter(node: { type: string }) {
    scope = { type: node.type, parent: scope };
  }
  function leave() {
    scope = scope.parent!;
  }
  function locate(node: { start: number }) {
    at.set(node.start, scope);
  }
  function bind(p: ParamPattern | null, owner = scope, init?: Expression) {
    if (!p) return;
    switch (p.type) {
      case 'Identifier': {
        const bindings = (owner.bindings ??= new Map());
        bindings.set(p.name, bindings.has(p.name) ? null : (init ?? null));
        break;
      }
      case 'ArrayPattern':
        for (const el of p.elements) bind(el, owner);
        break;
      case 'ObjectPattern':
        for (const prop of p.properties)
          bind(prop.type === 'RestElement' ? prop.argument : prop.value, owner);
        break;
      case 'AssignmentPattern':
        bind(p.left, owner);
        break;
      case 'RestElement':
        bind(p.argument, owner);
        break;
      case 'TSParameterProperty':
        bind(p.parameter, owner);
        break;
    }
  }
  function params(fn: Fn | ArrowFunctionExpression) {
    if (fn.type === 'FunctionDeclaration') bind(fn.id);
    enter(fn);
    if (fn.type === 'FunctionExpression') bind(fn.id);
    for (const param of fn.params) bind(param);
    // Row selection reads are resolved inside the row's getter.
    if (fn.type === 'ArrowFunctionExpression') locate(fn);
  }

  const candidates: CallExpression[] = [];
  let importedString = false;
  let unsupported = false;
  // Unaccounted references disqualify a state, even a shorthand export
  // or an unrelated use of the same spelling in another scope.
  const localState = text && helpers.has('state');
  const safe = new Set(slots.map((slot) => slot.start));
  const escaped = new Set<string>();
  let dynamic = false;
  new Visitor({
    Identifier(id) {
      if (text) locate(id);
      if (!localState) return;
      if (id.name === 'eval') dynamic = true;
      if (!safe.has(id.start)) escaped.add(id.name);
    },
    // JSX lowering can introduce implicit calls to a configured factory.
    JSXElement() {
      dynamic = true;
    },
    JSXFragment() {
      dynamic = true;
    },
    TaggedTemplateExpression: locate,
    ExportNamedDeclaration(node) {
      if (localState && node.declaration?.type === 'VariableDeclaration') {
        for (const { id } of node.declaration.declarations) {
          if (id.type === 'Identifier') escaped.add(id.name);
        }
      }
    },
    BlockStatement: enter,
    'BlockStatement:exit': leave,
    ForStatement: enter,
    'ForStatement:exit': leave,
    ForInStatement: enter,
    'ForInStatement:exit': leave,
    ForOfStatement: enter,
    'ForOfStatement:exit': leave,
    SwitchStatement: enter,
    'SwitchStatement:exit': leave,
    StaticBlock: enter,
    'StaticBlock:exit': leave,
    FunctionDeclaration: params,
    'FunctionDeclaration:exit': leave,
    FunctionExpression: params,
    'FunctionExpression:exit': leave,
    ArrowFunctionExpression: params,
    'ArrowFunctionExpression:exit': leave,
    TSDeclareFunction(node) {
      bind(node.id);
    },
    ClassDeclaration(node) {
      bind(node.id);
    },
    ClassExpression(node) {
      enter(node);
      bind(node.id);
    },
    'ClassExpression:exit': leave,
    CatchClause(node) {
      enter(node);
      bind(node.param);
    },
    'CatchClause:exit': leave,
    ImportDeclaration(node) {
      if (node.specifiers.some((spec) => spec.local.name === 'String')) importedString = true;
    },
    TSImportEqualsDeclaration(node) {
      bind(node.id);
    },
    TSModuleDeclaration(node) {
      if (!node.declare) unsupported = true;
    },
    TSEnumDeclaration() {
      unsupported = true;
    },
    WithStatement() {
      unsupported = true;
    },
    VariableDeclaration(node) {
      // A preceding switch case may never execute. Only accept declarations
      // belonging directly to the program or an enclosing block.
      const direct = scope.type === 'Program' || scope.type === 'BlockStatement';
      for (const { id, init } of node.declarations) {
        const value = direct && id.type === 'Identifier' && node.kind === 'const' ? init : null;
        if (localState && value) safe.add(id.start);
        // Reject var collisions conservatively, including hoists from nested blocks.
        bind(id, node.kind === 'var' ? root : scope, value ?? undefined);
      }
    },
    CallExpression(call) {
      if (call.callee.type !== 'Identifier' || call.optional) return;
      locate(call);
      if (localState && scalarCall(call)) safe.add(call.callee.start);
      const helper = imports.get(call.callee.name);
      if (
        (select && helper === 'list') ||
        (canMatchRows && (helper === 'each' || helper === 'virtualEach'))
      )
        candidates.push(call);
    },
  }).visit(program);

  if (unsupported) return;
  // Resolve after visiting the whole module, including later declarations.
  // Look up enclosing scopes only, independent of sibling component count.
  function lookup(name: string, pos: number) {
    let init: Expression | undefined;
    let current = at.get(pos);
    if (!current) return null;
    for (; current; current = current.parent) {
      const value = current.bindings?.get(name);
      if (value === undefined) continue;
      if (value === null || init) return null;
      init = value;
    }
    return init;
  }
  function shadowed(name: string, pos: number) {
    return lookup(name, pos) !== undefined;
  }
  function initializer(name: string, pos: number) {
    const init = lookup(name, pos);
    if (init && init.end <= pos) return init;
  }
  function importedCall(init: Expression) {
    if (
      init.type === 'CallExpression' &&
      !init.optional &&
      init.callee.type === 'Identifier' &&
      !shadowed(init.callee.name, init.start)
    )
      return imports.get(init.callee.name);
  }
  function fromState(selected: string, pos: number, call: CallExpression) {
    const init = initializer(selected, pos);
    return init && init.end <= call.start && importedCall(init) === 'state';
  }

  // Follow only immutable, earlier declarations. Resolve each alias at its
  // own source position so a local shadow at the template cannot capture it.
  function scalar(expr: Expression, depth = 0): boolean {
    if (depth > 12) return false;
    if (expr.type === 'ArrowFunctionExpression') {
      const body = expr.body;
      return (
        getterKind(expr) === 'text' ||
        (!expr.async &&
          body.type === 'CallExpression' &&
          !body.optional &&
          !body.arguments.length &&
          body.callee.type === 'Identifier' &&
          scalar(body.callee, depth + 1))
      );
    }
    if (expr.type !== 'Identifier') return false;
    const init = initializer(expr.name, expr.start);
    if (!init) return false;
    if (init.type !== 'CallExpression') return scalar(init, depth + 1);
    const [arg] = init.arguments;
    if (init.arguments.length !== 1 || arg.type === 'SpreadElement') return false;
    const helper = importedCall(init);
    if (helper === 'compute') return getterKind(arg) === 'text';
    return helper === 'state' && !dynamic && !escaped.has(expr.name) && primitiveResult(arg);
  }
  const textSlots = new Set<number>();
  if (text) {
    for (const slot of slots) {
      if (!shadowed('html', slot.start) && scalar(slot)) textSlots.add(slot.start);
    }
  }
  return { imports, shadowed, fromState, importedString, candidates, select, textSlots };
}

export type ModuleBindings = NonNullable<ReturnType<typeof analyzeBindings>>;
