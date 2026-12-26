import {
  Visitor,
  type Argument,
  type ArrowFunctionExpression,
  type CallExpression,
  type Expression,
  type Function as Fn,
  type ParamPattern,
  type Program,
  type TaggedTemplateExpression,
} from 'oxc-parser';

export interface KeyedRow {
  call: CallExpression;
  template: TaggedTemplateExpression;
  keyText?: number[];
  keyRead: string;
  selected: string;
  bindings: { slot: number; active: string | number; inactive: string | number }[];
}

export interface KeyedList {
  call: CallExpression;
  selected: string;
  selectedRead: CallExpression;
  getter: ArrowFunctionExpression;
  active: string;
  inactive: string;
}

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
        (name === 'state' && (core || from === '@purityjs/signals')) ||
        (name === 'html' &&
          spec.local.name === 'html' &&
          (from === '@purityjs/core/jit' || from === '@purityjs/core/jit-client'))
      )
        imports.set(spec.local.name, name);
    }
  }
  return imports;
}

// Only a direct return. Moving the selection out of a row must not skip setup.
function result(fn: ArrowFunctionExpression) {
  const { body } = fn;
  let expr =
    body.type === 'BlockStatement'
      ? body.body.length === 1 && body.body[0].type === 'ReturnStatement'
        ? body.body[0].argument
        : null
      : body;
  while (
    expr?.type === 'TSAsExpression' ||
    expr?.type === 'TSSatisfiesExpression' ||
    expr?.type === 'TSTypeAssertion'
  )
    expr = expr.expression;
  return expr;
}

function property(expr: Expression | null | undefined) {
  if (
    expr?.type === 'MemberExpression' &&
    !expr.optional &&
    !expr.computed &&
    expr.property.type === 'Identifier'
  )
    return expr;
}

function read(expr: Expression) {
  if (
    expr.type === 'CallExpression' &&
    !expr.optional &&
    !expr.arguments.length &&
    expr.callee.type === 'Identifier'
  )
    return expr.callee.name;
}

function callback(arg: Argument | undefined, max: number) {
  if (
    arg?.type === 'ArrowFunctionExpression' &&
    !arg.async &&
    arg.params.length <= max &&
    arg.params[0]?.type === 'Identifier' &&
    arg.params.every((param) => param.type === 'Identifier')
  )
    return { getter: arg, name: arg.params[0].name, expr: result(arg) };
}

// An empty field denotes identity, also the default when no key is passed.
function keyField(arg?: Argument) {
  if (!arg) return '';
  const key = callback(arg, 2);
  if (!key) return;
  if (key.expr?.type === 'Identifier' && key.expr.name === key.name) return '';
  const field = property(key.expr);
  if (field?.object.type === 'Identifier' && field.object.name === key.name)
    return field.property.name;
}

function keyTest(name: string, field: string, signal: boolean) {
  return (value: Argument) => {
    if (value.type === 'SpreadElement') return false;
    if (field) {
      const item = property(value);
      if (item?.property.name !== field) return false;
      value = item.object;
    }
    return signal ? read(value) === name : value.type === 'Identifier' && value.name === name;
  };
}

function literal(expr: Expression) {
  if (expr.type === 'Literal' && typeof expr.value === 'string') return expr.value;
  const negative = expr.type === 'UnaryExpression' && expr.operator === '-';
  const num = negative ? expr.argument : expr;
  if (num.type === 'Literal' && typeof num.value === 'number' && Number.isFinite(num.value))
    return negative ? -num.value : num.value;
}

function choice(body: Expression | null | undefined, isKey: ReturnType<typeof keyTest>) {
  if (body?.type !== 'ConditionalExpression') return;
  const { test, consequent, alternate } = body;
  if (test.type !== 'BinaryExpression' || (test.operator !== '===' && test.operator !== '!=='))
    return;
  const selectedRead = isKey(test.right) ? test.left : isKey(test.left) ? test.right : undefined;
  if (selectedRead?.type !== 'CallExpression') return;
  const selected = read(selectedRead);
  const yes = literal(consequent),
    no = literal(alternate);
  if (!selected || yes === undefined || no === undefined || yes === no) return;
  return test.operator === '==='
    ? { selected, selectedRead, active: yes, inactive: no }
    : { selected, selectedRead, active: no, inactive: yes };
}

