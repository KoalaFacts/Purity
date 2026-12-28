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

// A readonly type, array identity, or a frozen container alone cannot prove
// that a row's fields are stable. Array.from constructs a dense, ordinary array.
function snapshot(init: Expression, env: ModuleBindings) {
  const array = builtin(init, 'Object', 'freeze', 1, env)?.[0];
  const args = array && builtin(array, 'Array', 'from', 2, env);
  if (!args || args[0].type === 'SpreadElement') return;
  const map = args[1];
  if (map?.type !== 'ArrowFunctionExpression') return;
  const row = returned(map);
  const value = row && builtin(row, 'Object', 'freeze', 1, env)?.[0];
  if (value?.type !== 'ObjectExpression') return;
  const fields = new Set<string>();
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
    fields.add(prop.key.name);
  }
  return fields;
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
  const filter = result?.type === 'ConditionalExpression' ? result.consequent : result;
  if (filter?.type !== 'CallExpression' || filter.optional || filter.arguments.length !== 1) return;
  const source = member(filter.callee, 'filter');
  if (source?.type !== 'Identifier') return;
  const init = env.initializer(source.name, filter.start);
  if (!init || init.end > call.start) return;
  const fields = snapshot(init, env);
  const [test] = filter.arguments;
  if (
    !fields ||
    test.type !== 'ArrowFunctionExpression' ||
    test.async ||
    test.params.length !== 1 ||
    test.params[0].type !== 'Identifier' ||
    test.body.type === 'BlockStatement'
  )
    return;
  const row = test.params[0].name;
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
    const field = target && fieldOf(target, row);
    const [arg] = text.arguments;
    if (
      text.optional ||
      !field ||
      !fields.has(field) ||
      text.arguments.length !== 1 ||
      arg.type !== 'Identifier' ||
      !locals.has(arg.name)
    )
      return;
    query = arg.name;
    guard = `r=>typeof r.${field}==="string"`;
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
    if (!field || !fields.has(field)) return;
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
  return { fn, filter, source, test, query, tier, guard, category };
}

// A longer substring can refine a previous match only if it contains the
// earlier query and the category stays equal or narrows. Keep private arrays
// so a consumer can modify filter results without changing future matches.
// Build at most eight groups during the first scan. The separate FIFO holds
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
  let used = false;
  for (const call of env.computes) {
    const p = plan(call, env);
    if (!p || edits.some((e) => e.start < call.end && e.end > call.start)) continue;
    const { fn, filter, source, test, query, tier, guard, category } = p;
    const read = (x: Expression) => code.slice(x.start, x.end);
    edits.push({
      start: fn.start,
      end: fn.end,
      // The filter span can start at the '(' in return(rows).filter(...).
      out: `${helper}(${guard},${category},${find}=>${code.slice(fn.start, filter.start)}(${find}(${read(source)},${query},${tier},${read(test)}))${code.slice(filter.end, fn.end)})`,
    });
    used = true;
  }
  if (used)
    hoists.push(`function ${helper}(check,key,make){
    const recent=[];
    let valid,groups;
    return make((rows,q,tier,test)=>{
      if(rows.length<64 || valid===false || typeof q!=="string" || q.length>256 || (tier!==void 0 && typeof tier!=="string"))
        return rows.filter(test);
      let base=groups && tier!==void 0 ? groups[tier]||[] : rows;
      if(base!==rows && !q)return base.slice();
      for(const [text,group,items] of recent){
        if(group!==void 0 && tier!==group)continue;
        if(q===text && tier===group)return items.slice();
        if(items.length<base.length && q.includes(text))base=items;
      }
      const out=[];
      if(valid===void 0){
        let ok=true,size=0,buckets=key && {__proto__:null};
        for(let i=0;i<rows.length;i++){
          const row=rows[i];
          if(check && !check(row))ok=false;
          if(buckets){
            const k=key(row);
            if(typeof k!=="string" || (!buckets[k] && ++size>8))buckets=null;
            else (buckets[k]??=[]).push(row);
          }
          if(test(row))out.push(row);
        }
        valid=ok;
        if(!ok)return out;
        groups=buckets;
      }else for(let i=0;i<base.length;i++){
        const row=base[i];
        if(test(row))out.push(row);
      }
      if(groups && tier!==void 0 && !q)return out;
      if(recent.length===8)recent.shift();
      recent.push([q,tier,out.length===base.length?base:out.slice()]);
      return out;
    })
  }`);
}
