import type { Argument, ArrowFunctionExpression, CallExpression, Expression } from 'oxc-parser';
import { equalityHelper } from './equality-filter.ts';
import type { ModuleBindings } from './module-bindings.ts';
import type { Edit } from './text-edits.ts';
import { type FrozenFields, primitiveResult } from './static-bindings.ts';

function member(expr: Argument, name: string) {
  if (
    expr.type === 'MemberExpression' &&
    !expr.computed &&
    !expr.optional &&
    expr.property.type === 'Identifier' &&
    expr.property.name === name
  )
    return expr.object;
}

function builtin(expr: Argument, owner: string, method: string, n: number, env: ModuleBindings) {
  if (expr.type !== 'CallExpression' || expr.optional || expr.arguments.length !== n) return;
  const target = member(expr.callee, method);
  if (target?.type === 'Identifier' && target.name === owner && !env.shadowed(owner, expr.start))
    return expr.arguments;
}

function frozenValue(expr: Expression, env: ModuleBindings) {
  const arg = builtin(expr, 'Object', 'freeze', 1, env)?.[0];
  if (arg && arg.type !== 'SpreadElement') return arg;
}

// Only a direct return after const declarations. Earlier returns, destructured
// parameters and arbitrary calls inside the predicate stay on the native path.
function returned(fn: ArrowFunctionExpression, locals?: Set<string>) {
  if (fn.async) return;
  if (fn.body.type !== 'BlockStatement') return fn.body;
  const block = fn.body.body;
  for (const stmt of block.slice(0, -1)) {
    if (stmt.type !== 'VariableDeclaration' || stmt.kind !== 'const') return;
    for (const { id, init } of stmt.declarations) {
      if (id.type !== 'Identifier' || !init) return;
      locals?.add(id.name);
    }
  }
  const last = block.at(-1);
  if (last?.type === 'ReturnStatement') return last.argument;
}

// Only infer strings from expressions whose result is known independently
// of the input. An arbitrary receiver may implement its own toLowerCase().
function stringValue(expr: Expression, depth = 0): boolean {
  if (expr.type === 'TemplateLiteral') return true;
  if (expr.type === 'Literal') return typeof expr.value === 'string';
  if (expr.type !== 'CallExpression' || expr.optional || expr.arguments.length || depth >= 8)
    return false;
  const receiver = member(expr.callee, 'toLowerCase') ?? member(expr.callee, 'trim');
  return !!receiver && receiver.type !== 'Super' && stringValue(receiver, depth + 1);
}

type Projection = { field: string } | 'count' | undefined;

// Only a literal array-like with no iterator, getters or supplied elements
// has a known size and the mapper arguments (undefined, index). Do not
// speculate on .length or replace iteration of application-owned objects.
function generation(array: Argument, input: Argument, map: ArrowFunctionExpression | undefined) {
  if (!map || array.type !== 'CallExpression' || input.type !== 'ObjectExpression') return;
  const [length] = input.properties;
  if (
    input.properties.length !== 1 ||
    length.type !== 'Property' ||
    length.computed ||
    length.kind !== 'init' ||
    length.key.type !== 'Identifier' ||
    length.key.name !== 'length' ||
    length.value.type !== 'Literal'
  )
    return;
  const size = length.value.value;
  if (typeof size !== 'number') return;
  return { array, size, map, bounded: Number.isInteger(size) && size >= 4096 && size <= 32768 };
}