function rowRenderer(call: CallExpression) {
  if (call.arguments.length < 2 || call.arguments.length > 3) return;
  const row = callback(call.arguments[1], 3);
  const field = keyField(call.arguments[2]);
  if (!row || field === undefined) return;
  const template = row.expr;
  if (
    template?.type !== 'TaggedTemplateExpression' ||
    template.tag.type !== 'Identifier' ||
    template.tag.name !== 'html'
  )
    return;

  return { template, name: row.name, field };
}

function matchRow(
  call: CallExpression,
  { template, name, field }: NonNullable<ReturnType<typeof rowRenderer>>,
): KeyedRow | undefined {
  const isKey = keyTest(name, field, true);
  const bindings: KeyedRow['bindings'] = [];
  let selected: string | undefined;
  let keyText: number[] | undefined;
  for (const [slot, expr] of template.quasi.expressions.entries()) {
    // An eager call, member getter or nested template can change selection
    // while the row is being constructed, before the list subscribes. Leave
    // the initial reads inside ordinary per-row effects in that case.
    if (expr.type !== 'ArrowFunctionExpression') {
      if (
        expr.type === 'Identifier' ||
        expr.type === 'Literal' ||
        expr.type === 'FunctionExpression'
      )
        continue;
      return;
    }
    if (expr.async || expr.params.length) continue;
    const body = result(expr);
    if (
      body?.type === 'CallExpression' &&
      !body.optional &&
      body.callee.type === 'Identifier' &&
      body.callee.name === 'String' &&
      body.arguments.length === 1 &&
      isKey(body.arguments[0])
    ) {
      (keyText ??= []).push(slot);
      continue;
    }
    const binding = choice(body, isKey);
    if (!binding) continue;
    if (selected && selected !== binding.selected) return;
    selected = binding.selected;
    bindings.push({ slot, active: binding.active, inactive: binding.inactive });
  }
  if (!selected) return;
  const keyRead = name + '()' + (field ? '.' + field : '');
  return { call, template, keyRead, keyText, selected, bindings };
}

function matchList(call: CallExpression): KeyedList | undefined {
  const [tag, , options] = call.arguments;
  if (
    call.arguments.length !== 3 ||
    tag.type !== 'Literal' ||
    typeof tag.value !== 'string' ||
    !/^[a-z][a-z0-9]*$/i.test(tag.value) ||
    tag.value.toLowerCase() === 'template' ||
    options.type !== 'ObjectExpression'
  )
    return;
  const props = new Map<string, Expression>();
  for (const prop of options.properties) {
    if (prop.type !== 'Property' || prop.computed || prop.kind !== 'init' || prop.method) return;
    const name =
      prop.key.type === 'Identifier'
        ? prop.key.name
        : prop.key.type === 'Literal'
          ? prop.key.value
          : undefined;
    if (
      typeof name !== 'string' ||
      !['key', 'class', 'text', 'style', 'events'].includes(name) ||
      props.has(name)
    )
      return;
    props.set(name, prop.value);
  }
  const row = callback(props.get('class'), 2);
  const field = keyField(props.get('key'));
  if (!row || field === undefined) return;
  const binding = choice(row.expr, keyTest(row.name, field, false));
  if (!binding || typeof binding.active !== 'string' || typeof binding.inactive !== 'string')
    return;
  const { selected, selectedRead, active, inactive } = binding;
  return { call, getter: row.getter, selected, selectedRead, active, inactive };
}

interface Scope {
  type: string;
  start: number;
  end: number;
}
interface Binding {
  scope: Scope;
  state?: CallExpression;
}

export interface WindowHost {
  tag: string;
  height?: number;
}

