import type { Argument, ArrowFunctionExpression, CallExpression, Expression } from 'oxc-parser';
import type { ModuleBindings } from './module-bindings.ts';
import type { Edit } from './text-edits.ts';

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

// Array.from creates a fresh dense array. Without a freeze, require that
// the only read is this filter. Fresh record literals can also skip freezing
// when callers only see a count or one of their own fields.
function snapshot(init: Expression, name: string, projection: Projection, env: ModuleBindings) {
  const frozen = builtin(init, 'Object', 'freeze', 1, env)?.[0];
  const privateRows = env.privateArray(name);
  if (!frozen && !privateRows) return;
  const array = frozen ?? init;
  const args = builtin(array, 'Array', 'from', 2, env) ?? builtin(array, 'Array', 'from', 1, env);
  if (!args || args[0].type === 'SpreadElement') return;
  const map = args[1];
  if (map && map.type !== 'ArrowFunctionExpression') return;
  const row = map && returned(map);
  const record = row && builtin(row, 'Object', 'freeze', 1, env)?.[0];
  // A bare element is checked for primitive string type before caching.
  if (!record && row?.type !== 'ObjectExpression')
    return !projection || projection === 'count'
      ? { strings: !!row && stringValue(row) }
      : undefined;
  const value = record ?? (privateRows && projection ? row : undefined);
  if (value?.type !== 'ObjectExpression') return;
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
  if (projection && projection !== 'count' && !fields.has(projection.field)) return;
  return { fields };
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
  const output = result?.type === 'ConditionalExpression' ? result.consequent : result;
  const selected = output && selectFilter(output);
  if (!selected) return;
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
    if (!(value ? stringValue(value) : info.strings))
      guard = `r=>typeof ${direct ? 'r' : 'r.' + field}==="string"`;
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
    category = `r=>r.${field}`;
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
    } else tier += '??null';
  }
  return { fn, filter, source, test, query, tier, guard, category, projection };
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
  const find = prefix + '_filter__';
  let used = false,
    checked = false,
    grouped = false,
    exposed = false;
  for (const call of env.computes) {
    const p = plan(call, env);
    if (!p || edits.some((e) => e.start < call.end && e.end > call.start)) continue;
    const { fn, filter, source, test, query, tier, guard, category } = p;
    checked ||= guard !== 'null';
    grouped ||= category !== 'null';
    exposed ||= !p.projection;
    const read = (x: Expression) => code.slice(x.start, x.end);
    edits.push({
      start: fn.start,
      end: fn.end,
      // The filter span can start at the '(' in return(rows).filter(...).
      out: `${helper}(${guard},${category},${find}=>${code.slice(fn.start, filter.start)}(${find}(${read(source)},${query},${tier},${read(test)}))${code.slice(filter.end, fn.end)})`,
    });
    used = true;
  }
  if (!used) return;
  // No consumer can mutate an intermediate array used only for a count or
  // field projection. A module with any exposed result needs private copies.
  const copy = exposed ? '.slice()' : '';
  const validate = checked
    ? `if(check!==null){
        check=check && rows.every(check) ? null : false;
        if(check===false)return rows.filter(test);
      }`
    : '';
  // Delay grouping until a category needs a full scan. A text search may
  // already have supplied a smaller set for a combined filter.
  const group = grouped
    ? `if(tier!==void 0){
        if(groups===void 0 && base===rows){
          let size=0;
          groups={__proto__:null};
          for(let i=0;i<rows.length;i++){
            const row=rows[i],k=key(row);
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
  hoists.push(`function ${helper}(check,key,make){
    const recent=[];
    ${grouped ? 'let groups;' : ''}
    return make((rows,q,tier,test)=>{
      if(rows.length<64 || typeof q!=="string" || q.length>256 ${grouped ? '|| (tier!==void 0 && typeof tier!=="string")' : ''})
        return rows.filter(test);
      ${validate}
      let base=rows;
      for(const [text,group,items] of recent){
        ${grouped ? 'if(group!==void 0 && tier!==group)continue;' : ''}
        if(q===text${grouped ? ' && tier===group' : ''})return items${copy};
        if(items.length<base.length && q.includes(text))base=items;
      }
      ${group}
      const out=[];
      for(let i=0;i<base.length;i++){
        const row=base[i];
        if(test(row))out.push(row);
      }
      if(recent.length===8)recent.shift();
      recent.push([q,tier,out.length===base.length?base:out${copy}]);
      return out;
    })
  }`);
}