// Array.from passes the position as its second argument. Only trust that
// argument before any mapper code can reassign it, or after an immediate
// const capture. Restrict offsets to exact integers over every array index.
function positionKey(map: ArrowFunctionExpression, value: Expression) {
  const [item, index] = map.params;
  if (map.params.length !== 2 || item.type !== 'Identifier' || index.type !== 'Identifier') return;
  if (map.body.type === 'BlockStatement') {
    const first = map.body.body[0];
    if (first?.type !== 'VariableDeclaration' || first.kind !== 'const') return;
    const { id, init } = first.declarations[0];
    if (!init || id.type !== 'Identifier' || value.type !== 'Identifier' || value.name !== id.name)
      return;
    value = init;
  }
  // A single interpolation preserves an integer's decimal representation.
  // Emit only the UTF-16 offsets. Comparing the original field rejects
  // lookalikes, including alternate numeric spellings and wrong affixes.
  let digits: string | undefined;
  if (value.type === 'TemplateLiteral' && value.expressions.length === 1) {
    const [prefix, suffix] = value.quasis;
    const start = prefix.value.cooked?.length;
    const end = suffix.value.cooked?.length;
    const expr = value.expressions[0];
    if (start === undefined || end === undefined) return;
    digits = start || end ? `+q.slice(${start}${end ? ',-' + end : ''})` : '+q';
    value = expr;
  }
  const position = (x: Expression) => x.type === 'Identifier' && x.name === index.name;
  if (position(value)) return { index: digits ?? 'q', string: !!digits };
  if (value.type !== 'BinaryExpression' || (value.operator !== '+' && value.operator !== '-'))
    return;
  const left = position(value.left);
  if (!left && !position(value.right)) return;
  const offset = left ? value.right : value.left;
  if (
    offset.type !== 'Literal' ||
    typeof offset.value !== 'number' ||
    !Number.isSafeInteger(offset.value) ||
    offset.value > Number.MAX_SAFE_INTEGER - 0xffffffff
  )
    return;
  const key = digits ?? 'q';
  const at =
    value.operator === '+'
      ? `${key}-${offset.value}`
      : left
        ? `${key}+${offset.value}`
        : `${offset.value}-${key}`;
  return { index: at, string: !!digits };
}

function recordFields(value: Extract<Expression, { type: 'ObjectExpression' }>) {
  const fields = new Map<string, Expression>();
  for (const prop of value.properties) {
    if (
      prop.type !== 'Property' ||
      prop.kind !== 'init' ||
      prop.method ||
      prop.computed ||
      prop.key.type !== 'Identifier' ||
      prop.key.name === '__proto__'
    )
      return;
    fields.set(prop.key.name, prop.value);
  }
  return fields;
}

// Array.from creates a fresh dense array. Without a freeze, require that
// the only read is this filter. Fresh record literals can also skip freezing
// when callers only see a count or one of their own fields.
function snapshot(init: Expression, name: string, projection: Projection, env: ModuleBindings) {
  const frozen = frozenValue(init, env);
  const privateRows = env.privateArray(name);
  if (!frozen && !privateRows) return;
  const array = frozen ?? init;
  const args = builtin(array, 'Array', 'from', 2, env) ?? builtin(array, 'Array', 'from', 1, env);
  if (!args || args[0].type === 'SpreadElement') return;
  const map = args[1];
  if (map && map.type !== 'ArrowFunctionExpression') return;
  const build = generation(array, args[0], map);
  const row = map && returned(map);
  const record = row && builtin(row, 'Object', 'freeze', 1, env)?.[0];
  // A bare element is checked for primitive string type before caching.
  if (!record && row?.type !== 'ObjectExpression')
    return !projection || projection === 'count'
      ? { strings: !!row && stringValue(row), build }
      : undefined;
  const value = record ?? (privateRows && projection ? row : undefined);
  if (value?.type !== 'ObjectExpression') return;
  const fields = recordFields(value);
  if (!fields) return;
  if (projection && projection !== 'count' && !fields.has(projection.field)) return;
  const first = value.properties[0];
  const position =
    env.adaptive &&
    map &&
    fields.size === value.properties.length &&
    first?.type === 'Property' &&
    first.key.type === 'Identifier'
      ? { field: first.key.name, offset: positionKey(map, first.value) }
      : undefined;
  return { fields, build, position };
}

