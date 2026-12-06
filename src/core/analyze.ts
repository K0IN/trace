import type { TNode } from './engine';
import { listText } from './languages/common';
import type { LanguageSpec } from './languages/spec';
import type { CallSite, FileIndex, FunctionDef, Guard, ImportBinding, TypeInfo } from './types';

/**
 * One pass over a syntax tree → plain data (functions, call sites with their
 * full guard chains). The result holds no tree-sitter objects, so the caller
 * can free the WASM tree immediately.
 */

/** Basename without extension, used to label module-level code. */
function moduleLabel(file: string): string {
  const base = file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1);
  return base;
}

/**
 * Visit the named children of `node` together with the guards that hold
 * inside each. Shared by the file analyzer and by the cursor-line query so
 * both always agree on what "guarded by" means.
 */
function forEachGuardedChild(
  spec: LanguageSpec,
  source: string,
  node: TNode,
  base: Guard[],
  visit: (child: TNode, guards: Guard[]) => void,
): void {
  const count = node.childCount;
  if (count === 0) {
    return;
  }
  const env = { source };
  const guardsHere = spec.guardParents.has(node.type);
  const isBlock = spec.blockTypes.has(node.type);
  let carried: Guard[] | undefined;
  for (let i = 0; i < count; i++) {
    const child = node.child(i);
    if (!child || !child.isNamed) {
      continue;
    }
    let guards = base;
    if (guardsHere) {
      const added = spec.childGuards(env, node, child, node.fieldNameForChild(i));
      if (added && added.length > 0) {
        guards = guards.concat(added);
      }
    }
    if (carried) {
      guards = guards.concat(carried);
    }
    visit(child, guards);
    if (isBlock) {
      // `if (c) { …; return }` makes everything after it conditional on !c.
      const exits = spec.exitGuards(env, child);
      if (exits) {
        carried = carried ? carried.concat(exits) : exits;
      }
    }
  }
}

interface Scope {
  /** Variable → declared type, for this function; `parent` is the enclosing one. */
  types: Map<string, string>;
  parent: Scope | undefined;
  fnKey: string;
  qualified: string | undefined;
  selfName: string | undefined;
}

interface Frame {
  node: TNode;
  scope: Scope;
  guards: Guard[];
}

const NO_GUARDS: Guard[] = [];

