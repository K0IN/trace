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
  type Arm,
} from './common';
import type { CallInfo, FileLookup, FunctionInfo, GuardEnv, LanguageSpec } from './spec';

const TERMINATORS = new Set([
  'return_statement',
  'raise_statement',
  'break_statement',
  'continue_statement',
]);

/** `if` / `elif` arms of an if_statement, in order, ending with `else`. */
function armsOf(ifNode: TNode): Arm[] {
  const arms: Arm[] = [
    {
      condition: condText(ifNode.childForFieldName('condition')),
      body: ifNode.childForFieldName('consequence'),
      at: ifNode,
    },
  ];
  for (const alt of ifNode.childrenForFieldName('alternative')) {
    if (alt.type === 'elif_clause') {
      arms.push({
        condition: condText(alt.childForFieldName('condition')),
        body: alt.childForFieldName('consequence'),
        at: alt,
      });
    } else {
      arms.push({ condition: undefined, body: alt.childForFieldName('body'), at: alt });
    }
  }
  return arms;
}

function enclosingClass(fn: TNode): string | undefined {
  let p = fn.parent;
  if (p?.type === 'decorated_definition') {
    p = p.parent;
  }
  if (p?.type === 'block' && p.parent?.type === 'class_definition') {
    return p.parent.childForFieldName('name')?.text;
  }
  return undefined;
}

function describeFunction(node: TNode): FunctionInfo | 'anonymous' | undefined {
  if (node.type === 'lambda') {
    // `f = lambda: g()` is a named function; any other lambda is a callback.
    const p = node.parent;
    const left = p?.type === 'assignment' ? p.childForFieldName('left') : null;
    return left?.type === 'identifier' ? { name: left.text, kind: 'function' } : 'anonymous';
  }
  const name = node.childForFieldName('name')?.text;
  if (!name) {
    return undefined;
  }
  const container = enclosingClass(node);
  if (!container) {
    return { name, kind: 'function' };
  }
  const first = node.childForFieldName('parameters')?.namedChildren[0];
  const selfName = first?.type === 'identifier' ? first.text : undefined;
  if (name === '__init__') {
    // `Foo(...)` constructs → runs __init__; `super().__init__()` calls it by name.
    return { name, kind: 'ctor', container, selfName, callNames: [container, '__init__'] };
  }
  return { name, kind: 'method', container, selfName };
}

function funcValue(n: TNode | null | undefined): CallInfo | undefined {
  if (!n) {
    return undefined;
  }
  if (n.type === 'identifier') {
    return n.text.length > 2 && !['None', 'True', 'False', 'self', 'cls'].includes(n.text)
      ? { name: n.text, range: n }
      : undefined;
  }
  if (n.type === 'attribute') {
    const attr = n.childForFieldName('attribute');
    const obj = n.childForFieldName('object');
    return attr && obj && /^[\w.]+$/.test(obj.text)
      ? { name: attr.text, receiver: obj.text, range: n }
      : undefined;
  }
  return undefined;
}

/** `Thread(target=work)`, `map(handler, xs)`. */
function describeRefs(node: TNode): CallInfo[] {
  const vals =
    node.type === 'keyword_argument'
      ? [node.childForFieldName('value')]
      : (node.childForFieldName('arguments')?.namedChildren ?? []);
  return vals.map(funcValue).filter((r): r is CallInfo => r !== undefined);
}

function describeCall(node: TNode): CallInfo | undefined {
  const fn = node.childForFieldName('function');
  if (!fn) {
    return undefined;
  }
  if (fn.type === 'identifier') {
    return { name: fn.text, range: fn };
  }
  if (fn.type === 'attribute') {
    const attr = fn.childForFieldName('attribute');
    const obj = fn.childForFieldName('object');
    if (attr && obj) {
      return { name: attr.text, receiver: obj.text, range: fn };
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
      if (field === 'consequence') {
        const c = condText(parent.childForFieldName('condition'));
        return c ? [guard('if', c, parent)] : undefined;
      }
      if (field === 'alternative') {
        // Reaching elif/else means every earlier arm's condition was false.
        const out: Guard[] = [];
        for (const arm of armsOf(parent)) {
          if (arm.at.id === child.id) {
            break;
          }
          if (arm.condition) {
            out.push(guard('else', negate(arm.condition, true), arm.at));
          }
        }
        return out;
      }
      return undefined;
    }
    case 'elif_clause': {
      if (field === 'consequence') {
        const c = condText(parent.childForFieldName('condition'));
        return c ? [guard('if', c, parent)] : undefined;
      }
      return undefined;
    }
    case 'while_statement':
    case 'for_statement':
      return field === 'body'
        ? [guard('loop', headerBefore(env.source, parent, child), parent)]
        : undefined;
    case 'except_clause':
    case 'except_group_clause':
      return child.type === 'block'
        ? [guard('catch', headerBefore(env.source, parent, child), parent)]
        : undefined;
    case 'case_clause':
      return child.type === 'block'
        ? [guard('case', headerBefore(env.source, parent, child), parent)]
        : undefined;
    case 'conditional_expression': {
      // `a if cond else b` has no field names: [a, cond, b].
      const [a, cond, b] = parent.namedChildren;
      if (!cond) {
        return undefined;
      }
      if (child.id === a?.id) {
        return [guard('if', condText(cond) ?? '', parent)];
      }
      if (child.id === b?.id) {
        return [guard('else', negate(condText(cond) ?? '', true), parent)];
      }
      return undefined;
    }
    case 'boolean_operator': {
      if (field !== 'right') {
        return undefined;
      }
      const left = condText(parent.childForFieldName('left'));
      if (!left) {
        return undefined;
      }
      return parent.childForFieldName('operator')?.text === 'or'
        ? [guard('or', negate(left, true), parent)]
        : [guard('and', left, parent)];
    }
    case 'list_comprehension':
    case 'set_comprehension':
    case 'dictionary_comprehension':
    case 'generator_expression': {
      if (field !== 'body') {
        return undefined;
      }
      return parent.namedChildren
        .filter((c) => c.type === 'for_in_clause' || c.type === 'if_clause')
        .map((c) => guard(c.type === 'if_clause' ? 'if' : 'loop', c.text, c));
    }
    default:
      return undefined;
  }
}