// A frozen filter is a dense subset with the same keys. Require both
// branches to originate from one frozen snapshot, even if the compute
// result escapes to arbitrary consumers.
function windowSource(init: Expression, env: ModuleBindings) {
  if (init.type !== 'CallExpression' || init.optional || init.arguments.length !== 1) return;
  if (init.callee.type !== 'Identifier') return frozenValue(init, env);
  if (env.imports.get(init.callee.name) !== 'compute' || env.shadowed(init.callee.name, init.start))
    return;
  const [getter] = init.arguments;
  if (getter.type !== 'ArrowFunctionExpression' || getter.params.length) return;
  const result = returned(getter);
  if (!result) return;
  const conditional = result.type === 'ConditionalExpression' ? result : undefined;
  const filtered = frozenValue(conditional?.consequent ?? result, env);
  if (filtered?.type !== 'CallExpression' || filtered.optional || filtered.arguments.length !== 1)
    return;
  const [test] = filtered.arguments;
  if (test.type !== 'ArrowFunctionExpression' || test.async) return;
  const source = member(filtered.callee, 'filter');
  if (source?.type !== 'Identifier') return;
  if (
    conditional &&
    (conditional.alternate.type !== 'Identifier' || conditional.alternate.name !== source.name)
  )
    return;
  const rows = env.initializer(source.name, filtered.start);
  if (rows && rows.end <= init.start) return frozenValue(rows, env);
}

// A fresh object per index proves identity uniqueness even when its
// contents change. A field key also needs an immutable, injective value
// established before any mapper code can write the index.
export function stableWindowRows(
  call: CallExpression,
  field: string,
  env: ModuleBindings,
): FrozenFields | undefined {
  const [rows] = call.arguments;
  if (!env.standardCollections || rows?.type !== 'Identifier') return;
  const init = env.initializer(rows.name, call.start);
  const array = init && windowSource(init, env);
  const args = array && builtin(array, 'Array', 'from', 2, env);
  if (!args || args[1].type !== 'ArrowFunctionExpression') return;
  const map = args[1];
  const build = generation(array, args[0], map);
  if (
    !build ||
    !Number.isInteger(build.size) ||
    build.size < 1 ||
    build.size > 0xffffffff ||
    map.params.some((param) => param.type !== 'Identifier')
  )
    return;
  const row = returned(map);
  if (!row) return;
  const frozen = frozenValue(row, env);
  const value = frozen ?? row;
  if (value.type !== 'ObjectExpression') return;
  const fields = recordFields(value);
  if (!fields || fields.size !== value.properties.length) return;
  const first = fields.keys().next().value;
  const position = frozen && first && positionKey(map, fields.get(first)!);
  if (field && (first !== field || !position)) return;

  // Key stability alone says nothing about a read of another property.
  // Only classify stored values here. A primitive-producing expression
  // in the renderer itself could still subscribe to arbitrary signals.
  const values: FrozenFields = new Map();
  if (frozen) {
    for (const [name, expr] of fields) {
      if (
        (name === first && position) ||
        expr.type === 'TemplateLiteral' ||
        (expr.type === 'Literal' &&
          (typeof expr.value === 'string' || typeof expr.value === 'number'))
      ) {
        values.set(name, 'display');
      } else if (primitiveResult(expr)) values.set(name, 'primitive');
    }
  }
  return values;
}

function fieldOf(expr: Argument, row: string) {
  if (
    expr.type === 'MemberExpression' &&
    !expr.computed &&
    !expr.optional &&
    expr.object.type === 'Identifier' &&
    expr.object.name === row &&
    expr.property.type === 'Identifier'
  )
    return expr.property.name;
}

function selectFilter(
  output: Expression,
): { filter: CallExpression; projection?: Projection } | undefined {
  const count = member(output, 'length');
  if (count?.type === 'CallExpression') return { filter: count, projection: 'count' };
  if (output.type !== 'CallExpression' || output.optional) return;
  const filter = member(output.callee, 'map');
  if (!filter) return { filter: output };
  const [pick] = output.arguments;
  if (
    filter.type !== 'CallExpression' ||
    output.arguments.length !== 1 ||
    pick.type !== 'ArrowFunctionExpression' ||
    pick.async ||
    pick.params.length !== 1 ||
    pick.params[0].type !== 'Identifier' ||
    pick.body.type === 'BlockStatement'
  )
    return;
  const field = fieldOf(pick.body, pick.params[0].name);
  if (field) return { filter, projection: { field } };
}

