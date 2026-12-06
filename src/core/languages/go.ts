import type { TNode } from '../engine';
import type { Guard, ImportBinding, TypeInfo } from '../types';
import {
  closest,
  condText,
  exitGuardsFromArms,
  guard,
  headerBefore,
  negate,
  normalize,
  type Arm,
} from './common';
import type { CallInfo, FileLookup, FunctionInfo, GuardEnv, LanguageSpec } from './spec';

const TERMINATORS = new Set([
  'return_statement',
  'break_statement',
  'continue_statement',
  'goto_statement',
  'call:panic',
]);

/** `if` / `else if` arms of a Go if_statement chain, ending with `else`. */
function armsOf(ifNode: TNode): Arm[] {
  const arms: Arm[] = [];
  let cur: TNode | null = ifNode;
  while (cur && cur.type === 'if_statement') {
    arms.push({
      condition: condText(cur.childForFieldName('condition')),
      body: cur.childForFieldName('consequence'),
      at: cur,
    });
    const alt: TNode | null = cur.childForFieldName('alternative');
    if (alt && alt.type !== 'if_statement') {
      arms.push({ condition: undefined, body: alt, at: alt });
    }
    cur = alt;
  }
  return arms;
}

/** `*Foo` → `Foo`, `*pkg.Foo` → `pkg.Foo`, `Foo[T]` → `Foo`; anything structural (slices, maps, funcs) → undefined. */
function typeName(t: TNode | null | undefined): string | undefined {
  if (!t) {
    return undefined;
  }
  switch (t.type) {
    case 'type_identifier':
      return t.text;
    case 'pointer_type':
      return typeName(t.namedChildren[0]);
    case 'qualified_type': {
      const name = t.childForFieldName('name')?.text;
      const pkg = t.childForFieldName('package')?.text;
      return name && pkg ? `${pkg}.${name}` : name;
    }
    case 'generic_type':
      return typeName(t.childForFieldName('type'));
    default:
      return undefined;
  }
}

/** Type of the first result of a function/method declaration. */
function firstResult(node: TNode): string | undefined {
  const r = node.childForFieldName('result');
  if (!r) {
    return undefined;
  }
  return r.type === 'parameter_list'
    ? typeName(r.namedChildren[0]?.childForFieldName('type'))
    : typeName(r);
}

