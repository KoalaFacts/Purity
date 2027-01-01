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
  // Null shadows a name without a candidate initializer or function body.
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

export type FilterMode = boolean | 'indexed' | 'adaptive';

// Lists and child expressions use one module walk. Resolve after traversal so even a
// later declaration shadows a candidate.
export function analyzeBindings(
  program: Program,
  keyedSelection: boolean,
  windowed: boolean,
  slots: readonly Expression[],
  incrementalFilter: FilterMode = false,
) {
  const imports = importsOf(program);
  const helpers = new Set(imports.values());
  const select = keyedSelection && helpers.has('state');
  const canMatchRows =
    (select || windowed) &&
    (helpers.has('each') || helpers.has('virtualEach')) &&
    helpers.has('html');
  const text = slots.length > 0 && helpers.has('html');
  const filters = incrementalFilter && helpers.has('compute');
  const collections = filters || windowed;
  if (
    !filters &&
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
    if (fn.type === 'FunctionDeclaration') {
      bind(fn.id, scope, fn);
      if (children && fn.id) safe.add(fn.id.start);
    }
    enter(fn);
    if (fn.type === 'FunctionExpression') bind(fn.id);
    for (const param of fn.params) bind(param);
    // Row selection reads are resolved inside the row's getter.
    if (fn.type === 'ArrowFunctionExpression') locate(fn);
  }

  const candidates: CallExpression[] = [];
  const computes: CallExpression[] = [];
  // Only the declaration and one filter receiver may name a private array.
  // Count even shorthand references and same-spelled names in other scopes.
  const mentions = new Map<string, number>();
  const declarations = incrementalFilter === 'indexed' ? new Map<Expression, number>() : undefined;
  let customBuiltins = false;
  // Only direct Array.from and Object.freeze references establish a
  // snapshot. Aliases can replace either method through another name.
  const directBuiltins = collections ? new Set<number>() : undefined;
  let standardCollections = true;
  let standardString = true;
  let standardDOM = true;
  let typeReference = -1;
  let importedString = false;
  let unsupported = false;
  // Unaccounted references disqualify a state or writable function,
  // even an unrelated use of the same spelling in another scope.
  const localState = text && helpers.has('state');
  const children = text && slots.some((expr) => expr.type === 'CallExpression');
  const safe = new Set(
    slots.filter((slot) => slot.type === 'Identifier').map((slot) => slot.start),
  );
  const escaped = new Set<string>();
  const unsafeWrites = new Set<string>();
  let dynamic = false;
  new Visitor({
    TSTypeReference({ typeName }) {
      // An annotation such as root: HTMLElement never exposes a prototype.
      typeReference = typeName.start;
    },
    Identifier(id) {
      if (text) locate(id);
      if (filters) mentions.set(id.name, (mentions.get(id.name) ?? 0) + 1);
      if (id.name === 'eval') dynamic = true;
      // User-supplied DOM methods can register cleanup even without a watch.
      // Keep the owner when the module may replace the creation primitives.
      if (
        directBuiltins &&
        id.start !== typeReference &&
        /^(?:Document|Node|Element|HTML\w*Element|createElement|createTextNode|cloneNode|setAttribute|appendChild|replaceWith)$/.test(
          id.name,
        )
      )
        standardDOM = false;
      // Require direct String calls. An escaped global can replace String
      // under a computed key, through destructuring or via Reflect.set.
      if (
        standardString &&
        directBuiltins &&
        /^(?:String|window|document|self|top|parent|frames|defaultView|contentWindow)$/.test(
          id.name,
        ) &&
        !directBuiltins.has(id.start)
      )
        standardString = false;
      if (
        directBuiltins &&
        (id.name === 'globalThis' ||
          ((id.name === 'Object' || id.name === 'Array') && !directBuiltins.has(id.start)))
      )
        standardCollections = false;
      if (!localState && !children) return;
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
      if ((localState || filters) && node.declaration?.type === 'VariableDeclaration') {
        for (const { id } of node.declaration.declarations) {
          if (id.type !== 'Identifier') continue;
          if (localState) escaped.add(id.name);
          if (filters) mentions.set(id.name, Infinity);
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
      if (
        collections &&
        node.specifiers.some(({ local }) => local.name === 'Object' || local.name === 'Array')
      )
        customBuiltins = true;
    },
    MemberExpression({ object, computed }) {
      // A direct window.name or document.name access identifies the property.
      // Its name is visited separately, so window.String and window.self
      // still invalidate the proof.
      if (
        !computed &&
        object.type === 'Identifier' &&
        (object.name === 'window' || object.name === 'document')
      )
        directBuiltins?.add(object.start);
    },
    AssignmentExpression({ left }) {
      // A local replacement of a collection intrinsic invalidates the proof
      // even if the module restores the original method before filtering.
      if (!collections) return;
      let target = left;
      while (target.type === 'MemberExpression') {
        if (
          target.object.type === 'Identifier' &&
          ['Object', 'Array', 'String'].includes(target.object.name)
        )
          customBuiltins = true;
        if (target.object.type !== 'MemberExpression') break;
        target = target.object;
      }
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
        if (filters && value) declarations?.set(value, id.start);
        if (localState && value) safe.add(id.start);
        // Reject var collisions conservatively, including hoists from nested blocks.
        bind(id, node.kind === 'var' ? root : scope, value ?? undefined);
      }
    },
    CallExpression(call) {
      if (collections && call.callee.type === 'MemberExpression') {
        locate(call);
        const { object, property, computed } = call.callee;
        if (
          directBuiltins &&
          !computed &&
          object.type === 'Identifier' &&
          property.type === 'Identifier' &&
          ((object.name === 'Object' && property.name === 'freeze') ||
            (object.name === 'Array' && property.name === 'from'))
        )
          directBuiltins.add(object.start);
      }
      if (call.callee.type !== 'Identifier' || call.optional) return;
      if (call.callee.name === 'String') directBuiltins?.add(call.callee.start);
      locate(call);
      if (localState || children) safe.add(call.callee.start);
      if (localState && !scalarCall(call)) unsafeWrites.add(call.callee.name);
      const helper = imports.get(call.callee.name);
      if (filters && helper === 'compute') computes.push(call);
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
  function fromState(selected: string, pos: number, call: { start: number }) {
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
    return (
      helper === 'state' &&
      !dynamic &&
      !escaped.has(expr.name) &&
      !unsafeWrites.has(expr.name) &&
      primitiveResult(arg)
    );
  }
  // A local function declaration is writable. Only trust a direct call
  // when no other reference could replace it, including via destructuring.
  function isChild(expr: Expression) {
    if (expr.type === 'TaggedTemplateExpression')
      return expr.tag.type === 'Identifier' && expr.tag.name === 'html';
    if (expr.type !== 'CallExpression' || expr.callee.type !== 'Identifier' || dynamic)
      return false;
    const name = expr.callee.name;
    const fn = initializer(name, expr.start);
    if (
      !fn ||
      !(
        fn.type === 'FunctionDeclaration' ||
        fn.type === 'FunctionExpression' ||
        fn.type === 'ArrowFunctionExpression'
      ) ||
      fn.async ||
      fn.generator ||
      !fn.body ||
      (fn.type === 'FunctionDeclaration' && escaped.has(name))
    )
      return false;
    let body = fn.body;
    if (body.type === 'BlockStatement') {
      const [stmt] = body.body;
      if (body.body.length !== 1 || stmt.type !== 'ReturnStatement' || !stmt.argument) return false;
      body = stmt.argument;
    }
    return (
      body.type === 'TaggedTemplateExpression' &&
      body.tag.type === 'Identifier' &&
      body.tag.name === 'html' &&
      !shadowed('html', body.start)
    );
  }
  const slotKinds = new Map<number, 'text' | 'fragment' | boolean>();
  if (text) {
    for (const slot of slots) {
      if (shadowed('html', slot.start)) continue;
      const helper = !dynamic && importedCall(slot);
      if (helper === 'each' || helper === 'virtualEach' || helper === 'list')
        slotKinds.set(slot.start, 'fragment');
      else if (isChild(slot)) slotKinds.set(slot.start, false);
      else if (scalar(slot)) slotKinds.set(slot.start, 'text');
      else if (!dynamic && slot.type === 'Identifier') {
        // Escapes can change what a signal returns, but the local const
        // still holds the original accessor. Keep general DOM replacement.
        const init = initializer(slot.name, slot.start);
        const factory = init && importedCall(init);
        if (factory === 'state' || factory === 'compute') slotKinds.set(slot.start, true);
      }
    }
  }
  return {
    imports,
    computes: customBuiltins ? [] : computes,
    standardCollections: !!directBuiltins && !dynamic && !customBuiltins && standardCollections,
    standardString,
    standardDOM,
    privateArray: (name: string) => !dynamic && mentions.get(name) === 2,
    adaptive: incrementalFilter === 'adaptive' && !dynamic && !mentions.has('globalThis'),
    // A companion declarator must stay private and generated built-ins
    // must resolve to the standard global, including inside nested views.
    indexDeclaration: (name: string, init: Expression) =>
      dynamic || mentions.get(name) === Infinity || mentions.has('globalThis')
        ? undefined
        : declarations?.get(init),
    shadowed,
    initializer,
    fromState,
    importedString,
    candidates,
    select,
    slotKinds,
  };
}

export type ModuleBindings = NonNullable<ReturnType<typeof analyzeBindings>>;
