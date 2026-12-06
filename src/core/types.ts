/**
 * Plain-data model shared by every layer. Nothing in here references a
 * tree-sitter node: analysis results must stay valid after the WASM tree is
 * freed, and must be cheap to keep in memory for a whole workspace.
 *
 * All line/column numbers are 0-based (tree-sitter / VS Code convention) and
 * columns are UTF-16 code units, i.e. directly usable as `vscode.Position`.
 */

/** Language identifier. Open-ended so new languages can be registered. */
export type LangId = string;

export type GuardKind =
  | 'if' // inside the `then` branch
  | 'else' // inside an else / else-if / elif arm (condition already negated)
  | 'loop' // inside a loop body
  | 'case' // inside a switch/match case
  | 'default' // inside the default arm
  | 'catch' // inside an exception handler
  | 'and' // right operand of `a && b` — only evaluated when `a` holds
  | 'or' // right operand of `a || b` — only evaluated when `a` fails
  | 'exit'; // an earlier `if (c) return` means we only get here when !c

/** One condition that must hold for execution to reach a point in the code. */
export interface Guard {
  /** Human-readable condition, already negated where the branch is negative. */
  text: string;
  kind: GuardKind;
  /** 0-based line of the construct that introduces the guard. */
  line: number;
}

export type FunctionKind = 'function' | 'method' | 'ctor' | 'module';

export interface FunctionDef {
  /** Globally unique: `<file>::<qualified>@<line>:<col>`. */
  key: string;
  /** Short name, e.g. `parse`. */
  name: string;
  /** Display name, e.g. `Parser.parse`. */
  qualified: string;
  kind: FunctionKind;
  /** Owning class / receiver type, when the function is a method. */
  container?: string;
  /** Names a call expression may use to refer to this function. */
  callNames: string[];
  file: string;
  lang: LangId;
  /** Package (Go) or module (py/js) name, used to match `pkg.Func()` calls. */
  pkg?: string;
  /** Enclosing named function, for lexically nested functions. */
  parentKey?: string;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  /** Receiver identifier inside the body (`self`, `this`, Go receiver var). */
  selfName?: string;
  /** Parameter list as written, without the outer parentheses (clipped). */
  params?: string;
  /** Type of the first result (Go), so `x := NewFoo()` gives `x` a type. */
  returns?: string;
  /** `export default` (JS/TS): what `import x from './mod'` refers to. */
  isDefault?: boolean;
}

export interface CallSite {
  /** Callee name as written (`foo` for `foo()`, `bar` for `a.bar()`). */
  name: string;
  /** Receiver text for member calls (`a.b` for `a.b.c()`), else undefined. */
  receiver?: string;
  /** True when the receiver is the caller's own self/this. */
  selfCall: boolean;
  /** Key of the function this call executes in. */
  callerKey: string;
  file: string;
  lang: LangId;
  /** Range of the callee expression (what editors should highlight). */
  line: number;
  col: number;
  endLine: number;
  endCol: number;
  /** Argument list as written, without the outer parentheses (clipped). */
  args?: string;
  /**
   * Declared type of the receiver's base variable when it is visible in the
   * enclosing code (`ca *CaService` → `CaService`); `=Name` means "whatever
   * `Name(...)` returns". `recvPath` are the field hops after the base.
   */
  recvType?: string;
  recvPath?: string[];
  /** Receiver base that is no local variable: maybe a package-level var of the same package. */
  recvGlobal?: string;
  /** A function mentioned as a value (`router.POST(p, h.Serve)`), not called here. */
  ref?: boolean;
  /** Everything that must hold to reach this call, outermost first. */
  guards: Guard[];
}

export type ImportKind =
  | 'named' // `import { a as b } from 'x'`, `from x import a as b`
  | 'default' // `import d from 'x'`
  | 'namespace' // `import * as n from 'x'`, `const n = require('x')`
  | 'module' // `import x.y as z`, Go `import alias "path"`
  | 'reexport' // `export { a as b } from 'x'`
  | 'star'; // `export * from 'x'`, `from x import *`

/** One name a file brings in (or re-exports) from another module. */
export interface ImportBinding {
  kind: ImportKind;
  /** Name bound in this file. Undefined: the module's own package name (Go). */
  local?: string;
  /** Original name in the source module (named / reexport). */
  imported?: string;
  /** Module specifier exactly as written (`../lib/x`, `.helpers`, `ex.com/a/b`). */
  source: string;
}

/** A declared struct or interface, for resolving `recv.field.Method()` calls. */
export interface TypeInfo {
  name: string;
  kind: 'struct' | 'interface';
  /** Struct fields → type name (only fields whose type is a plain named type). */
  fields?: Record<string, string>;
  /** Embedded types (promoted fields/methods). */
  embeds?: string[];
  /** Interface method names. */
  methods?: string[];
}

export interface FileIndex {
  file: string;
  lang: LangId;
  /** Package / module name of the file. */
  pkg?: string;
  imports: ImportBinding[];
  types: TypeInfo[];
  /** Package-level variables with a known type (visible to every file of the package). */
  globals?: Record<string, string>;
  functions: FunctionDef[];
  calls: CallSite[];
}

/** How sure we are that a call site really invokes the target. */
export type Confidence = 'exact' | 'likely' | 'ambiguous';

export interface CallEdge {
  site: CallSite;
  confidence: Confidence;
}

/** All calls from one caller function to one target, grouped. */
export interface CallerGroup {
  caller: FunctionDef;
  /** In source order. */
  edges: CallEdge[];
  /** Best confidence among the edges (one sure call makes the caller sure). */
  confidence: Confidence;
}