function plan(call: CallExpression, env: ModuleBindings) {
  const [fn] = call.arguments;
  if (
    call.callee.type !== 'Identifier' ||
    env.shadowed(call.callee.name, call.start) ||
    call.arguments.length !== 1 ||
    fn.type !== 'ArrowFunctionExpression' ||
    fn.params.length
  )
    return;
  const locals = new Set<string>();
  const result = returned(fn, locals);
  const branch = result?.type === 'ConditionalExpression' ? result.consequent : result;
  const output = branch && env.standardCollections ? (frozenValue(branch, env) ?? branch) : branch;
  const selected = output && selectFilter(output);
  if (!output || !selected) return;
  const { filter, projection } = selected;
  if (filter.optional || filter.arguments.length !== 1) return;
  const source = member(filter.callee, 'filter');
  if (source?.type !== 'Identifier') return;
  const init = env.initializer(source.name, filter.start);
  if (!init || init.end > call.start) return;
  const info = snapshot(init, source.name, projection, env);
  const [test] = filter.arguments;
  if (
    !info ||
    test.type !== 'ArrowFunctionExpression' ||
    test.async ||
    test.params.length !== 1 ||
    test.params[0].type !== 'Identifier' ||
    test.body.type === 'BlockStatement'
  )
    return;
  const row = test.params[0].name;
  const { fields } = info;
  locals.delete(row);
  let query = '""',
    tier = 'void 0',
    guard = 'null',
    category = 'null';
  let readText: string | undefined;
  let textPath: string | undefined;
  let categoryPath: string | undefined;
  let requiredKey: string | undefined;
  let offset: ReturnType<typeof positionKey>;
  const both =
    test.body.type === 'LogicalExpression' && test.body.operator === '&&' ? test.body : undefined;
  const text = both?.right ?? test.body;
  if (text.type === 'CallExpression') {
    const target = member(text.callee, 'includes');
    const direct = target?.type === 'Identifier' && target.name === row;
    const field = target && fieldOf(target, row);
    const value = field && fields?.get(field);
    const [arg] = text.arguments;
    if (
      text.optional ||
      (direct ? !!fields : !value) ||
      text.arguments.length !== 1 ||
      arg.type !== 'Identifier' ||
      !locals.has(arg.name)
    )
      return;
    query = arg.name;
    textPath = direct ? '' : '.' + field;
    const access = 'r' + textPath;
    readText = 'r=>' + access;
    if (!(value ? stringValue(value) : info.strings)) guard = `r=>typeof ${access}==="string"`;
  } else if (both) return;
  if (both || text.type !== 'CallExpression') {
    const condition = both?.left ?? test.body;
    const optional =
      condition.type === 'LogicalExpression' && condition.operator === '||' ? condition : undefined;
    const eq = optional?.right ?? condition;
    if (
      eq.type !== 'BinaryExpression' ||
      eq.operator !== '===' ||
      eq.right.type !== 'Identifier' ||
      !locals.has(eq.right.name)
    )
      return;
    const field = fieldOf(eq.left, row);
    if (!field || !fields?.has(field)) return;
    categoryPath = '.' + field;
    category = 'r=>r' + categoryPath;
    tier = eq.right.name;
    if (optional) {
      const left = optional.left;
      if (
        left.type !== 'UnaryExpression' ||
        left.operator !== '!' ||
        left.argument.type !== 'Identifier' ||
        left.argument.name !== tier
      )
        return;
      tier += '||void 0';
    } else {
      requiredKey = tier;
      if (info.position?.field === field) offset = info.position.offset;
      tier += '??null';
    }
  }
  return {
    fn,
    filter,
    output,
    source,
    test,
    query,
    tier,
    guard,
    category,
    textPath,
    categoryPath,
    requiredKey,
    offset,
    projection,
    init,
    readText,
    onDemand: env.adaptive && !!readText && !requiredKey && (!info.build || info.build.bounded),
    build: info.build,
  };
}