// Resolve after traversal so even a later declaration shadows a candidate.
// The template compiler separately verifies ownership of each candidate slot.
export function keyedSelections(
  program: Program,
  keyedSelection = true,
  windowHosts?: ReadonlyMap<number, WindowHost>,
) {
  const rows = new Map<number, KeyedRow>();
  const lists: KeyedList[] = [];
  const windows = new Map<number, WindowHost & { callee: Expression }>();
  const plans = { rows, lists, windows };
  const imports = importsOf(program);
  const helpers = new Set(imports.values());
  const canMatchRows = (helpers.has('each') || helpers.has('virtualEach')) && helpers.has('html');
  const select = keyedSelection && helpers.has('state');
  if (
    !(select && (canMatchRows || helpers.has('list'))) &&
    !(windowHosts?.size && canMatchRows && helpers.has('each'))
  )
    return plans;

  const scopes: Scope[] = [program];
  const enter = (scope: Scope) => scopes.push(scope);
  const leave = () => scopes.pop();
  const names = new Map<string, Binding[]>();
  function bind(p: ParamPattern | null, scope = scopes[scopes.length - 1], state?: CallExpression) {
    if (!p) return;
    switch (p.type) {
      case 'Identifier': {
        const bindings = names.get(p.name) ?? [];
        bindings.push({ scope, state });
        names.set(p.name, bindings);
        break;
      }
      case 'ArrayPattern':
        for (const el of p.elements) bind(el, scope);
        break;
      case 'ObjectPattern':
        for (const prop of p.properties)
          bind(prop.type === 'RestElement' ? prop.argument : prop.value, scope);
        break;
      case 'AssignmentPattern':
        bind(p.left, scope);
        break;
      case 'RestElement':
        bind(p.argument, scope);
        break;
      case 'TSParameterProperty':
        bind(p.parameter, scope);
        break;
    }
  }
  function params(fn: Fn | ArrowFunctionExpression) {
    if (fn.type !== 'ArrowFunctionExpression')
      bind(fn.id, fn.type === 'FunctionExpression' ? fn : undefined);
    for (const param of fn.params) bind(param, fn);
  }

  const candidates: CallExpression[] = [];
  let importedString = false;
  let unsupported = false;
  new Visitor({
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
    FunctionExpression: params,
    ArrowFunctionExpression: params,
    TSDeclareFunction(node) {
      bind(node.id);
    },
    ClassDeclaration(node) {
      bind(node.id);
    },
    ClassExpression(node) {
      bind(node.id, node);
    },
    CatchClause(node) {
      bind(node.param, node);
    },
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
      const scope = scopes[scopes.length - 1];
      // A preceding switch case may never execute. Only accept declarations
      // belonging directly to the program or an enclosing block.
      const direct = scope.type === 'Program' || scope.type === 'BlockStatement';
      for (const { id, init } of node.declarations) {
        const state =
          direct &&
          id.type === 'Identifier' &&
          node.kind === 'const' &&
          init?.type === 'CallExpression' &&
          !init.optional &&
          init.callee.type === 'Identifier' &&
          imports.get(init.callee.name) === 'state'
            ? init
            : undefined;
        // Reject var collisions conservatively, including hoists from nested blocks.
        bind(id, node.kind === 'var' ? program : undefined, state);
      }
    },
    CallExpression(call) {
      if (call.callee.type !== 'Identifier' || call.optional) return;
      const helper = imports.get(call.callee.name);
      if (
        (select && helper === 'list') ||
        (canMatchRows && (helper === 'each' || helper === 'virtualEach'))
      )
        candidates.push(call);
    },
  }).visit(program);

  if (unsupported) return plans;
  function visible(name: string, at: number) {
    return names.get(name)?.filter(({ scope }) => scope.start <= at && at < scope.end) ?? [];
  }
  function fromState(selected: string, at: number, call: CallExpression) {
    const bindings = visible(selected, at);
    const state = bindings.length === 1 && bindings[0].state;
    return (
      state &&
      state.end <= call.start &&
      state.callee.type === 'Identifier' &&
      !visible(state.callee.name, state.start).length
    );
  }
  for (const call of candidates) {
    if (
      call.callee.type !== 'Identifier' ||
      visible(call.callee.name, call.start).length ||
      call.arguments.some((arg) => arg.type === 'SpreadElement')
    )
      continue;
    if (imports.get(call.callee.name) === 'list') {
      const list = matchList(call);
      if (list && fromState(list.selected, list.selectedRead.start, call)) lists.push(list);
      continue;
    }
    const renderer = rowRenderer(call);
    if (!renderer || visible('html', renderer.template.start).length) continue;
    const host = windowHosts?.get(call.start);
    if (host && call.arguments.length === 3 && imports.get(call.callee.name) === 'each') {
      windows.set(renderer.template.start, { callee: call.callee, ...host });
    }
    if (!select) continue;
    const row = matchRow(call, renderer);
    if (!row) continue;
    const expressions = row.template.quasi.expressions;
    if (!row.bindings.every(({ slot }) => fromState(row.selected, expressions[slot].start, call)))
      continue;
    if (
      row.keyText &&
      (importedString ||
        row.keyText.some((slot) => visible('String', expressions[slot].start).length))
    )
      delete row.keyText;
    rows.set(row.template.start, row);
  }
  return plans;
}