function exitGuards(_env: GuardEnv, stmt: TNode): Guard[] | undefined {
  return stmt.type === 'if_statement'
    ? exitGuardsFromArms(armsOf(stmt), TERMINATORS, true)
    : undefined;
}

/** `import a.b as c`, `from .x import y as z`, `from . import m`. */
function describeImport(node: TNode): ImportBinding[] {
  const out: ImportBinding[] = [];
  if (node.type === 'import_statement') {
    for (const n of node.childrenForFieldName('name')) {
      if (n.type === 'aliased_import') {
        const name = n.childForFieldName('name')?.text;
        const alias = n.childForFieldName('alias')?.text;
        if (name && alias) {
          out.push({ kind: 'module', local: alias, source: name });
        }
      } else if (n.type === 'dotted_name') {
        out.push({ kind: 'module', local: n.text.split('.')[0], source: n.text });
      }
    }
    return out;
  }
  const source = node.childForFieldName('module_name')?.text;
  if (source === undefined) {
    return out;
  }
  for (const n of node.namedChildren) {
    if (n.type === 'wildcard_import') {
      out.push({ kind: 'star', source });
    }
  }
  for (const n of node.childrenForFieldName('name')) {
    if (n.type === 'aliased_import') {
      const name = n.childForFieldName('name')?.text;
      const alias = n.childForFieldName('alias')?.text;
      if (name) {
        out.push({ kind: 'named', local: alias ?? name, imported: name, source });
      }
    } else {
      out.push({ kind: 'named', local: n.text, imported: n.text, source });
    }
  }
  return out;
}

function resolveModule(importer: string, source: string, files: FileLookup): string[] {
  const rel = /^(\.+)(.*)$/.exec(source);
  if (rel) {
    let dir = dirname(importer);
    for (let i = 1; i < rel[1].length; i++) {
      dir = dirname(dir);
    }
    const rest = rel[2] ? `${dir}/${rel[2].split('.').join('/')}` : dir;
    const base = normalizePath(rest);
    for (const c of rel[2]
      ? [`${base}.py`, `${base}.pyi`, `${base}/__init__.py`]
      : [`${base}/__init__.py`]) {
      if (files.has(c)) {
        return [c];
      }
    }
    return [];
  }
  const path = source.split('.').join('/');
  const found = [
    ...files.filesEndingWith(`/${path}.py`),
    ...files.filesEndingWith(`/${path}/__init__.py`),
  ];
  return closest(importer, found);
}

function submoduleSource(source: string, name: string): string {
  return source.endsWith('.') ? source + name : `${source}.${name}`;
}

function packageOf(_root: TNode, file: string): string | undefined {
  const parts = file.split(/[\\/]/);
  const base = parts[parts.length - 1].replace(/\.pyi?$/, '');
  return base === '__init__' ? parts[parts.length - 2] : lastSegment(base);
}

export const python: LanguageSpec = {
  id: 'python',
  extensions: { py: 'tree-sitter-python', pyi: 'tree-sitter-python' },
  functionTypes: new Set(['function_definition', 'lambda']),
  classTypes: new Set(['class_definition']),
  describeClass: (node) => node.childForFieldName('name')?.text,
  callTypes: new Set(['call']),
  guardParents: new Set([
    'if_statement',
    'elif_clause',
    'while_statement',
    'for_statement',
    'except_clause',
    'except_group_clause',
    'case_clause',
    'conditional_expression',
    'boolean_operator',
    'list_comprehension',
    'set_comprehension',
    'dictionary_comprehension',
    'generator_expression',
  ]),
  blockTypes: new Set(['block', 'module']),
  importTypes: new Set(['import_statement', 'import_from_statement']),
  describeImport,
  resolveModule,
  submoduleSource,
  describeFunction,
  describeCall,
  refTypes: new Set(['call', 'keyword_argument']),
  describeRefs,
  childGuards,
  exitGuards,
  packageOf,
  resolution: { scope: 'file', bareCrossScope: true },
};
