import type { TNode } from '../engine';
import type { FunctionKind, Guard, ImportBinding, LangId, TypeInfo } from '../types';

/**
 * Everything the analyzer needs to know about a language.
 *
 * Supporting a new language means writing one `LanguageSpec` (see python.ts
 * for a compact example), shipping its tree-sitter `.wasm`, and calling
 * `registerLanguage`. The analyzer, call index, view and extension contain no
 * per-language code.
 */
export interface LanguageSpec {
  id: LangId;
  /** Languages sharing a family can call each other (JS ↔ TS). Defaults to `id`. */
  family?: string;
  /** File extension (no dot) → grammar wasm basename (no `.wasm`). */
  extensions: Readonly<Record<string, string>>;

  /** Node types that may be function definitions. */
  functionTypes: ReadonlySet<string>;
  /**
   * Node types that declare a class. A class with no explicit constructor
   * still gets an implicit one, so `new Foo()` / `Foo()` resolve to it and the
   * cursor on the class traces its instantiations.
   */
  classTypes?: ReadonlySet<string>;
  describeClass?(node: TNode): string | undefined;
  /** Struct / interface declarations (see `describeTypeDecl`). */
  typeDeclTypes?: ReadonlySet<string>;
  describeTypeDecl?(node: TNode): TypeInfo | undefined;
  /** Nodes that bind a variable to a type (parameters, `var`, `:=`). */
  bindingTypes?: ReadonlySet<string>;
  describeBindings?(node: TNode): { name: string; type: string }[];
  /** Node types that may be imports (see `describeImport`). */
  importTypes?: ReadonlySet<string>;
  describeImport?(node: TNode): ImportBinding[];
  /**
   * Indexed files a module specifier refers to, as seen from `importer`.
   * Empty means "not in the workspace" (a library): such calls are not guessed.
   * All paths use forward slashes.
   */
  resolveModule?(importer: string, source: string, files: FileLookup): string[];
  /** Specifier of the submodule `name` of module `source` (`from . import x`). */
  submoduleSource?(source: string, name: string): string | undefined;
  /** True when `node` is an `export default` declaration. */
  isDefaultExport?(node: TNode): boolean;
  /** Node types that may be call expressions. */
  callTypes: ReadonlySet<string>;
  /** Node types whose children can introduce guards (cheap pre-filter). */
  guardParents: ReadonlySet<string>;
  /** Statement-list node types, scanned for `if (c) return` early exits. */
  blockTypes: ReadonlySet<string>;

  /**
   * Describe a function-like node. Return `undefined` when it is not one,
   * `'anonymous'` for an unnamed callback (its calls are attributed to the
   * enclosing function, which is what a reader expects of `xs.map(x => f(x))`).
   */
  describeFunction(node: TNode): FunctionInfo | 'anonymous' | undefined;

  /** Node types that may mention functions as values (arguments, struct/object values). */
  refTypes?: ReadonlySet<string>;
  /** Function-valued mentions in a `refTypes` node (callbacks, handler registrations). */
  describeRefs?(node: TNode): CallInfo[];

  /** Describe a call expression; `undefined` when the callee is not nameable. */
  describeCall(node: TNode): CallInfo | undefined;

  /**
   * Guards that hold inside `child` of `parent`. `field` is the field name of
   * `child` in `parent`, when it has one. Return an empty array / undefined
   * when the step adds no condition. Must NOT guard the condition expression
   * itself: a call inside `if (f())` runs before the test.
   */
  childGuards(
    env: GuardEnv,
    parent: TNode,
    child: TNode,
    field: string | null,
  ): Guard[] | undefined;

  /**
   * If `stmt` is `if (c) { …; return }` (or similar), the condition that
   * holds for every statement AFTER it in the same block.
   */
  exitGuards(env: GuardEnv, stmt: TNode): Guard[] | undefined;

  /** Package/module name of a file, for matching `pkg.Func()` calls. */
  packageOf(root: TNode, file: string): string | undefined;

  resolution: ResolutionPolicy;
}

/** Read-only view of the indexed files, for module resolution. Forward-slash paths. */
export interface FileLookup {
  has(path: string): boolean;
  filesInDir(dir: string): readonly string[];
  filesEndingWith(suffix: string): readonly string[];
  dirsEndingWith(suffix: string): readonly string[];
}

export interface GuardEnv {
  source: string;
}

export interface FunctionInfo {
  name: string;
  kind: Exclude<FunctionKind, 'module'>;
  container?: string;
  /** Receiver identifier valid inside the body (`self`, `this`, …). */
  selfName?: string;
  /** Extra names calls use for this function (constructors → class name). */
  callNames?: string[];
  /** Type of the first result, when declared. */
  returns?: string;
}

export interface CallInfo {
  name: string;
  receiver?: string;
  /** Node whose range is highlighted for this call. */
  range: TNode;
}

export interface ResolutionPolicy {
  /**
   * Scope in which a bare `foo()` is looked up first and, for languages
   * without cross-scope bare calls, exclusively: `file` or the file's
   * directory (`dir`, i.e. the Go package).
   */
  scope: 'file' | 'dir';
  /** May a bare call reach functions outside `scope` (imports)? */
  bareCrossScope: boolean;
}

const specs = new Map<LangId, LanguageSpec>();
const byExtension = new Map<string, LanguageSpec>();

export function registerLanguage(spec: LanguageSpec): void {
  specs.set(spec.id, spec);
  for (const ext of Object.keys(spec.extensions)) {
    byExtension.set(ext.toLowerCase(), spec);
  }
}

export function getLanguage(id: LangId): LanguageSpec | undefined {
  return specs.get(id);
}

export function allLanguages(): LanguageSpec[] {
  return [...specs.values()];
}

/** Spec + grammar for a file path, or undefined when unsupported. */
export function languageForPath(path: string): { spec: LanguageSpec; grammar: string } | undefined {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    return undefined;
  }
  // Declaration files carry no bodies and therefore no calls.
  if (base.endsWith('.d.ts') || base.endsWith('.d.mts') || base.endsWith('.d.cts')) {
    return undefined;
  }
  const ext = base.slice(dot + 1).toLowerCase();
  const spec = byExtension.get(ext);
  return spec
    ? { spec, grammar: spec.extensions[ext] ?? spec.extensions[ext.toLowerCase()] }
    : undefined;
}

/** Glob-style extension list (`ts,tsx,py,…`) of every registered language. */
export function supportedExtensions(): string[] {
  return [...byExtension.keys()];
}