/** Type of an initializer expression: `T{}`, `&T{}`, `new(T)`, `f(...)` (as `=f`), `x.(T)`. */
function exprType(e: TNode | null | undefined): string | undefined {
  if (!e) {
    return undefined;
  }
  switch (e.type) {
    case 'composite_literal':
      return typeName(e.childForFieldName('type'));
    case 'unary_expression':
      return exprType(e.childForFieldName('operand'));
    case 'type_assertion_expression':
      return typeName(e.childForFieldName('type'));
    case 'identifier':
      return `~${e.text}`; // same type as that variable
    case 'selector_expression': {
      // `x := h.deps.CA`: the type of the field chain, resolved later.
      return /^[\w.]+$/.test(e.text) ? `~${e.text}` : undefined;
    }
    case 'call_expression': {
      const fn = e.childForFieldName('function');
      if (fn?.type === 'identifier') {
        return fn.text === 'new'
          ? typeName(e.childForFieldName('arguments')?.namedChildren[0])
          : `=${fn.text}`;
      }
      if (fn?.type === 'selector_expression') {
        const op = fn.childForFieldName('operand');
        const field = fn.childForFieldName('field');
        return op?.type === 'identifier' && field ? `=${op.text}.${field.text}` : undefined;
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** Variables a node declares, with their types where they can be told. */
function describeBindings(node: TNode): { name: string; type: string }[] {
  const out: { name: string; type: string }[] = [];
  if (node.type === 'parameter_declaration') {
    const type = typeName(node.childForFieldName('type'));
    if (type) {
      for (const n of node.childrenForFieldName('name')) {
        out.push({ name: n.text, type });
      }
    }
    return out;
  }
  if (node.type === 'var_spec') {
    const names = node.childrenForFieldName('name');
    const declared = typeName(node.childForFieldName('type'));
    const values = node.childForFieldName('value')?.namedChildren ?? [];
    names.forEach((n, i) => {
      const t = declared ?? exprType(values[i]);
      if (t) {
        out.push({ name: n.text, type: t });
      }
    });
    return out;
  }
  // short_var_declaration / assignment_statement: `a, b := x, y` or `a, err := f()`
  const left = node.childForFieldName('left')?.namedChildren ?? [];
  const right = node.childForFieldName('right')?.namedChildren ?? [];
  left.forEach((l, i) => {
    if (l.type !== 'identifier') {
      return;
    }
    // `x, err := f()`: the first name takes f's first result.
    const t =
      right.length === 1 && left.length > 1
        ? i === 0
          ? exprType(right[0])
          : undefined
        : exprType(right[i]);
    if (t) {
      out.push({ name: l.text, type: t });
    }
  });
  return out;
}

/** Struct fields / interface method sets. */
function describeTypeDecl(node: TNode): TypeInfo | undefined {
  const name = node.childForFieldName('name')?.text;
  const body = node.childForFieldName('type');
  if (!name || !body) {
    return undefined;
  }
  if (body.type === 'struct_type') {
    const fields: Record<string, string> = {};
    const embeds: string[] = [];
    for (const f of body.namedChildren[0]?.namedChildren ?? []) {
      const t = typeName(f.childForFieldName('type'));
      const names = f.childrenForFieldName('name');
      if (!t) {
        continue;
      }
      if (names.length === 0) {
        embeds.push(t); // embedded: promotes its fields and methods
        fields[t.slice(t.lastIndexOf('.') + 1)] = t;
      }
      for (const n of names) {
        fields[n.text] = t;
      }
    }
    return { name, kind: 'struct', fields, embeds };
  }
  if (body.type === 'interface_type') {
    const methods: string[] = [];
    const embeds: string[] = [];
    for (const m of body.namedChildren) {
      if (m.type === 'method_elem') {
        const n = m.childForFieldName('name')?.text;
        if (n) {
          methods.push(n);
        }
      } else if (m.type === 'type_elem') {
        const t = typeName(m.namedChildren[0]);
        if (t) {
          embeds.push(t);
        }
      }
    }
    return { name, kind: 'interface', methods, embeds };
  }
  return undefined;
}

/** `*Foo[T]` → `Foo`. */
function receiverType(recv: TNode | null): { type?: string; name?: string } {
  const decl = recv?.namedChildren[0];
  if (!decl) {
    return {};
  }
  const t = decl.childForFieldName('type')?.text.replace(/^\*/, '').replace(/\[.*$/, '');
  return { type: t, name: decl.childForFieldName('name')?.text };
}

/** Name a `func` literal is bound to: `f := func(){}`, `var f = func(){}`. */
function boundName(lit: TNode): string | undefined {
  const list = lit.parent;
  const decl = list?.parent;
  if (!list || !decl) {
    return undefined;
  }
  let left: TNode | null = null;
  if (decl.type === 'short_var_declaration' || decl.type === 'assignment_statement') {
    left = decl.childForFieldName('left');
  } else if (decl.type === 'var_spec') {
    const idx = list.namedChildren.findIndex((c) => c.id === lit.id);
    const names = decl.childrenForFieldName('name');
    return names[idx]?.text;
  }
  if (!left || list.id === left.id) {
    return undefined;
  }
  const idx = list.namedChildren.findIndex((c) => c.id === lit.id);
  const target = left.namedChildren[idx] ?? (left.type === 'identifier' ? left : undefined);
  return target?.type === 'identifier' ? target.text : undefined;
}

function describeFunction(node: TNode): FunctionInfo | 'anonymous' | undefined {
  if (node.type === 'type_spec') {
    // A struct (or func type) is "called" by creating one: `Foo{}`, `&Foo{}`, `new(Foo)`, `var x Foo`.
    const name = node.childForFieldName('name')?.text;
    const kind = node.childForFieldName('type')?.type;
    return name && kind && kind !== 'interface_type' ? { name, kind: 'ctor' } : undefined;
  }
  if (node.type === 'func_literal') {
    const name = boundName(node);
    return name ? { name, kind: 'function' } : 'anonymous';
  }
  const name = node.childForFieldName('name')?.text;
  if (!name) {
    return undefined;
  }
  if (node.type === 'method_declaration') {
    const { type, name: selfName } = receiverType(node.childForFieldName('receiver'));
    return { name, kind: 'method', container: type, selfName, returns: firstResult(node) };
  }
  return { name, kind: 'function', returns: firstResult(node) };
}

/** `Foo`, `pkg.Foo`, `Foo[T]` as a type reference. */
function typeRef(t: TNode | null | undefined): CallInfo | undefined {
  if (!t) {
    return undefined;
  }
  if (t.type === 'type_identifier') {
    return { name: t.text, range: t };
  }
  if (t.type === 'qualified_type') {
    const name = t.childForFieldName('name');
    const pkg = t.childForFieldName('package');
    return name && pkg ? { name: name.text, receiver: pkg.text, range: t } : undefined;
  }
  return t.type === 'generic_type' ? typeRef(t.childForFieldName('type')) : undefined;
}

const NOT_FUNCS = new Set(['nil', 'true', 'false', 'iota', 'err', 'ctx', 'ok', 'wg', 'mu']);

/** `name` / `recv.name` operand that might be a function used as a value. */
function funcValue(n: TNode | null | undefined): CallInfo | undefined {
  if (!n) {
    return undefined;
  }
  if (n.type === 'literal_element') {
    return funcValue(n.namedChildren[0]);
  }
  if (n.type === 'identifier') {
    return n.text.length > 2 && !NOT_FUNCS.has(n.text) ? { name: n.text, range: n } : undefined;
  }
  if (n.type === 'selector_expression') {
    const op = n.childForFieldName('operand');
    const field = n.childForFieldName('field');
    return op && field && /^[\w.]+$/.test(op.text) ? { name: field.text, receiver: op.text, range: n } : undefined;
  }
  return undefined;
}

function describeRefs(node: TNode): CallInfo[] {
  const vals =
    node.type === 'keyed_element'
      ? node.namedChildren.slice(-1)
      : (node.childForFieldName('arguments')?.namedChildren ?? []);
  const out: CallInfo[] = [];
  for (const v of vals) {
    const r = funcValue(v);
    if (r) {
      out.push(r);
    }
  }
  return out;
}

function describeCall(node: TNode): CallInfo | undefined {
  if (node.type === 'composite_literal') {
    return typeRef(node.childForFieldName('type'));
  }
  if (node.type === 'var_spec') {
    // `var x Foo` creates a zero Foo; `var x = ...` is covered by its value.
    return node.childForFieldName('value') ? undefined : typeRef(node.childForFieldName('type'));
  }
  let fn = node.childForFieldName('function');
  if (fn?.type === 'identifier' && fn.text === 'new') {
    return typeRef(node.childForFieldName('arguments')?.namedChildren[0]);
  }
  // Explicit generic instantiation: `Map[int, string](xs)`.
  while (fn && (fn.type === 'index_expression' || fn.type === 'parenthesized_expression')) {
    fn = fn.childForFieldName('operand') ?? fn.namedChildren[0] ?? null;
  }
  if (!fn) {
    return undefined;
  }
  if (fn.type === 'identifier') {
    return { name: fn.text, range: fn };
  }
  if (fn.type === 'selector_expression') {
    const field = fn.childForFieldName('field');
    const operand = fn.childForFieldName('operand');
    if (field && operand) {
      return { name: field.text, receiver: operand.text, range: fn };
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
      if (field === 'alternative') {
        return [guard('else', negate(c), parent)];
      }
      return undefined;
    }
    case 'for_statement':
      return field === 'body'
        ? [guard('loop', headerBefore(env.source, parent, child), parent)]
        : undefined;
    case 'expression_case':
    case 'type_case':
    case 'communication_case': {
      // Case values are not guarded; only the statements that follow them.
      if (child.type !== 'statement_list') {
        return undefined;
      }
      const sw = parent.parent;
      const subject = sw?.childForFieldName('value')?.text ?? sw?.childForFieldName('alias')?.text;
      const vals = parent.childForFieldName('value') ?? parent.childForFieldName('communication');
      const valText = vals ? normalize(vals.text) : headerBefore(env.source, parent, child);
      const text =
        parent.type === 'expression_case' && subject ? `${subject} == ${valText}` : valText;
      return [guard('case', text, parent)];
    }
    case 'default_case':
      return child.type === 'statement_list' ? [guard('default', 'default', parent)] : undefined;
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

/** `import alias "path"` / `import "path"` (dot and blank imports are ignored). */
function describeImport(node: TNode): ImportBinding[] {
  const path = node.childForFieldName('path')?.text.slice(1, -1);
  if (!path) {
    return [];
  }
  const name = node.childForFieldName('name');
  if (name && name.type !== 'package_identifier') {
    return [];
  }
  return [{ kind: 'module', local: name?.text, source: path }];
}

/** Import path → files of the matching package directory (longest path suffix wins). */
function resolveModule(importer: string, source: string, files: FileLookup): string[] {
  const segs = source
    .split('/')
    .filter((s, i, a) => !(i > 0 && /^v\d+$/.test(s) && i === a.length - 1))
    .map((s) => s.replace(/\.v\d+$/, ''));
  for (let k = Math.min(segs.length, 4); k >= 1; k--) {
    const dirs = files.dirsEndingWith(`/${segs.slice(-k).join('/')}`);
    if (dirs.length) {
      return closest(
        importer,
        dirs.flatMap((d) => files.filesInDir(d)),
      );
    }
  }
  return [];
}

function packageOf(root: TNode): string | undefined {
  const clause = root.namedChildren.find((c) => c.type === 'package_clause');
  return clause?.namedChildren[0]?.text;
}

export const go: LanguageSpec = {
  id: 'go',
  extensions: { go: 'tree-sitter-go' },
  functionTypes: new Set([
    'function_declaration',
    'method_declaration',
    'func_literal',
    'type_spec',
  ]),
  callTypes: new Set(['call_expression', 'composite_literal', 'var_spec']),
  guardParents: new Set([
    'if_statement',
    'for_statement',
    'expression_case',
    'type_case',
    'communication_case',
    'default_case',
    'binary_expression',
  ]),
  blockTypes: new Set(['statement_list']),
  typeDeclTypes: new Set(['type_spec']),
  describeTypeDecl,
  bindingTypes: new Set([
    'parameter_declaration',
    'var_spec',
    'short_var_declaration',
    'assignment_statement',
  ]),
  describeBindings,
  importTypes: new Set(['import_spec']),
  describeImport,
  resolveModule,
  describeFunction,
  describeCall,
  refTypes: new Set(['call_expression', 'keyed_element']),
  describeRefs,
  childGuards,
  exitGuards,
  packageOf,
  // Go has no cross-package bare calls: `foo()` is always in the same package
  // (= directory); `pkg.Foo()` is the cross-package form.
  resolution: { scope: 'dir', bareCrossScope: false },
};
