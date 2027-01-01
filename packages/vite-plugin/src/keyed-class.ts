import type {
  Argument,
  ArrowFunctionExpression,
  CallExpression,
  Expression,
  TaggedTemplateExpression,
} from 'oxc-parser';
import type { ModuleBindings } from './module-bindings.ts';
import { stableWindowRows } from './incremental-filter.ts';
import type { ElementNode } from '@purityjs/compiler';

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

function unwrap(expr: Expression | null) {
  while (
    expr?.type === 'TSAsExpression' ||
    expr?.type === 'TSSatisfiesExpression' ||
    expr?.type === 'TSTypeAssertion'
  )
    expr = expr.expression;
  return expr;
}

// Only a direct return. Moving the selection out of a row must not skip setup.
function result({ body }: ArrowFunctionExpression) {
  if (body.type !== 'BlockStatement') return unwrap(body);
  const [stmt] = body.body;
  return body.body.length === 1 && stmt.type === 'ReturnStatement' ? unwrap(stmt.argument) : null;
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

function comparison(test: Expression | null, isKey: ReturnType<typeof keyTest>) {
  if (test?.type !== 'BinaryExpression' || (test.operator !== '===' && test.operator !== '!=='))
    return;
  const selectedRead = isKey(test.right) ? test.left : isKey(test.left) ? test.right : undefined;
  if (selectedRead?.type !== 'CallExpression') return;
  const selected = read(selectedRead);
  if (selected) return { selected, selectedRead, equal: test.operator === '===' };
}

function choice(
  body: Expression | null,
  match: (test: Expression) => ReturnType<typeof comparison>,
) {
  if (body?.type !== 'ConditionalExpression') return;
  const { test, consequent, alternate } = body;
  const predicate = match(test);
  if (!predicate) return;
  const { selected, selectedRead, equal } = predicate;
  const yes = literal(consequent),
    no = literal(alternate);
  if (yes === undefined || no === undefined || yes === no) return;
  return equal
    ? { selected, selectedRead, active: yes, inactive: no }
    : { selected, selectedRead, active: no, inactive: yes };
}

function rowRenderer(call: CallExpression, bindings: ModuleBindings) {
  if (call.arguments.length < 2 || call.arguments.length > 3) return;
  const row = callback(call.arguments[1], 3);
  const field = keyField(call.arguments[2]);
  if (!row || field === undefined) return;
  const { name } = row;
  const isKey = keyTest(name, field, true);
  let template = row.expr;
  let local: { name: string; test: NonNullable<ReturnType<typeof comparison>> } | undefined;
  const { body } = row.getter;
  // Creating a closure does not read the row or run setup. Keep its declaration
  // and calls in place, including any unrelated reactive uses in the template.
  if (!template && body.type === 'BlockStatement' && body.body.length === 2) {
    const [decl, ret] = body.body;
    if (
      decl.type !== 'VariableDeclaration' ||
      decl.kind !== 'const' ||
      decl.declarations.length !== 1 ||
      ret.type !== 'ReturnStatement'
    )
      return;
    const [{ id, init }] = decl.declarations;
    if (
      id.type !== 'Identifier' ||
      init?.type !== 'ArrowFunctionExpression' ||
      init.async ||
      init.params.length
    )
      return;
    const test = comparison(result(init), isKey);
    if (!test || !bindings.fromState(test.selected, test.selectedRead.start, call)) return;
    local = { name: id.name, test };
    template = unwrap(ret.argument);
  }
  if (
    template?.type !== 'TaggedTemplateExpression' ||
    template.tag.type !== 'Identifier' ||
    template.tag.name !== 'html'
  )
    return;

  // A shared predicate may take the whole row or its exact key. Resolve its
  // state in the definition scope as well as at the generated list callback.
  function match(test: Expression) {
    if (test.type !== 'CallExpression') return comparison(test, isKey);
    if (local && read(test) === local.name) return local.test;
    if (test.optional || test.callee.type !== 'Identifier' || test.arguments.length !== 1) return;
    const [arg] = test.arguments;
    const projection = isKey(arg)
      ? ''
      : arg.type !== 'SpreadElement' && read(arg) === name
        ? field
        : undefined;
    if (projection === undefined) return;
    const init = bindings.initializer(test.callee.name, test.start);
    if (!init || init.end > call.start) return;
    const helper = callback(init, 1);
    if (!helper) return;
    const found = comparison(helper.expr, keyTest(helper.name, projection, false));
    if (found && bindings.fromState(found.selected, found.selectedRead.start, call)) return found;
  }
  return { template, name, field, match, isKey, render: row.getter };
}

function matchRow(
  call: CallExpression,
  { template, name, field, match, isKey }: NonNullable<ReturnType<typeof rowRenderer>>,
): KeyedRow | undefined {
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
    const binding = choice(body, match);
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
  const binding = choice(row.expr, (test) => comparison(test, keyTest(row.name, field, false)));
  if (!binding || typeof binding.active !== 'string' || typeof binding.inactive !== 'string')
    return;
  const { selected, selectedRead, active, inactive } = binding;
  return { call, getter: row.getter, selected, selectedRead, active, inactive };
}

export interface WindowHost {
  tag: string;
  height?: number;
  // Rows before overscan, a root length property or a compiled viewport calculation.
  visible?: number | string | { expression: string };
  infer?: (row: ElementNode) => Pick<WindowHost, 'height' | 'visible'> | undefined;
  stable?: boolean;
  /** Direct record, with position, or a display-only row without an owner. */
  direct?: 1 | 2 | 3;
}

export function keyedSelections(
  bindings: ModuleBindings | undefined,
  windowHosts?: ReadonlyMap<number, WindowHost>,
) {
  const rows = new Map<number, KeyedRow>();
  const lists: KeyedList[] = [];
  const windows = new Map<
    number,
    WindowHost & {
      callee: Expression;
      render: ArrowFunctionExpression;
      fields?: ReturnType<typeof stableWindowRows>;
    }
  >();
  const plans = { rows, lists, windows };
  if (!bindings) return plans;
  const { imports, shadowed, fromState, importedString, candidates, select } = bindings;
  for (const call of candidates) {
    if (
      call.callee.type !== 'Identifier' ||
      shadowed(call.callee.name, call.start) ||
      call.arguments.some((arg) => arg.type === 'SpreadElement')
    )
      continue;
    if (imports.get(call.callee.name) === 'list') {
      const list = matchList(call);
      if (list && fromState(list.selected, list.selectedRead.start, call)) lists.push(list);
      continue;
    }
    const renderer = rowRenderer(call, bindings);
    if (!renderer || shadowed('html', renderer.template.start)) continue;
    const host = windowHosts?.get(call.start);
    if (host && call.arguments.length === 3 && imports.get(call.callee.name) === 'each') {
      const fields = host.infer && stableWindowRows(call, renderer.field, bindings);
      windows.set(renderer.template.start, {
        callee: call.callee,
        render: renderer.render,
        ...host,
        fields,
        infer: fields && host.infer,
      });
    }
    if (!select) continue;
    const row = matchRow(call, renderer);
    if (!row) continue;
    const expressions = row.template.quasi.expressions;
    if (!row.bindings.every(({ slot }) => fromState(row.selected, expressions[slot].start, call)))
      continue;
    if (
      row.keyText &&
      (importedString || row.keyText.some((slot) => shadowed('String', expressions[slot].start)))
    )
      delete row.keyText;
    rows.set(row.template.start, row);
  }
  return plans;
}
