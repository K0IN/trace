import type { TNode } from '../engine';
import type { Guard, ImportBinding } from '../types';
import {
  condText,
  exitGuardsFromArms,
  guard,
  headerBefore,
  lastSegment,
  closest,
  dirname,
  normalizePath,
  negate,
  normalize,
  type Arm,
} from './common';
import type { CallInfo, FileLookup, FunctionInfo, GuardEnv, LanguageSpec } from './spec';

/**
 * JavaScript and TypeScript share a grammar lineage (TS is a superset), so
 * one factory builds both specs; only the id and file extensions differ.
 */

const TERMINATORS = new Set([
  'return_statement',
  'throw_statement',
  'break_statement',
  'continue_statement',
]);

const FUNCTION_TYPES = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'function',
  'generator_function',
  'arrow_function',
  'method_definition',
]);

/** `if` / `else if` / `else` arms of a JS if_statement chain. */
function armsOf(ifNode: TNode): Arm[] {
  const arms: Arm[] = [];
  let cur: TNode | null = ifNode;
  while (cur && cur.type === 'if_statement') {
    arms.push({
      condition: condText(cur.childForFieldName('condition')),
      body: cur.childForFieldName('consequence'),
      at: cur,
    });
    const clause: TNode | null = cur.childForFieldName('alternative');
    const inner: TNode | null = clause?.namedChildren[0] ?? null;
    if (inner && inner.type !== 'if_statement') {
      arms.push({ condition: undefined, body: inner, at: clause as TNode });
    }
    cur = inner;
  }
  return arms;
}

function classNameOf(classBody: TNode | null): string | undefined {
  const cls = classBody?.parent;
  if (!cls) {
    return undefined;
  }
  const own = cls.childForFieldName('name')?.text;
  if (own) {
    return own;
  }
  // `const Foo = class { … }`
  const decl = cls.parent;
  return decl?.type === 'variable_declarator' ? decl.childForFieldName('name')?.text : undefined;
}

/** `Foo.prototype.bar` / `this.bar` / `exports.bar` → { container, name }. */
function memberTarget(left: TNode): { container?: string; name: string } | undefined {
  if (left.type === 'identifier') {
    return { name: left.text };
  }
  if (left.type === 'member_expression') {
    const prop = left.childForFieldName('property');
    const obj = left.childForFieldName('object')?.text;
    if (!prop) {
      return undefined;
    }
    const container = obj?.replace(/\.prototype$/, '');
    return {
      name: prop.text,
      container: container && container !== 'this' ? container : undefined,
    };
  }
  return undefined;
}