export function analyzeFile(
  root: TNode,
  source: string,
  file: string,
  spec: LanguageSpec,
): FileIndex {
  const functions: FunctionDef[] = [];
  const calls: CallSite[] = [];
  const pkg = spec.packageOf(root, file);
  const moduleKey = `${file}::<module>`;

  const moduleScope: Scope = {
    types: new Map(),
    parent: undefined,
    fnKey: moduleKey,
    qualified: undefined,
    selfName: undefined,
  };
  const imports: ImportBinding[] = [];
  const types: TypeInfo[] = [];
  const pending: { site: CallSite; scope: Scope }[] = [];
  const classes: { name: string; node: TNode; isDefault: boolean }[] = [];
  const stack: Frame[] = [{ node: root, scope: moduleScope, guards: NO_GUARDS }];
  let moduleHasCalls = false;

  while (stack.length > 0) {
    const frame = stack.pop() as Frame;
    const node = frame.node;
    let scope = frame.scope;
    let guards = frame.guards;

    if (spec.functionTypes.has(node.type)) {
      const info = spec.describeFunction(node);
      if (info && info !== 'anonymous') {
        const nested = scope.fnKey !== moduleKey;
        const qualified = info.container
          ? `${info.container}.${info.name}`
          : nested && scope.qualified
            ? `${scope.qualified}.${info.name}`
            : info.name;
        const def: FunctionDef = {
          key: `${file}::${qualified}@${node.startPosition.row}:${node.startPosition.column}`,
          name: info.name,
          qualified,
          kind: info.kind,
          container: info.container,
          callNames: info.callNames ?? [info.name],
          file,
          lang: spec.id,
          pkg,
          parentKey: nested ? scope.fnKey : undefined,
          startLine: node.startPosition.row,
          startCol: node.startPosition.column,
          endLine: node.endPosition.row,
          endCol: node.endPosition.column,
          selfName: info.selfName ?? scope.selfName,
          params: listText(
            source,
            node.childForFieldName('parameters') ?? node.childForFieldName('parameter'),
          ),
          isDefault: spec.isDefaultExport?.(node) === true || undefined,
          returns: info.returns,
        };
        functions.push(def);
        // A real function is a hard boundary: conditions outside it say
        // nothing about when it runs.
        scope = {
          types: new Map(),
          parent: scope,
          fnKey: def.key,
          qualified,
          selfName: def.selfName,
        };
        guards = NO_GUARDS;
      }
    }

    if (spec.classTypes?.has(node.type)) {
      const name = spec.describeClass?.(node);
      if (name) {
        classes.push({ name, node, isDefault: spec.isDefaultExport?.(node) === true });
      }
    }

    if (spec.typeDeclTypes?.has(node.type)) {
      const t = spec.describeTypeDecl?.(node);
      if (t) {
        types.push(t);
      }
    }

    if (spec.bindingTypes?.has(node.type)) {
      for (const b of spec.describeBindings?.(node) ?? []) {
        scope.types.set(b.name, b.type);
      }
    }

    if (spec.importTypes?.has(node.type)) {
      const found = spec.describeImport?.(node);
      if (found?.length) {
        imports.push(...found);
      }
    }

    if (spec.callTypes.has(node.type)) {
      const call = spec.describeCall(node);
      if (call) {
        if (scope.fnKey === moduleKey) {
          moduleHasCalls = true;
        }
        const site: CallSite = {
          name: call.name,
          receiver: call.receiver,
          selfCall: call.receiver !== undefined && call.receiver === scope.selfName,
          callerKey: scope.fnKey,
          file,
          lang: spec.id,
          line: call.range.startPosition.row,
          col: call.range.startPosition.column,
          endLine: call.range.endPosition.row,
          endCol: call.range.endPosition.column,
          args: listText(source, node.childForFieldName('arguments')),
          guards,
        };
        calls.push(site);
        if (call.receiver !== undefined && !site.selfCall && /^[\w$.]+$/.test(call.receiver)) {
          pending.push({ site, scope });
        }
      }
    }

    if (spec.refTypes?.has(node.type)) {
      for (const r of spec.describeRefs?.(node) ?? []) {
        const site: CallSite = {
          name: r.name,
          receiver: r.receiver,
          selfCall: r.receiver !== undefined && r.receiver === scope.selfName,
          callerKey: scope.fnKey,
          file,
          lang: spec.id,
          line: r.range.startPosition.row,
          col: r.range.startPosition.column,
          endLine: r.range.endPosition.row,
          endCol: r.range.endPosition.column,
          ref: true,
          guards,
        };
        calls.push(site);
        if (r.receiver !== undefined && !site.selfCall && /^[\w$.]+$/.test(r.receiver)) {
          pending.push({ site, scope });
        }
      }
    }

    const s = scope;
    forEachGuardedChild(spec, source, node, guards, (child, g) => {
      // Leaves (identifiers, literals) hold no calls or functions.
      if (child.childCount > 0) {
        stack.push({ node: child, scope: s, guards: g });
      }
    });
  }

  // Receiver types: every declaration in a function is known only after the
  // whole function was walked, so resolve them at the end.
  const lookup = (scope: Scope, name: string): string | undefined => {
    for (let sc: Scope | undefined = scope; sc; sc = sc.parent) {
      const t = sc.types.get(name);
      if (t) {
        return t;
      }
    }
    return undefined;
  };
  // `x := y` / `x := a.b.c` store `~y` / `~a.b.c`; `x := s.get()` stores `=s.get`.
  const expand = (
    scope: Scope,
    base: string,
    path: string[],
    depth = 0,
  ): { type?: string; path: string[]; global?: string } => {
    const t = lookup(scope, base);
    if (t === undefined) {
      return { global: base, path };
    }
    if (depth > 5) {
      return { path };
    }
    if (t.startsWith('~')) {
      const [b, ...rest] = t.slice(1).split('.');
      return expand(scope, b, [...rest, ...path], depth + 1);
    }
    const method = /^=([\w$]+)\.([\w$]+)$/.exec(t);
    if (method) {
      const owner = expand(scope, method[1], [], depth + 1);
      if (owner.type && !owner.type.startsWith('=') && owner.path.length === 0) {
        return { type: `=%${owner.type}.${method[2]}`, path };
      }
    }
    return { type: t, path };
  };
  for (const { site, scope } of pending) {
    const [base, ...path] = (site.receiver as string).split('.');
    const r = expand(scope, base, path);
    if (r.type) {
      site.recvType = r.type;
    } else if (r.global && spec.describeBindings) {
      site.recvGlobal = r.global;
    } else {
      continue;
    }
    if (r.path.length) {
      site.recvPath = r.path;
    }
  }
  const globals: Record<string, string> = {};
  for (const [name, t] of moduleScope.types) {
    globals[name] = t;
  }

  // Implicit constructors for classes that declare none.
  for (const { name, node, isDefault } of classes) {
    const start = node.startPosition;
    const end = node.endPosition;
    const hasCtor = functions.some(
      (f) =>
        f.kind === 'ctor' &&
        f.container === name &&
        f.startLine >= start.row &&
        f.endLine <= end.row,
    );
    if (!hasCtor) {
      functions.push({
        key: `${file}::${name}@${start.row}:${start.column}`,
        name,
        qualified: name,
        kind: 'ctor',
        callNames: [name],
        file,
        lang: spec.id,
        pkg,
        startLine: start.row,
        startCol: start.column,
        endLine: end.row,
        endCol: end.column,
        params: '',
        isDefault: isDefault || undefined,
      });
    }
  }

  if (moduleHasCalls) {
    functions.push({
      key: moduleKey,
      name: moduleLabel(file),
      qualified: moduleLabel(file),
      kind: 'module',
      callNames: [],
      file,
      lang: spec.id,
      pkg,
      startLine: 0,
      startCol: 0,
      endLine: root.endPosition.row,
      endCol: root.endPosition.column,
    });
  }

  const byPosition = (a: { line: number; col: number }, b: { line: number; col: number }) =>
    a.line - b.line || a.col - b.col;
  calls.sort(byPosition);
  functions.sort((a, b) => a.startLine - b.startLine || a.startCol - b.startCol);
  return {
    file,
    lang: spec.id,
    pkg,
    imports,
    types,
    globals: Object.keys(globals).length ? globals : undefined,
    functions,
    calls,
  };
}

function contains(node: TNode, row: number, col: number): boolean {
  const s = node.startPosition;
  const e = node.endPosition;
  return (
    (row > s.row || (row === s.row && col >= s.column)) &&
    (row < e.row || (row === e.row && col < e.column))
  );
}

/**
 * Conditions that must hold for execution to reach (row, col), outermost
 * first, stopping at the enclosing function boundary.
 */
export function guardsAt(
  root: TNode,
  source: string,
  spec: LanguageSpec,
  row: number,
  col: number,
): Guard[] {
  let node = root;
  let guards: Guard[] = NO_GUARDS;
  for (;;) {
    let hit: { child: TNode; guards: Guard[] } | undefined;
    forEachGuardedChild(spec, source, node, guards, (child, g) => {
      if (!hit && contains(child, row, col)) {
        hit = { child, guards: g };
      }
    });
    if (!hit) {
      return guards;
    }
    node = hit.child;
    guards = hit.guards;
    if (spec.functionTypes.has(node.type)) {
      const info = spec.describeFunction(node);
      if (info && info !== 'anonymous') {
        guards = NO_GUARDS;
      }
    }
  }
}
