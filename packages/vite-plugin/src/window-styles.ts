import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { ElementNode } from '@purityjs/compiler';
import type { Program } from 'oxc-parser';
import { parse, type Rule } from 'postcss';
import type { PurityHookContext } from './index.ts';

export type WindowStyles = Rule[];

// This is only a seed for the detached range. Vite still loads the original
// import and the attached controller still observes actual size and scroll.
export function readWindowStyles(
  program: Program,
  id: string,
  root: string,
  context?: PurityHookContext | null,
): WindowStyles | undefined {
  if (!isAbsolute(id) || /[?#\0]/.test(id)) return;
  let name: string | undefined;
  for (const stmt of program.body) {
    if (stmt.type !== 'ImportDeclaration') continue;
    const path = stmt.source.value;
    if (!/\.(?:css|less|s[ac]ss|styl|pcss)(?:[?#]|$)/i.test(path)) continue;
    if (name || stmt.specifiers.length || !/^\.\/[\w-]+\.css$/.test(path)) return;
    name = path;
  }
  if (!name) return;
  try {
    const dir = realpathSync(dirname(id));
    const parts = relative(realpathSync(root), dir);
    if (
      isAbsolute(parts) ||
      parts.split(sep).some((part) => part === '..' || part === 'node_modules')
    )
      return;
    const file = resolve(dir, name);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 128 * 1024) return;
    context?.addWatchFile?.(file);
    const sheet = parse(readFileSync(file, 'utf8'), { from: file, map: false });
    const rules: Rule[] = [];
    for (const node of sheet.nodes) {
      if (node.type === 'comment') continue;
      if (node.type === 'rule') rules.push(node);
      else if (node.type === 'atrule' && node.name === 'media' && node.nodes) {
        for (const child of node.nodes) {
          if (child.type === 'comment') continue;
          if (child.type !== 'rule') return;
          rules.push(child);
        }
      } else return;
    }
    if (
      rules.some(
        (rule) =>
          rule.selector.includes('\\') ||
          rule.nodes.some((n) => n.type !== 'decl' && n.type !== 'comment'),
      )
    )
      return;
    return rules;
  } catch {
    // Resolution, missing files and CSS diagnostics belong to Vite.
    return;
  }
}

function pixels(value: string) {
  const match = /^([1-9]\d{0,4})px$/.exec(value);
  return match && Number(match[1]);
}

// Generate exclusively from numeric captures and fixed operators. Do not
// interpolate CSS text (even for a media query) into the client module.
function size(value: string) {
  const px = pixels(value);
  if (px) return { value: px, floor: px };
  const clamp = /^clamp\((\d{1,5})px,\s*([^,]+),\s*(\d{1,5})px\)$/.exec(value);
  const min = clamp ?? /^max\((\d{1,5})px,\s*(.+)\)$/.exec(value);
  const term = min ? min[2] : value;
  const calc = /^calc\((\d{1,3})d?vh\s+-\s+(\d{1,5})px\)$/.exec(term);
  const ratio = calc ?? /^(\d{1,3})d?vh$/.exec(term);
  if (!ratio || !Number(ratio[1])) return;
  const percent = Number(ratio[1]);
  const subtract = calc ? Number(calc[2]) : 0;
  const floor = min ? Number(min[1]) : 0;
  const ceiling = clamp ? Number(clamp[3]) : Infinity;
  if (ceiling <= floor) return { value: floor, floor };
  let expr = percent === 100 ? 'h' : `h*${percent}/100`;
  if (subtract) expr += `-${subtract}`;
  if (clamp) expr = `m.min(${ceiling},${expr})`;
  // An earlier media branch can already exclude every height below the clamp.
  const render = (minHeight: number) =>
    min && minHeight * percent < (floor + subtract) * 100 ? `m.max(${floor},${expr})` : expr;
  return { value: render, floor };
}

function media(params: string) {
  const tests = [];
  for (const term of params.split(/\s+and\s+/)) {
    const parts = /^\((min|max)-(width|height):\s*(\d{1,5})px\)$/.exec(term);
    if (!parts || tests.length >= 2) return;
    const axis = parts[2] === 'width' ? 'w' : 'h';
    const min = parts[1] === 'min';
    const bound = Number(parts[3]);
    tests.push({
      test: axis + (min ? '>=' : '<=') + bound,
      inverse: axis + (min ? '<=' : '>=') + (min ? bound - 1 : bound + 1),
      minAfter: axis === 'h' && !min ? bound + 1 : 0,
    });
  }
  return tests;
}

function plain(node: ElementNode) {
  return !node.attributes.some((a) => /^(?:is|style|class|id|height|rowspan)$/i.test(a.name));
}

// Only discard a rule when a simple subject cannot match. Splitting a
// selector at whitespace inside an attribute or :is() would lose overrides.
function mayMatch(rule: Rule, tags: readonly string[], cls?: string) {
  return rule.selectors.some((selector) => {
    if (/[()[\]|\\]/.test(selector.replace(/\[[\w-]+\]/g, ''))) return true;
    const subject = selector
      .trim()
      .split(/[\s>+~]+/)
      .pop()!;
    const first = /^([.#]?)([\w-]+)/.exec(subject);
    if (!first) return true;
    if (first[1]) return first[1] === '.' && first[2] === cls;
    return tags.includes(first[2].toLowerCase());
  });
}

// Infer the declared vertical stride only. Even a pixel table-cell height
// can grow with its content, so inferred rows always retain measurement.
export function rowStride(row: ElementNode, styles?: WindowStyles) {
  if (row.attributes.some((a) => /^(?:is|id|height|hidden)$/i.test(a.name))) return;
  const attrs = row.attributes.filter((a) => a.name.toLowerCase() === 'style');
  let height: number | undefined;
  if (attrs.length) {
    const [style] = attrs;
    if (row.tag === 'tr' || attrs.length !== 1 || style.kind !== 'static') return;
    const match = /^\s*height\s*:\s*([1-9]\d{0,4})px\s*;?\s*$/i.exec(style.value);
    if (!match) return;
    height = Number(match[1]);
  }
  if (!styles) return height;
  const table = row.tag === 'tr';
  const classes = row.attributes.filter((a) => a.name.toLowerCase() === 'class');
  const [cls] = classes;
  if (table) {
    if (
      !row.children.length ||
      !row.children.every((c) => c.type === 'element' && c.tag === 'td' && plain(c))
    )
      return;
  } else if (
    classes.length &&
    (classes.length !== 1 || cls.kind !== 'static' || !/^[a-zA-Z_][\w-]*$/.test(cls.value))
  )
    return;
  const name = !table && cls?.kind === 'static' ? cls.value : undefined;
  for (const rule of styles) {
    if (!mayMatch(rule, table ? ['tr', 'td'] : [row.tag], name)) continue;
    for (const decl of rule.nodes) {
      if (
        decl.type !== 'decl' ||
        !/^(?:all|(?:min-|max-)?(?:height|block-size)|margin.*|row-gap|gap)$/i.test(decl.prop)
      )
        continue;
      if (
        decl.prop !== 'height' ||
        height ||
        decl.important ||
        rule.parent?.type !== 'root' ||
        (table ? !/^(?:tbody )?td$/.test(rule.selector) : !name || rule.selector !== '.' + name)
      )
        return;
      const px = pixels(decl.value);
      if (!px) return;
      height = px;
    }
  }
  return height;
}

// A single static header is the only supported offset above a tbody.
function headerOffset(styles: WindowStyles, table: ElementNode, body: ElementNode) {
  const [head, rows] = table.children;
  if (
    table.tag !== 'table' ||
    !plain(table) ||
    !plain(body) ||
    table.children.length !== 2 ||
    rows !== body ||
    head.type !== 'element' ||
    head.tag !== 'thead' ||
    !plain(head) ||
    head.children.length !== 1
  )
    return;
  const [row] = head.children;
  if (
    row.type !== 'element' ||
    row.tag !== 'tr' ||
    !plain(row) ||
    !row.children.length ||
    !row.children.every(
      (cell) =>
        cell.type === 'element' &&
        cell.tag === 'th' &&
        plain(cell) &&
        cell.children.every((c) => c.type === 'text'),
    )
  )
    return;
  let height,
    zeroSpacing = false;
  for (const rule of styles) {
    if (!mayMatch(rule, ['table', 'thead', 'tbody', 'tr', 'th'])) continue;
    for (const d of rule.nodes) {
      if (
        d.type !== 'decl' ||
        !/^(?:all|(?:min-|max-)?(?:height|block-size)|border-spacing|border-collapse)$/i.test(
          d.prop,
        )
      )
        continue;
      if (rule.parent?.type !== 'root' || d.important) return;
      if (
        rule.selector === 'table' &&
        d.prop === 'border-spacing' &&
        d.value === '0' &&
        !zeroSpacing
      )
        zeroSpacing = true;
      else if (rule.selector === 'th' && d.prop === 'height' && !height) {
        height = pixels(d.value);
        if (!height) return;
      } else return;
    }
  }
  return (zeroSpacing && height) || undefined;
}

export function windowCapacity(
  styles: WindowStyles,
  host: ElementNode,
  parent: ElementNode | undefined,
  outer: ElementNode | undefined,
  stride: number,
  allowGlobal: boolean,
) {
  let port = host,
    offset = 0;
  if (host.tag === 'tbody') {
    if (!parent || outer?.tag !== 'div' || outer.children[0] !== parent) return;
    const header = headerOffset(styles, parent, host);
    if (!header) return;
    offset = header;
    port = outer;
  }
  if (port.attributes.some((a) => /^(?:style|is|id)$/i.test(a.name))) return;
  const classes = port.attributes.filter((a) => a.name.toLowerCase() === 'class');
  const cls = classes[0];
  if (classes.length !== 1 || cls.kind !== 'static' || !/^[a-zA-Z_][\w-]*$/.test(cls.value)) return;
  const selector = '.' + cls.value;
  let scroll = false,
    property: string | undefined,
    floor = Infinity,
    minimum = 0;
  const branches: {
    tests: NonNullable<ReturnType<typeof media>>;
    value: number | ((minHeight: number) => string);
  }[] = [];
  for (const rule of styles) {
    if (!mayMatch(rule, [port.tag], cls.value)) continue;
    const query = rule.parent?.type === 'atrule' ? media(rule.parent.params) : undefined;
    let height, min;
    for (const d of rule.nodes) {
      if (
        d.type !== 'decl' ||
        !/^(?:all|(?:min-|max-)?(?:height|block-size)|gap|row-gap|overflow(?:-[xy])?|padding.*|border(?:-(?:top|bottom|block|width).*)?)$/i.test(
          d.prop,
        )
      )
        continue;
      if (rule.selector !== selector || d.important || (rule.parent?.type !== 'root' && !query))
        return;
      if (d.prop === 'height' || d.prop === 'max-height') {
        if (
          height !== undefined ||
          (property && d.prop !== property) ||
          !!query !== !!branches.length
        )
          return;
        property = d.prop;
        height = size(d.value);
        if (height === undefined) return;
      } else if (d.prop === 'min-height' && !min) {
        min = pixels(d.value);
        if (!min) return;
      } else if (
        /^overflow(?:-y)?$/.test(d.prop) &&
        /^(auto|scroll)$/.test(d.value) &&
        !scroll &&
        !query
      )
        scroll = true;
      else return;
    }
    if (min && height === undefined) return;
    if (height === undefined) continue;
    if (branches.length >= 8) return;
    // A minimum can persist across media rules. Only elide it if even
    // the smallest possible scrollport in any branch satisfies it.
    floor = Math.min(floor, height.floor);
    minimum = Math.max(minimum, min || 0);
    // Last declaration wins. With integer dimensions (!A && B), A can
    // instead test A, B. Insert the disjoint case just after A.
    const previous = branches[0]?.tests;
    const tests = query ?? [];
    const inverse =
      tests.length === 2 && previous?.length === 1
        ? tests.findIndex((t) => t.inverse === previous[0].test)
        : -1;
    if (inverse >= 0) tests.splice(inverse, 1);
    branches.splice(inverse >= 0 ? 1 : 0, 0, { tests, value: height.value });
  }
  if (!scroll || !branches.length || minimum > floor) return;
  const first = branches[0].value;
  if (branches.length === 1 && typeof first === 'number')
    return first > offset ? Math.ceil((first - offset) / stride) : undefined;
  if (!allowGlobal) return;
  const pixelsOnly = branches.every((branch) => typeof branch.value === 'number');
  let result = '',
    minHeight = 0;
  for (const { tests, value } of branches) {
    if (tests.length) result += tests.map((t) => t.test).join('&&') + '?';
    if (typeof value === 'number')
      result += pixelsOnly ? Math.max(0, Math.ceil((value - offset) / stride)) : value;
    else result += value(minHeight);
    if (tests.length === 1) minHeight = Math.max(minHeight, tests[0].minAfter);
    if (tests.length) result += ':';
  }
  if (!pixelsOnly) {
    // ceil((round(x) - offset) / stride) with integer offset and stride.
    const bias = stride - offset - 0.5;
    const height = branches.length === 1 ? result : `(${result})`;
    const rows = `m.floor((${height}${bias > 0 ? '+' : ''}${bias})/${stride})`;
    result = floor > offset ? rows : `m.max(0,${rows})`;
  }
  const globals = { w: 'innerWidth', h: 'innerHeight', m: 'Math' };
  const args = Object.entries(globals).filter(([key]) => result.includes(key));
  return {
    expression: `((${args.map(([key]) => key)})=>${result})(${args.map(([, name]) => 'globalThis.' + name)})`,
  };
}