function describeFunction(node: TNode): FunctionInfo | 'anonymous' | undefined {
  if (!FUNCTION_TYPES.has(node.type)) {
    return undefined;
  }
  const own = node.childForFieldName('name');

  if (node.type === 'method_definition') {
    if (!own) {
      return undefined;
    }
    const p = node.parent;
    let container: string | undefined;
    if (p?.type === 'class_body') {
      container = classNameOf(p);
    } else if (p?.type === 'object') {
      // `const api = { run() {} }` → api.run
      const holder = p.parent;
      container =
        holder?.type === 'variable_declarator'
          ? holder.childForFieldName('name')?.text
          : holder?.type === 'assignment_expression'
            ? holder.childForFieldName('left')?.text
            : undefined;
    }
    const name = own.text.replace(/^['"`]|['"`]$/g, '');
    if (name === 'constructor' && container) {
      return { name, kind: 'ctor', container, selfName: 'this', callNames: [container] };
    }
    return { name, kind: 'method', container, selfName: 'this' };
  }

  if (node.type === 'function_declaration' || node.type === 'generator_function_declaration') {
    if (own) {
      return { name: own.text, kind: 'function', selfName: 'this' };
    }
    // `export default function () {}`
    return node.parent?.type === 'export_statement'
      ? { name: 'default', kind: 'function' }
      : 'anonymous';
  }

  // function / arrow expressions: named by what they are bound to.
  const p = node.parent;
  if (p?.type === 'variable_declarator' && p.childForFieldName('value')?.id === node.id) {
    const n = p.childForFieldName('name');
    if (n?.type === 'identifier') {
      return { name: n.text, kind: 'function' };
    }
  }
  if (p?.type === 'assignment_expression' && p.childForFieldName('right')?.id === node.id) {
    const left = p.childForFieldName('left');
    const target = left ? memberTarget(left) : undefined;
    if (target) {
      return {
        name: target.name,
        kind: target.container ? 'method' : 'function',
        container: target.container,
        selfName: target.container ? 'this' : undefined,
      };
    }
  }
  if (p?.type === 'pair' && p.childForFieldName('value')?.id === node.id) {
    const key = p.childForFieldName('key');
    if (key) {
      return { name: key.text.replace(/^['"`]|['"`]$/g, ''), kind: 'method', selfName: 'this' };
    }
  }
  if (
    (p?.type === 'public_field_definition' || p?.type === 'field_definition') &&
    p.childForFieldName('value')?.id === node.id
  ) {
    const name = (p.childForFieldName('name') ?? p.childForFieldName('property'))?.text;
    if (name) {
      return { name, kind: 'method', container: classNameOf(p.parent), selfName: 'this' };
    }
  }
  if (own) {
    return { name: own.text, kind: 'function' };
  }
  if (p?.type === 'export_statement') {
    return { name: 'default', kind: 'function' };
  }
  return 'anonymous';
}

function funcValue(n: TNode | null | undefined): CallInfo | undefined {
  if (!n) {
    return undefined;
  }
  if (n.type === 'identifier') {
    return n.text.length > 2 ? { name: n.text, range: n } : undefined;
  }
  if (n.type === 'member_expression') {
    const prop = n.childForFieldName('property');
    const obj = n.childForFieldName('object');
    return prop && obj && /^[\w$.]+$/.test(obj.text)
      ? { name: prop.text, receiver: obj.text, range: n }
      : undefined;
  }
  return undefined;
}

/** `xs.map(handler)`, `{ onClick: this.save }`, `<a onClick={save}/>`. */
function describeRefs(node: TNode): CallInfo[] {
  let vals: readonly TNode[];
  if (node.type === 'pair') {
    vals = [node.childForFieldName('value') as TNode];
  } else if (node.type === 'jsx_attribute') {
    vals = node.namedChildren.filter((c) => c.type === 'jsx_expression').map((c) => c.namedChildren[0]);
  } else {
    vals = node.childForFieldName('arguments')?.namedChildren ?? [];
  }
  return vals.map(funcValue).filter((r): r is CallInfo => r !== undefined);
}

function describeCall(node: TNode): CallInfo | undefined {
  if (node.type === 'new_expression') {
    const ctor = node.childForFieldName('constructor');
    if (ctor?.type === 'identifier') {
      return { name: ctor.text, range: ctor };
    }
    if (ctor?.type === 'member_expression') {
      const prop = ctor.childForFieldName('property');
      const obj = ctor.childForFieldName('object');
      return prop && obj ? { name: prop.text, receiver: obj.text, range: ctor } : undefined;
    }
    return undefined;
  }
  let fn = node.childForFieldName('function');
  // `(foo)()`, `foo!()`, `foo<T>()`
  while (fn && (fn.type === 'parenthesized_expression' || fn.type === 'non_null_expression')) {
    fn = fn.namedChildren[0] ?? null;
  }
  if (!fn) {
    return undefined;
  }
  if (fn.type === 'identifier') {
    return { name: fn.text, range: fn };
  }
  if (fn.type === 'member_expression') {
    const prop = fn.childForFieldName('property');
    const obj = fn.childForFieldName('object');
    if (prop && obj) {
      return { name: prop.text, receiver: obj.text, range: fn };
    }
  }
  return undefined;
}

function childGuards(
  env: GuardEnv,
  parent: TNode,
  child: TNode,
  field: string | null,
): Guard[] | undefined {
  switch (parent.type) {
    case 'if_statement': {
      const c = condText(parent.childForFieldName('condition'));
      if (!c) {
        return undefined;
      }
      if (field === 'consequence') {
        return [guard('if', c, parent)];
      }
      return field === 'alternative' ? [guard('else', negate(c), parent)] : undefined;
    }
    case 'ternary_expression': {
      const c = condText(parent.childForFieldName('condition'));
      if (!c) {
        return undefined;
      }
      if (field === 'consequence') {
        return [guard('if', c, parent)];
      }
      return field === 'alternative' ? [guard('else', negate(c), parent)] : undefined;
    }
    case 'for_statement':
    case 'for_in_statement':
    case 'while_statement':
    case 'do_statement':
      return field === 'body'
        ? [guard('loop', headerBefore(env.source, parent, child), parent)]
        : undefined;
    case 'switch_case': {
      if (field !== 'body') {
        return undefined;
      }
      const subject = condText(parent.parent?.parent?.childForFieldName('value'));
      const value = parent.childForFieldName('value')?.text;
      return [
        guard(
          'case',
          subject && value ? `${subject} === ${normalize(value)}` : `case ${value}`,
          parent,
        ),
      ];
    }
    case 'switch_default':
      return field === 'body' ? [guard('default', 'default', parent)] : undefined;
    case 'catch_clause':
      return field === 'body'
        ? [guard('catch', headerBefore(env.source, parent, child), parent)]
        : undefined;
    case 'binary_expression': {
      if (field !== 'right') {
        return undefined;
      }
      const op = parent.childForFieldName('operator')?.text;
      const left = condText(parent.childForFieldName('left'));
      if (!left) {
        return undefined;
      }
      if (op === '&&') {
        return [guard('and', left, parent)];
      }
      return op === '||' ? [guard('or', negate(left), parent)] : undefined;
    }
    default:
      return undefined;
  }
}

function exitGuards(_env: GuardEnv, stmt: TNode): Guard[] | undefined {
  return stmt.type === 'if_statement'
    ? exitGuardsFromArms(armsOf(stmt), TERMINATORS, false)
    : undefined;
}

const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function stringValue(n: TNode | null | undefined): string | undefined {
  const t = n?.text;
  return t && /^['"`]/.test(t) ? t.slice(1, -1) : undefined;
}

function isDefaultExport(node: TNode): boolean {
  const p = node.parent;
  return p?.type === 'export_statement' && p.children.some((c) => c.type === 'default');
}

function specifiers(clause: TNode, source: string, kind: 'named' | 'reexport'): ImportBinding[] {
  const out: ImportBinding[] = [];
  for (const spec of clause.namedChildren) {
    const name = spec.childForFieldName('name')?.text;
    if (!name) {
      continue;
    }
    const alias = spec.childForFieldName('alias')?.text;
    out.push({ kind, local: alias ?? name, imported: name, source });
  }
  return out;
}

/** `import …`, `export … from …`, `const x = require('…')`. */
function describeImport(node: TNode): ImportBinding[] {
  if (node.type === 'import_statement') {
    const source = stringValue(node.childForFieldName('source'));
    if (!source) {
      return [];
    }
    const out: ImportBinding[] = [];
    for (const clause of node.namedChildren.filter((c) => c.type === 'import_clause')) {
      for (const c of clause.namedChildren) {
        if (c.type === 'identifier') {
          out.push({ kind: 'default', local: c.text, source });
        } else if (c.type === 'named_imports') {
          out.push(...specifiers(c, source, 'named'));
        } else if (c.type === 'namespace_import') {
          const id = c.namedChildren.find((x) => x.type === 'identifier');
          if (id) {
            out.push({ kind: 'namespace', local: id.text, source });
          }
        }
      }
    }
    return out;
  }
  if (node.type === 'export_statement') {
    const source = stringValue(node.childForFieldName('source'));
    if (!source) {
      return [];
    }
    const clause = node.namedChildren.find((c) => c.type === 'export_clause');
    if (clause) {
      return specifiers(clause, source, 'reexport');
    }
    return node.children.some((c) => c.type === '*') ? [{ kind: 'star', source }] : [];
  }
  if (node.type === 'variable_declarator') {
    let value = node.childForFieldName('value');
    let prop: string | undefined;
    if (value?.type === 'member_expression') {
      prop = value.childForFieldName('property')?.text;
      value = value.childForFieldName('object');
    }
    if (
      value?.type !== 'call_expression' ||
      value.childForFieldName('function')?.text !== 'require'
    ) {
      return [];
    }
    const source = stringValue(value.childForFieldName('arguments')?.namedChildren[0]);
    const target = node.childForFieldName('name');
    if (!source || !target) {
      return [];
    }
    if (target.type === 'identifier') {
      return prop
        ? [{ kind: 'named', local: target.text, imported: prop, source }]
        : [{ kind: 'namespace', local: target.text, source }];
    }
    const out: ImportBinding[] = [];
    for (const p of target.namedChildren) {
      if (p.type === 'shorthand_property_identifier_pattern') {
        out.push({ kind: 'named', local: p.text, imported: p.text, source });
      } else if (p.type === 'pair_pattern') {
        const key = p.childForFieldName('key')?.text;
        const val = p.childForFieldName('value')?.text;
        if (key && val) {
          out.push({ kind: 'named', local: val, imported: key, source });
        }
      }
    }
    return out;
  }
  return [];
}

function resolveModule(importer: string, source: string, files: FileLookup): string[] {
  const hasExt = JS_EXTS.some((e) => source.endsWith(e));
  const stem = hasExt ? source.slice(0, source.lastIndexOf('.')) : source;
  const find = (base: string, anchored: boolean): string[] => {
    for (const ext of JS_EXTS) {
      const direct = anchored
        ? files.has(base + ext)
          ? [base + ext]
          : []
        : files.filesEndingWith(`/${base}${ext}`);
      if (direct.length) {
        return [...direct];
      }
    }
    for (const ext of JS_EXTS) {
      const index = anchored
        ? files.has(`${base}/index${ext}`)
          ? [`${base}/index${ext}`]
          : []
        : files.filesEndingWith(`/${base}/index${ext}`);
      if (index.length) {
        return [...index];
      }
    }
    return [];
  };
  if (source.startsWith('.')) {
    return find(normalizePath(`${dirname(importer)}/${stem}`), true);
  }
  // Package name or tsconfig path alias: match by path suffix; unresolved = library.
  const bare = stem.replace(/^(?:~|@)\//, '');
  let found = find(bare, false);
  if (!found.length && stem.startsWith('@') && stem.includes('/')) {
    found = find(stem.slice(stem.indexOf('/') + 1), false); // `@scope/pkg/x` or `@alias/x`
  }
  return closest(importer, found);
}

function packageOf(_root: TNode, file: string): string | undefined {
  const parts = file.split(/[\\/]/);
  const base = parts[parts.length - 1].replace(/\.[cm]?[jt]sx?$/, '');
  return base === 'index' ? parts[parts.length - 2] : lastSegment(base);
}

export function makeJsFamilySpec(id: string, extensions: Record<string, string>): LanguageSpec {
  return {
    id,
    family: 'js',
    extensions,
    functionTypes: FUNCTION_TYPES,
    classTypes: new Set(['class_declaration', 'class', 'abstract_class_declaration']),
    describeClass: (node) =>
      node.childForFieldName('name')?.text ??
      (node.parent?.type === 'variable_declarator'
        ? node.parent.childForFieldName('name')?.text
        : undefined),
    callTypes: new Set(['call_expression', 'new_expression']),
    guardParents: new Set([
      'if_statement',
      'ternary_expression',
      'for_statement',
      'for_in_statement',
      'while_statement',
      'do_statement',
      'switch_case',
      'switch_default',
      'catch_clause',
      'binary_expression',
    ]),
    blockTypes: new Set(['statement_block', 'program']),
    importTypes: new Set(['import_statement', 'export_statement', 'variable_declarator']),
    describeImport,
    resolveModule,
    isDefaultExport,
    describeFunction,
    describeCall,
    refTypes: new Set(['call_expression', 'new_expression', 'pair', 'jsx_attribute']),
    describeRefs,
    childGuards,
    exitGuards,
    packageOf,
    resolution: { scope: 'file', bareCrossScope: true },
  };
}