type FilterPlan = NonNullable<ReturnType<typeof plan>>;

// Keep a single helper per module. Only embed properties and remove
// parameters when every caller proves the same shape. A mixed module
// keeps the general reader and predicate protocol.
function sharedSearch(plans: FilterPlan[]) {
  const { textPath, categoryPath, build } = plans[0];
  if (
    textPath === undefined ||
    !plans.every(
      (p) =>
        p.onDemand &&
        p.guard === 'null' &&
        p.textPath === textPath &&
        p.categoryPath === categoryPath,
    )
  )
    return;
  const size = build && plans.every((p) => p.build?.size === build.size) ? build.size : undefined;
  return { textPath, categoryPath, size };
}

// A longer substring can refine a previous match only if it contains the
// earlier query and the category stays equal or narrows. Keep private arrays
// so a consumer can modify filter results without changing future matches.
// Build up to eight groups when a category needs a full scan. The FIFO holds
// at most eight searches per compute. Neither cache runs during app setup.
export function refineFilters(
  env: ModuleBindings,
  code: string,
  prefix: string,
  edits: Edit[],
  hoists: string[],
) {
  const helper = prefix + '_refine__';
  const equal = prefix + '_equal__';
  const find = prefix + '_filter__';
  const collect = prefix + '_collect__';
  const bucket = prefix + '_bucket__';
  const indexes = new Map<Expression, { readText: string; name: string }>();
  const filters: (FilterPlan & { edit: Edit })[] = [];
  const read = (x: Expression) => code.slice(x.start, x.end);
  let equality = false,
    adaptive = false,
    checked = false,
    grouped = false,
    exposed = false;
  for (const call of env.computes) {
    const p = plan(call, env);
    if (!p || edits.some((e) => e.start < call.end && e.end > call.start)) continue;
    const { fn, filter, source, test, category } = p;
    if (env.adaptive && p.requiredKey && !p.readText) {
      // Both operands are proven identifiers. Emit their parsed names,
      // independent of source spelling, escapes or enclosing parentheses.
      if (p.offset) {
        const result =
          p.projection === 'count'
            ? '1 : 0'
            : `[rows[i]${p.projection ? '.' + p.projection.field : ''}] : []`;
        edits.push({
          start: p.output.start,
          end: p.output.end,
          out: `((rows,q)=>{const i=typeof q==="${p.offset.string ? 'string' : 'number'}"?${p.offset.index}:-1;return i>=0 && i<rows.length && i%1===0 && rows[i]${p.categoryPath}===q ? ${result}})(${source.name},${p.requiredKey})`,
        });
        continue;
      }
      if (!equality) hoists.push(equalityHelper(equal));
      equality = true;
      const before = code.slice(fn.start, filter.start);
      const after = code.slice(filter.end, fn.end);
      edits.push({
        start: fn.start,
        end: fn.end,
        out: `${equal}(${category},${find}=>${before}(${find}(${source.name},${p.requiredKey},${read(test)}))${after})`,
      });
      continue;
    }
    // Reserve this span before examining nested computations. Emission
    // waits until the shared helper's calling convention is known.
    const edit = { start: fn.start, end: fn.end, out: '' };
    edits.push(edit);
    filters.push({ ...p, edit });
  }
  if (!filters.length) return;
  const shared = env.adaptive ? sharedSearch(filters) : undefined;
  for (const p of filters) {
    const { fn, filter, source, test, query, tier, guard, category } = p;
    const before = code.slice(fn.start, filter.start);
    const after = code.slice(filter.end, fn.end);
    checked ||= guard !== 'null';
    grouped ||= category !== 'null';
    exposed ||= !p.projection;
    const { init, readText, build, onDemand } = p;
    let index = '';
    adaptive ||= onDemand;
    if (readText && guard === 'null' && build?.bounded && !onDemand) {
      const at = env.indexDeclaration(source.name, init);
      const existing = indexes.get(init);
      if (existing) {
        if (existing.readText === readText) index = existing.name;
      } else if (at !== undefined && !edits.some((e) => e.start < init.end && e.end > at)) {
        // Share one bounded index per snapshot, never attach it to public
        // records. Pass it at filter time to preserve lazy and guarded reads.
        index = prefix + '_bits_' + indexes.size;
        indexes.set(init, { readText, name: index });
        const { array, size, map } = build;
        edits.push(
          {
            start: at,
            end: at,
            out: `${index}={bits:new globalThis.Uint32Array(${Math.ceil(size / 32) * 37})},`,
          },
          {
            start: array.start,
            end: array.end,
            out: `${collect}(${size},${read(map)},${readText},${index})`,
          },
        );
      }
    }
    // The filter span can start at the '(' in return(rows).filter(...).
    p.edit.out = shared
      ? `${helper}(${find}=>${before}(${find}(${source.name},${query}${shared.categoryPath ? ',' + tier : ''}))${after})`
      : `${helper}(${guard},${category},${find}=>${before}(${find}(${read(source)},${query},${tier},${read(test)}${index ? ',' + index + '.bits' : ''}))${after}${onDemand ? ',' + readText : ''})`;
  }
  // Both modes use a word per bucket per block of 32 rows. Generation
  // keeps its dedicated lowercase and digit buckets. Adaptive layouts
  // share buckets, so all candidates must satisfy the original predicate.
  const fused = indexes.size > 0;
  const bitmap = fused || adaptive;
  const width = adaptive ? 'width' : '37';
  const write = `for(let j=0;j<t.length;j++)bits[offset+${bucket}(t.charCodeAt(j)${adaptive ? ',width' : ''})]|=1<<i;`;
  const choose = prefix + '_layout__';
  const signature = prefix + '_mask__';
  const size = shared?.size;
  const textOnly = shared && !grouped;
  const length = size ?? 'rows.length';
  const readText = (row: string) => (shared ? row + shared.textPath : `read(${row})`);
  const project = shared && !exposed;
  const textTest = `${readText('row')}.includes(q)`;
  const predicate =
    shared && grouped && !project
      ? `const test=tier ? row=>row${shared.categoryPath}===tier && ${textTest} : row=>${textTest};`
      : '';
  const matchesTier =
    project && grouped ? `(tier===void 0 || row${shared.categoryPath}===tier) && ` : '';
  const test = textOnly || project ? matchesTier + textTest : 'test(row)';
  const nativeTest = textOnly || project ? 'row=>' + test : 'test';
  if (adaptive)
    hoists.push(layoutHelper(bucket, choose, signature, shared?.textPath, textOnly ? 2 : 3));
  if (fused)
    hoists.push(`function ${bucket}(c){
    return c>=97 && c<=122 ? c-97 : c>=48 && c<=57 ? c-22 : 36;
  }`);
  if (fused)
    hoists.push(`function ${collect}(n,map,text,index){
    const rows=new globalThis.Array(n);
    for(let i=0;i<n;i++){
      const row=rows[i]=map(void 0,i),bits=index.bits;
      if(bits){
        const t=text(row),offset=(i>>>5)*37;
        if(t.length>128)index.bits=null;
        else ${write}
      }
    }
    return rows;
  }`);
  // No consumer can mutate an intermediate array used only for a count or
  // field projection. A module with any exposed result needs private copies.
  const copy = exposed ? '.slice()' : '';
  // An unrestricted first search already visits every row. Check each
  // receiver there and finish the pass without caching if any is custom.
  // Grouping can skip rows, so validate before that shortcut as usual.
  const inlineCheck = adaptive && checked;
  const validate = checked
    ? `if(check!==null${inlineCheck ? ' && (!check || tier!==void 0)' : ''}){
        check=check && rows.every(check) ? null : false;
        if(check===false)return rows.filter(test);
      }`
    : '';
  // Delay grouping until a category needs a full scan. A text search may
  // already have supplied a smaller set for a combined filter.
  const group = grouped
    ? `if(tier!==void 0){
        if(groups===void 0 && base===rows${bitmap ? ' && !indexed' : ''}){
          let size=0;
          groups={__proto__:null};
          for(let i=0;i<rows.length;i++){
            const row=rows[i],k=${shared ? 'row' + shared.categoryPath : 'key(row)'};
            if(typeof k!=="string"){groups=null;break}
            const bucket=groups[k];
            if(bucket)bucket.push(row);
            else if(++size>8){groups=null;break}
            else groups[k]=[row];
          }
        }
        if(groups){
          const bucket=groups[tier]||[];
          if(!q)return bucket${copy};
          if(bucket.length<base.length)base=bucket;
        }
      }`
    : '';
  // Count selective, independent searches in the existing result window.
  // A broad result can alias rows, so base identity alone cannot distinguish
  // typing or deleting characters from an independent lookup.
  const bounds = size ? '' : 'rows.length>=4096 && rows.length<=32768 && ';
  const demand = adaptive
    ? `let heat=0,start=0;
      let full=${shared ? '' : 'read && '}${bounds}${textOnly ? '' : 'tier===void 0 && '}q.length>=3;`
    : '';
  const history = adaptive
    ? `if(hot)heat++;
        if(q.includes(text)){
          if(text)full=false;
          if(items.length<base.length)base=items;
        }else if(full && text.includes(q))full=false;`
    : 'if(items.length<base.length && q.includes(text))base=items;';
  // Visit rows in order: indexed prefix, at most 16 new blocks, then the
  // untouched suffix. undefined bits can promote, null permanently retires
  // this computation. A long string stays in the ordinary suffix.
  const grow = adaptive
    ? `if(full && heat>=3 && bits!==null && covered<${length}){
        if(!bits){
          width=${choose}(rows,${shared ? '' : 'read,'}recent,q);
          bits=width ? new globalThis.Uint32Array(${size ? Math.ceil(size / 32) : '((rows.length+31)>>>5)'}*width) : null;
        }
        const end=globalThis.Math.min(covered+512,${length});
        let i=start;
        for(;bits && i<end;i++){
          const row=rows[i],t=${readText('row')},offset=(i>>>5)*width;
          if(t.length>128){bits=null;break}
          ${write}
          if(${shared ? 't.includes(q)' : 'test(row)'})out.push(row);
        }
        start=covered=i;
      }`
    : '';
  const feedback = adaptive
    ? `start=covered;
        if(full){
          poor=candidates*4>=covered*3 ? poor+1 : 0;
          if(poor>=3)bits=null;
        }`
    : '';
  // The adaptive layouts fit a query's distinct buckets in one word. Hash
  // once per query, then intersect those buckets in each block. Only the
  // generation-time layout can prove a single-character hit directly.
  const queryMask = adaptive
    ? `const sig=${signature}(q,6,width);let candidates=0;`
    : `const a=${bucket}(q.charCodeAt(0)),exact=q.length===1 && a<36 && tier===void 0;`;
  const intersect = adaptive
    ? `let mask=-1;
          for(let x=sig;mask && x;x&=x-1)mask &= bits[o+31-globalThis.Math.clz32(x&-x)];`
    : `let mask=bits[o+a];
          for(let j=1;mask && j<q.length && j<6;j++)mask &= bits[o+${bucket}(q.charCodeAt(j))];`;
  const scan = bitmap
    ? `if(indexed && base===rows){
        ${queryMask}
        for(let i=0,o=0;i<${adaptive ? 'covered' : 'rows.length'};i+=32,o+=${width}){
          ${intersect}
          for(;mask;mask&=mask-1){
            ${adaptive ? 'candidates++;' : ''}
            const row=rows[i+31-globalThis.Math.clz32(mask&-mask)];
            if(${fused ? 'exact || ' : ''}${test})out.push(row);
          }
        }
        ${feedback}
      }${adaptive ? grow : 'else '}`
    : '';
  const args = shared ? 'make' : 'check,key,make' + (adaptive ? ',read' : '');
  const params = shared ? (grouped ? ',tier' : '') : ',tier,test' + (fused ? ',bits' : '');
  const groupSlot = textOnly ? '' : ',group';
  const tierSlot = textOnly ? '' : ',tier';
  // For counts and field projections the rows stay private. Reuse the
  // base while it matches, materializing a subset only at the first miss.
  // An indexed prefix needs its own output because it can skip rows.
  const initResult = project
    ? `let out;
      if(!indexed && !(full && heat>=3)${grouped ? ' && !tier' : ''}){
        while(start<base.length && base[start]${shared.textPath}.includes(q))start++;
        out=start===base.length ? base : base.slice(0,start++);
      }else out=[];`
    : 'const out=[];';
  hoists.push(`function ${helper}(${args}){
    const recent=[];
    ${grouped ? 'let groups;' : ''}
    ${adaptive ? 'let bits,width,covered=0,poor=0;' : ''}
    return make((rows,q${params})=>{
      ${predicate}
      if(${size ? '' : 'rows.length<64 || '}typeof q!=="string" || q.length>256 ${grouped ? '|| (tier!==void 0 && typeof tier!=="string")' : ''})
        return rows.filter(${nativeTest});
      ${project ? `if(!q${grouped ? ' && !tier' : ''})return rows;` : ''}
      ${validate}
      let base=rows;
      ${demand}
      for(const [text${groupSlot},items${adaptive ? ',hot' : ''}] of recent){
        ${grouped ? 'if(group!==void 0 && tier!==group)continue;' : ''}
        if(q===text${grouped ? ' && tier===group' : ''})return items${copy};
        ${history}
      }
      ${adaptive ? 'full=full && base===rows;' : ''}
      ${bitmap ? 'const indexed=bits && q;' : ''}
      ${group}
      ${initResult}
      ${scan}for(let i=${adaptive ? 'start' : '0'};i<base.length;i++){
        const row=base[i];
        ${inlineCheck ? 'if(check && !check(row))check=false;' : ''}
        if(${test})out.push(row);
      }
      ${inlineCheck ? 'if(check===false)return out; check=null;' : ''}
      if(recent.length===8)recent.shift();
      recent.push([q${tierSlot},out.length===base.length?base:out${copy}${adaptive ? `,full && out.length*8<=${length}` : ''}]);
      return out;
    })
  }`);
}

// Estimate collisions on 16 spread-out rows and the same selective
// searches that justified promotion. One extra candidate must save at
// least eight words per block. Samples choose the layout, never matches.
function layoutHelper(
  bucket: string,
  choose: string,
  signature: string,
  path: string | undefined,
  hot: number,
) {
  const sample = 'rows[i*rows.length>>>4]';
  return `function ${bucket}(c,w){
    return w===32 ? (c^(c>>>5))&31 : c>=48 && c<=57 ? c-48 : w===11 ? 10 : 10+c%17;
  }
  function ${signature}(s,n,w){
    let m=0;
    for(let j=0;j<s.length && j<n;j++)m|=1<<${bucket}(s.charCodeAt(j),w);
    return m;
  }
  function ${choose}(rows,${path === undefined ? 'read,' : ''}recent,q){
    const queries=[];
    let best=0,score=1/0;
    for(const w of [11,27,32]){
      queries[0]=${signature}(q,6,w);
      let count=1;
      for(const e of recent){
        if(e[${hot}])queries[count++]=${signature}(e[0],6,w);
      }
      let hits=0;
      for(let i=0;i<16;i++){
        const t=${path === undefined ? `read(${sample})` : sample + path};
        if(t.length>128)return 0;
        const m=${signature}(t,128,w);
        for(let j=0;j<count;j++){
          const x=queries[j];
          if((m&x)===x)hits++;
        }
      }
      if(hits<12*count && hits*8+w<score){
        score=hits*8+w;
        best=w;
      }
      if(!hits)break;
    }
    return best;
  }`;
}
