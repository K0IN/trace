import { getLanguage, type FileLookup } from './languages/spec';
import { dirname, lastSegment } from './languages/common';
import type {
  CallEdge,
  CallerGroup,
  CallSite,
  Confidence,
  FileIndex,
  FunctionDef,
  ImportBinding,
  TypeInfo,
} from './types';

interface Resolution {
  targets: FunctionDef[];
  /** Set when a single target was found by a strict, scoped rule. */
  exact: boolean;
}

const NONE: Resolution = { targets: [], exact: false };

/** All resolved edges for one call name, plus what the candidate cap dropped. */
interface NameResolution {
  byTarget: Map<FunctionDef, CallEdge[]>;
  dropped: DroppedCalls;
}

/** Calls that exist but could not be attributed (name shared by too many functions). */
export interface DroppedCalls {
  sites: number;
  /** Largest candidate set among the dropped calls. */
  candidates: number;
}

/**
 * A call that name-matching cannot narrow below this many candidates (think
 * `x.String()` or `x.Close()`) says nothing useful about who calls whom, and
 * linking it to every candidate floods the tree with false paths. Such calls
 * are left unresolved rather than guessed.
 */
export const MAX_CANDIDATES = 10;
const RANK: Record<Confidence, number> = { exact: 0, likely: 1, ambiguous: 2 };

const norm = (p: string): string => p.replace(/\\/g, '/');
const baseOf = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/** Follow at most this many re-export hops (`index.ts` → `a.ts` → `b.ts`). */
const MAX_EXPORT_HOPS = 4;

/** Stable summary of what a file exposes to others; body edits do not change it. */
function shapeKey(fi: FileIndex): string {
  return `${fi.functions.map((f) => `${f.qualified}|${f.kind}|${f.isDefault ? 1 : 0}|${f.returns ?? ''}`).join(',')}#${JSON.stringify(fi.imports)}#${JSON.stringify(fi.types)}#${JSON.stringify(fi.globals ?? {})}`;
}

/** Generated code, mocks, fakes and tests: real callers rarely mean these. */
const SYNTHETIC_DIR = /\/(mocks?|fakes?|stubs?|testdata|generated|__mocks__|testing)\//i;
const SYNTHETIC_FILE =
  /(^|\/)(mock_|fake_|stub_|zz_generated|conftest\.py$|test_[^/]*\.py$)|(_mock|_fake|_stub|_gen|_generated|_test|\.pb|\.gen|\.generated|\.test|\.spec|\.mock)\.[a-z]+$/i;
const SYNTHETIC_TYPE = /^(Mock|Fake|Stub)|(Mock|Fake|Stub)$/;

function isSynthetic(f: FunctionDef): boolean {
  const path = norm(f.file);
  return (
    SYNTHETIC_DIR.test(path) ||
    SYNTHETIC_FILE.test(path) ||
    (f.container !== undefined && SYNTHETIC_TYPE.test(f.container))
  );
}

/** When real and synthetic candidates mix, the real ones are what callers mean. */
function preferReal(targets: FunctionDef[]): FunctionDef[] {
  if (targets.length < 2) {
    return targets;
  }
  const real = targets.filter((f) => !isSynthetic(f));
  return real.length ? real : targets;
}

function dirOf(file: string): string {
  return file.slice(0, Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')));
}

function isMethodLike(f: FunctionDef): boolean {
  return f.kind === 'method' || f.kind === 'ctor';
}

function isFreeFunction(f: FunctionDef): boolean {
  return f.kind === 'function' || f.kind === 'ctor';
}

/**
 * Workspace-wide function/call-site index with on-demand caller lookup.
 *
 * There is deliberately no prebuilt graph: edges are resolved lazily from the
 * per-name call-site table, so updating one file is O(that file) and the
 * expensive part (resolution) only runs for functions the user actually
 * expands.
 */
export class CallIndex {
  private files = new Map<string, FileIndex>();
  private fnByKey = new Map<string, FunctionDef>();
  private fnsByCallName = new Map<string, FunctionDef[]>();
  private callsByName = new Map<string, CallSite[]>();
  /**
   * callName → (target → edges). Resolving every call site of a name costs
   * O(sites × candidates), so it is done once per name and reused by every
   * caller lookup until a file touching that name changes.
   */
  private edgeCache = new Map<string, NameResolution>();
  private byNameOnly = false;
  // --- file lookup for module resolution (forward-slash paths)
  private normToFile = new Map<string, string>();
  private dirFiles = new Map<string, string[]>();
  private byBase = new Map<string, string[]>();
  private dirByBase = new Map<string, Set<string>>();
  // --- import resolution caches; cleared whenever the set of files changes
  private moduleCache = new Map<string, string[]>();
  private importTables = new Map<string, Map<string, ImportBinding>>();
  private visibleCache = new Map<string, Set<string>>();
  private typeCache:
    | {
        byName: Map<string, { info: TypeInfo; file: string }[]>;
        methodsOf: Map<string, Set<string>>;
      }
    | undefined;
  private aliasCache:
    | { aliases: Map<string, Set<string>>; defaults: { file: string; b: ImportBinding }[] }
    | undefined;
  private readonly lookup: FileLookup = {
    has: (p) => this.normToFile.has(p),
    filesInDir: (d) => this.dirFiles.get(d) ?? [],
    filesEndingWith: (suffix) =>
      (this.byBase.get(baseOf(suffix)) ?? []).filter((p) => p.endsWith(suffix)),
    dirsEndingWith: (suffix) =>
      [...(this.dirByBase.get(baseOf(suffix)) ?? [])].filter((d) => d.endsWith(suffix)),
  };
  /** Bumped on every change; lets views detect stale trees. */
  version = 0;

  get fileCount(): number {
    return this.files.size;
  }

  stats(): { files: number; functions: number; calls: number } {
    let calls = 0;
    for (const sites of this.callsByName.values()) {
      calls += sites.length;
    }
    return { files: this.files.size, functions: this.fnByKey.size, calls };
  }

  /** Paths of every indexed file. */
  getFiles(): string[] {
    return [...this.files.keys()];
  }

  has(file: string): boolean {
    return this.files.has(file);
  }

  getFile(file: string): FileIndex | undefined {
    return this.files.get(file);
  }

  getFunction(key: string): FunctionDef | undefined {
    return this.fnByKey.get(key);
  }

  /** Insert or replace everything known about one file. */
  set(index: FileIndex): void {
    const previous = this.files.get(index.file);
    this.removeFile(index.file, false);
    this.files.set(index.file, index);
    this.track(index.file);
    // A change in what the file exposes (functions, imports) can re-route calls
    // from OTHER files, whatever name they use; a body-only edit cannot.
    if (!previous || shapeKey(previous) !== shapeKey(index)) {
      this.edgeCache.clear();
    }
    for (const fn of index.functions) {
      this.fnByKey.set(fn.key, fn);
      for (const name of fn.callNames) {
        const list = this.fnsByCallName.get(name);
        if (list) {
          list.push(fn);
        } else {
          this.fnsByCallName.set(name, [fn]);
        }
      }
    }
    for (const call of index.calls) {
      const list = this.callsByName.get(call.name);
      if (list) {
        list.push(call);
      } else {
        this.callsByName.set(call.name, [call]);
      }
    }
    this.invalidate(index);
    this.version++;
  }

  private track(file: string): void {
    const n = norm(file);
    const dir = dirname(n);
    this.normToFile.set(n, file);
    (this.dirFiles.get(dir) ?? this.dirFiles.set(dir, []).get(dir))?.push(n);
    (this.byBase.get(baseOf(n)) ?? this.byBase.set(baseOf(n), []).get(baseOf(n)))?.push(n);
    (
      this.dirByBase.get(baseOf(dir)) ?? this.dirByBase.set(baseOf(dir), new Set()).get(baseOf(dir))
    )?.add(dir);
    this.resetImportCaches();
  }

  private untrack(file: string): void {
    const n = norm(file);
    const dir = dirname(n);
    this.normToFile.delete(n);
    const inDir = (this.dirFiles.get(dir) ?? []).filter((f) => f !== n);
    if (inDir.length) {
      this.dirFiles.set(dir, inDir);
    } else {
      this.dirFiles.delete(dir);
      this.dirByBase.get(baseOf(dir))?.delete(dir);
    }
    const same = (this.byBase.get(baseOf(n)) ?? []).filter((f) => f !== n);
    if (same.length) {
      this.byBase.set(baseOf(n), same);
    } else {
      this.byBase.delete(baseOf(n));
    }
    this.resetImportCaches();
  }

  private resetImportCaches(): void {
    this.moduleCache.clear();
    this.importTables.clear();
    this.visibleCache.clear();
    this.aliasCache = undefined;
    this.typeCache = undefined;
  }

  /** Drop cached resolutions that a change to `file` can affect. */
  private invalidate(file: FileIndex): void {
    for (const fn of file.functions) {
      for (const n of fn.callNames) {
        this.edgeCache.delete(n);
      }
    }
    for (const call of file.calls) {
      this.edgeCache.delete(call.name);
    }
  }

  delete(file: string): void {
    this.removeFile(file, true);
  }

  private removeFile(file: string, clearCache: boolean): void {
    const old = this.files.get(file);
    if (!old) {
      return;
    }
    this.files.delete(file);
    this.untrack(file);
    if (clearCache) {
      this.edgeCache.clear(); // the file's exports and imports are gone
    }
    this.invalidate(old);
    const fnNames = new Set<string>();
    for (const fn of old.functions) {
      this.fnByKey.delete(fn.key);
      for (const n of fn.callNames) {
        fnNames.add(n);
      }
    }
    for (const n of fnNames) {
      const rest = (this.fnsByCallName.get(n) ?? []).filter((f) => f.file !== file);
      if (rest.length) {
        this.fnsByCallName.set(n, rest);
      } else {
        this.fnsByCallName.delete(n);
      }
    }
    const callNames = new Set(old.calls.map((c) => c.name));
    for (const n of callNames) {
      const rest = (this.callsByName.get(n) ?? []).filter((c) => c.file !== file);
      if (rest.length) {
        this.callsByName.set(n, rest);
      } else {
        this.callsByName.delete(n);
      }
    }
    this.version++;
  }

  /** Innermost real function containing the position (module code last). */
  functionAt(file: string, line: number, col = 0): FunctionDef | undefined {
    const fi = this.files.get(file);
    if (!fi) {
      return undefined;
    }
    let best: FunctionDef | undefined;
    for (const fn of fi.functions) {
      const afterStart = line > fn.startLine || (line === fn.startLine && col >= fn.startCol);
      const beforeEnd = line < fn.endLine || (line === fn.endLine && col <= fn.endCol);
      if (!afterStart || !beforeEnd) {
        continue;
      }
      // Functions are sorted by start, so a later match is more deeply nested;
      // the module pseudo-function only wins when nothing else matches.
      if (!best || best.kind === 'module' || fn.kind !== 'module') {
        best = fn;
      }
    }
    return best;
  }

  /** Call site whose callee expression covers the position. */
  callAt(file: string, line: number, col: number): CallSite | undefined {
    const fi = this.files.get(file);
    return fi?.calls.find(
      (c) =>
        (line > c.line || (line === c.line && col >= c.col)) &&
        (line < c.endLine || (line === c.endLine && col <= c.endCol)),
    );
  }

  /**
   * Functions a call site may invoke. With `capped` (the default) a call that
   * matches more than {@link MAX_CANDIDATES} functions resolves to nothing;
   * pass `capped: false` for navigation, where the user picks one.
   */
  resolve(site: CallSite, opts: { capped?: boolean } = {}): Resolution {
    const res = this.resolveUncapped(site);
    return opts.capped !== false && !this.byNameOnly && res.targets.length > MAX_CANDIDATES
      ? NONE
      : res;
  }

  /**
   * "Match by name": a call whose target cannot be pinned down counts for
   * every function of that name, however many there are (shown as ambiguous),
   * instead of being left unattributed.
   */
  get matchByName(): boolean {
    return this.byNameOnly;
  }

  set matchByName(value: boolean) {
    if (value !== this.byNameOnly) {
      this.byNameOnly = value;
      this.edgeCache.clear();
    }
  }

  private resolveUncapped(site: CallSite): Resolution {
    const res = this.resolveCore(site);
    if (res.targets.length < 2) {
      return res;
    }
    let targets = preferReal(res.targets);
    if (targets.length > MAX_CANDIDATES) {
      // Too many same-named functions to tell apart by name: keep those in
      // code the calling file can actually see (its own package, or one it imports).
      const seen = this.visibleDirs(site.file);
      const near = targets.filter((f) => seen.has(norm(dirOf(f.file))));
      if (near.length > 0) {
        targets = near;
      }
    }
    return { ...res, targets };
  }

  /** Directories whose code `file` can refer to: its own and every imported module's. */
  private visibleDirs(file: string): Set<string> {
    let dirs = this.visibleCache.get(file);
    if (!dirs) {
      dirs = new Set([norm(dirOf(file))]);
      for (const b of this.files.get(file)?.imports ?? []) {
        for (const f of this.moduleFiles(file, b.source)) {
          dirs.add(norm(dirOf(f)));
        }
      }
      this.visibleCache.set(file, dirs);
    }
    return dirs;
  }

  private resolveCore(site: CallSite): Resolution {
    const spec = getLanguage(site.lang);
    if (!spec) {
      return NONE;
    }
    // Imports are authoritative: they name the module a call comes from, even
    // under an alias, and prove a call into a library is not a local function.
    const viaImport = this.resolveViaImports(site);
    if (viaImport && !(this.byNameOnly && viaImport.targets.length === 0)) {
      return viaImport;
    }
    const named = this.fnsByCallName.get(site.name);
    if (!named) {
      return NONE;
    }
    const family = spec.family ?? spec.id;
    const sameFamily = (f: FunctionDef) => (getLanguage(f.lang)?.family ?? f.lang) === family;
    const scopeOf = (file: string) => (spec.resolution.scope === 'dir' ? dirOf(file) : file);
    const siteScope = scopeOf(site.file);
    const caller = this.fnByKey.get(site.callerKey);

    if (site.receiver === undefined) {
      // Bare call `foo()`: only free functions, and nested functions only
      // from code lexically inside their parent.
      const candidates = named.filter((f) => sameFamily(f) && isFreeFunction(f));
      // A nested function is only callable from inside its parent.
      const visible = (f: FunctionDef) => {
        if (f.parentKey === undefined) {
          return true;
        }
        for (let c = caller; c; c = c.parentKey ? this.fnByKey.get(c.parentKey) : undefined) {
          if (c.key === f.parentKey) {
            return true;
          }
        }
        return false;
      };
      const local = candidates.filter((f) => scopeOf(f.file) === siteScope && visible(f));
      if (local.length > 0) {
        return { targets: local, exact: local.length === 1 };
      }
      if (spec.resolution.bareCrossScope || this.byNameOnly) {
        const cross = candidates.filter((f) => f.parentKey === undefined);
        return cross.length ? { targets: cross, exact: false } : NONE;
      }
      return NONE;
    }

    // Member call `recv.foo()`.
    const typed = this.resolveByReceiverType(site);
    if (typed && !(this.byNameOnly && typed.targets.length === 0)) {
      return typed;
    }
    if (site.selfCall) {
      let container: string | undefined;
      for (
        let c = caller;
        c && !container;
        c = c.parentKey ? this.fnByKey.get(c.parentKey) : undefined
      ) {
        container = c.container;
      }
      if (container) {
        const own = named.filter(
          (f) =>
            sameFamily(f) &&
            isMethodLike(f) &&
            f.container === container &&
            scopeOf(f.file) === siteScope,
        );
        if (own.length > 0) {
          return { targets: own, exact: own.length === 1 };
        }
      }
    }
    const recv = lastSegment(site.receiver);
    const methods = named.filter((f) => sameFamily(f) && isMethodLike(f));
    // `textwrap.dedent()` / `pkg.Func()`: the receiver names the module.
    const qualified = named.filter(
      (f) =>
        sameFamily(f) &&
        isFreeFunction(f) &&
        f.parentKey === undefined &&
        f.pkg !== undefined &&
        f.pkg === recv,
    );
    if (qualified.length > 0) {
      return { targets: qualified, exact: qualified.length === 1 };
    }
    // `Foo.create()`: the receiver names the class (static / class method).
    const ofClass = methods.filter((f) => f.container === recv);
    if (ofClass.length > 0) {
      return { targets: ofClass, exact: ofClass.length === 1 };
    }
    if (methods.length) {
      return { targets: methods, exact: false };
    }
    if (this.byNameOnly) {
      // Fuzzy: whatever has that name (an unresolved `pkg.Func()` import, say).
      const any = named.filter((f) => sameFamily(f) && f.parentKey === undefined && f.kind !== 'module');
      return any.length ? { targets: any, exact: false } : NONE;
    }
    return NONE;
  }

  // ---------------------------------------------------------------- types

  private types(): NonNullable<CallIndex['typeCache']> {
    if (!this.typeCache) {
      const byName = new Map<string, { info: TypeInfo; file: string }[]>();
      for (const fi of this.files.values()) {
        for (const info of fi.types) {
          (byName.get(info.name) ?? byName.set(info.name, []).get(info.name))?.push({
            info,
            file: fi.file,
          });
        }
      }
      const methodsOf = new Map<string, Set<string>>();
      for (const f of this.fnByKey.values()) {
        if (f.kind === 'method' && f.container) {
          (
            methodsOf.get(f.container) ?? methodsOf.set(f.container, new Set()).get(f.container)
          )?.add(f.name);
        }
      }
      this.typeCache = { byName, methodsOf };
    }
    return this.typeCache;
  }

  /**
   * Of several same-named items keep those in the package `qualifier` names
   * (a real package name or an import alias), else those next to `fromFile`.
   */
  private pick<T extends { file: string }>(
    items: T[],
    qualifier: string | undefined,
    fromFile: string,
  ): T[] {
    if (items.length < 2) {
      return items;
    }
    if (qualifier) {
      const binding = this.importTable(fromFile).get(qualifier);
      const viaImport = binding ? new Set(this.moduleFiles(fromFile, binding.source)) : undefined;
      const hit = items.filter(
        (i) => viaImport?.has(i.file) || this.files.get(i.file)?.pkg === qualifier,
      );
      if (hit.length) {
        return hit;
      }
    }
    const here = dirOf(fromFile);
    const local = items.filter((i) => dirOf(i.file) === here);
    return local.length ? local : items;
  }

  private static split(type: string): { pkg?: string; name: string } {
    const i = type.lastIndexOf('.');
    return i < 0 ? { name: type } : { pkg: type.slice(0, i), name: type.slice(i + 1) };
  }

  /** The declaration of `type` (`Name` or `pkg.Name`) as seen from `fromFile`. */
  private declOf(type: string, fromFile: string): { info: TypeInfo; file: string } | undefined {
    const { pkg, name } = CallIndex.split(type);
    const all = this.types().byName.get(name);
    return all?.length ? this.pick(all, pkg, fromFile)[0] : undefined;
  }

  /** Type of `x := Ctor(...)`: the first result of the function `=Ctor` / `=pkg.Ctor` names. */
  private ctorType(
    site: CallSite,
    marker: string,
    fromFile = site.file,
  ): { type: string; from: string } | undefined {
    const ref = marker.slice(1);
    if (ref.startsWith('%')) {
      // `x := s.get()`: first result of method `get` of type `s`.
      const dot = ref.lastIndexOf('.');
      const { pkg, name } = CallIndex.split(ref.slice(1, dot));
      const ms = (this.fnsByCallName.get(ref.slice(dot + 1)) ?? []).filter(
        (f) => f.kind === 'method' && f.container === name && f.returns,
      );
      const m = this.pick(ms, pkg, fromFile)[0];
      return m?.returns ? { type: m.returns, from: m.file } : undefined;
    }
    const dot = ref.indexOf('.');
    const [pkg, name] = dot < 0 ? [undefined, ref] : [ref.slice(0, dot), ref.slice(dot + 1)];
    const fns = (this.fnsByCallName.get(name) ?? []).filter(
      (f) => f.returns && f.parentKey === undefined && (f.kind === 'function' || f.kind === 'ctor'),
    );
    const f = this.pick(fns, pkg, fromFile)[0];
    return f?.returns ? { type: f.returns, from: f.file } : undefined;
  }

  /** Type of a package-level variable declared in another file of the caller's package. */
  private globalType(site: CallSite): { type: string; from: string } | undefined {
    const name = site.recvGlobal as string;
    const dir = dirOf(norm(site.file));
    for (const n of this.dirFiles.get(dir) ?? []) {
      const file = this.normToFile.get(n);
      const t = file ? this.files.get(file)?.globals?.[name] : undefined;
      if (t && file) {
        return { type: t, from: file };
      }
    }
    return undefined;
  }

  /** Follow `recvPath` field hops from the base variable's type. */
  private receiverType(site: CallSite): { type: string; from: string } | undefined {
    let cur: { type: string; from: string } | undefined = site.recvType
      ? { type: site.recvType, from: site.file }
      : site.recvGlobal
        ? this.globalType(site)
        : undefined;
    if (cur?.type.startsWith('=')) {
      cur = this.ctorType(site, cur.type, cur.from);
    } else if (cur?.type.startsWith('~')) {
      cur = undefined;
    }
    for (const field of site.recvPath ?? []) {
      if (!cur) {
        return undefined;
      }
      cur = this.fieldType(cur.type, field, cur.from, 0);
    }
    return cur;
  }

  private fieldType(
    type: string,
    field: string,
    fromFile: string,
    depth: number,
  ): { type: string; from: string } | undefined {
    const decl = this.declOf(type, fromFile);
    if (!decl || decl.info.kind !== 'struct') {
      return undefined;
    }
    const direct = decl.info.fields?.[field];
    if (direct) {
      return { type: direct, from: decl.file };
    }
    if (depth >= 3) {
      return undefined;
    }
    for (const e of decl.info.embeds ?? []) {
      const t = this.fieldType(e, field, decl.file, depth + 1);
      if (t) {
        return t;
      }
    }
    return undefined;
  }

  /** Method names an interface requires, including embedded interfaces. */
  private interfaceMethods(name: string, fromFile: string, depth = 0): Set<string> {
    const out = new Set<string>();
    const decl = this.declOf(name, fromFile);
    if (!decl || decl.info.kind !== 'interface') {
      return out;
    }
    for (const m of decl.info.methods ?? []) {
      out.add(m);
    }
    if (depth < 3) {
      for (const e of decl.info.embeds ?? []) {
        for (const m of this.interfaceMethods(e, decl.file, depth + 1)) {
          out.add(m);
        }
      }
    }
    return out;
  }

  /** Methods named `method` that a value of static type `type` can run. */
  private methodsOfType(type: string, method: string, fromFile: string, depth = 0): FunctionDef[] {
    const { pkg, name } = CallIndex.split(type);
    const named = (this.fnsByCallName.get(method) ?? []).filter((f) => f.kind === 'method');
    const direct = this.pick(
      named.filter((f) => f.container === name),
      pkg,
      fromFile,
    );
    if (direct.length) {
      return direct;
    }
    const decl = this.declOf(type, fromFile);
    if (decl?.info.kind === 'interface') {
      // A call through an interface may reach any type that implements it.
      const need = this.interfaceMethods(type, fromFile);
      if (!need.has(method)) {
        return [];
      }
      const { methodsOf } = this.types();
      return named.filter((f) => {
        const have = methodsOf.get(f.container ?? '');
        return have !== undefined && [...need].every((m) => have.has(m));
      });
    }
    if (decl?.info.kind === 'struct' && depth < 3) {
      for (const e of decl.info.embeds ?? []) {
        const promoted = this.methodsOfType(e, method, decl.file, depth + 1);
        if (promoted.length) {
          return promoted;
        }
      }
    }
    return [];
  }

  /**
   * `recv.method()` where the receiver's declared type is visible in the
   * enclosing code. Undefined when the type is unknown.
   */
  private resolveByReceiverType(site: CallSite): Resolution | undefined {
    if (!site.recvType && !site.recvGlobal) {
      return undefined;
    }
    const resolved = this.receiverType(site);
    if (!resolved) {
      return undefined;
    }
    const found = preferReal(this.methodsOfType(resolved.type, site.name, resolved.from));
    if (found.length) {
      return { targets: found, exact: found.length === 1 };
    }
    // A type that is not declared anywhere in the workspace is a library type
    // (`context.Context`, `*http.Client`): its methods are not ours.
    // A workspace type without that method: the inferred type may be wrong
    // (shadowed name) — let the name rules have a go.
    const bare = CallIndex.split(resolved.type).name;
    return this.declOf(resolved.type, resolved.from) || this.types().methodsOf.has(bare)
      ? undefined
      : NONE;
  }

  // ------------------------------------------------------------- imports

  /** Indexed files a module specifier refers to when imported from `importer`. */
  private moduleFiles(importer: string, source: string): string[] {
    const key = `${importer}\0${source}`;
    const cached = this.moduleCache.get(key);
    if (cached) {
      return cached;
    }
    const lang = this.files.get(importer)?.lang;
    const spec = lang ? getLanguage(lang) : undefined;
    const found = (spec?.resolveModule?.(norm(importer), source, this.lookup) ?? [])
      .map((p) => this.normToFile.get(p))
      .filter((f): f is string => f !== undefined);
    this.moduleCache.set(key, found);
    return found;
  }

  /** local name → import binding, for one file (Go package names resolved lazily). */
  private importTable(file: string): Map<string, ImportBinding> {
    let table = this.importTables.get(file);
    if (table) {
      return table;
    }
    table = new Map();
    for (const b of this.files.get(file)?.imports ?? []) {
      let local = b.local;
      if (!local && b.kind === 'module') {
        // Go: the name is the imported package's own `package` clause.
        const files = this.moduleFiles(file, b.source);
        local =
          files.map((f) => this.files.get(f)?.pkg).find((p) => p !== undefined) ??
          lastSegment(b.source).replace(/\.v\d+$/, '');
      }
      if (local && b.kind !== 'reexport' && b.kind !== 'star') {
        table.set(local, { ...b, local });
      }
    }
    this.importTables.set(file, table);
    return table;
  }

  /**
   * Top-level functions/classes named `name` exported by `files`, following
   * `export … from`, `export *` and re-imported names (barrel files,
   * Python `__init__.py`).
   */
  private findExport(
    files: readonly string[],
    name: string,
    depth = 0,
    seen = new Set<string>(),
  ): FunctionDef[] {
    const out: FunctionDef[] = [];
    for (const file of files) {
      if (seen.has(`${file}\0${name}`)) {
        continue;
      }
      seen.add(`${file}\0${name}`);
      const fi = this.files.get(file);
      if (!fi) {
        continue;
      }
      const direct = fi.functions.filter(
        (f) => f.parentKey === undefined && isFreeFunction(f) && f.callNames.includes(name),
      );
      if (direct.length) {
        out.push(...direct);
        continue;
      }
      if (depth >= MAX_EXPORT_HOPS) {
        continue;
      }
      for (const b of fi.imports) {
        if ((b.kind === 'reexport' || b.kind === 'named') && b.local === name && b.imported) {
          out.push(
            ...this.findExport(this.moduleFiles(file, b.source), b.imported, depth + 1, seen),
          );
        } else if (b.kind === 'star') {
          out.push(...this.findExport(this.moduleFiles(file, b.source), name, depth + 1, seen));
        }
      }
    }
    return [...new Set(out)];
  }

  /** What `import x from './mod'` refers to: the `export default`, else a function named `x`. */
  private findDefault(files: readonly string[], local: string): FunctionDef[] {
    const defaults = files.flatMap((f) =>
      (this.files.get(f)?.functions ?? []).filter((fn) => fn.isDefault),
    );
    return defaults.length ? defaults : this.findExport(files, local);
  }

  private strict(targets: FunctionDef[]): Resolution {
    return targets.length ? { targets, exact: targets.length === 1 } : NONE;
  }

  /**
   * Resolve a call through the importing file's own imports.
   * Returns undefined when imports say nothing about this call (fall back to
   * scope/name rules) and NONE when they prove it leaves the workspace.
   */
  private resolveViaImports(site: CallSite): Resolution | undefined {
    const table = this.importTable(site.file);
    if (table.size === 0) {
      return undefined;
    }
    const spec = getLanguage(site.lang);
    if (site.receiver === undefined) {
      const b = table.get(site.name);
      if (!b || (b.kind !== 'named' && b.kind !== 'default')) {
        return undefined;
      }
      const files = this.moduleFiles(site.file, b.source);
      return this.strict(
        b.kind === 'default'
          ? this.findDefault(files, b.local as string)
          : this.findExport(files, b.imported as string),
      );
    }

    const root = site.receiver.split('.')[0];
    const b = table.get(root);
    if (!b) {
      return undefined;
    }
    if (b.kind === 'namespace' || b.kind === 'module') {
      // `ns.fn()`, or Python's dotted `pkg.mod.fn()` after `import pkg.mod`.
      const source =
        site.receiver === root ? b.source : b.kind === 'module' ? site.receiver : undefined;
      const files = source ? this.moduleFiles(site.file, source) : [];
      return this.strict(this.findExport(files, site.name));
    }
    if (site.receiver !== root) {
      return undefined; // `imported.thing.fn()` — needs types
    }
    // A named/default import used as a receiver: class statics, a submodule
    // alias (`from . import util as u; u.fn()`), or an exported object.
    const files = this.moduleFiles(site.file, b.source);
    const cname = (b.kind === 'named' ? b.imported : b.local) as string;
    const defs = files.length
      ? b.kind === 'default'
        ? this.findDefault(files, cname)
        : this.findExport(files, cname)
      : [];
    const defFiles = defs.length ? [...new Set(defs.map((d) => d.file))] : files;
    const statics = defFiles
      .flatMap((f) => this.files.get(f)?.functions ?? [])
      .filter(
        (f) => f.kind === 'method' && f.container === cname && f.callNames.includes(site.name),
      );
    if (statics.length) {
      return this.strict(statics);
    }
    if (b.kind === 'named' && b.imported && spec?.submoduleSource) {
      const sub = spec.submoduleSource(b.source, b.imported);
      const subFiles = sub ? this.moduleFiles(site.file, sub) : [];
      if (subFiles.length) {
        return this.strict(this.findExport(subFiles, site.name));
      }
    }
    // Imported from a library: not a local function, whatever the name.
    return files.length ? undefined : NONE;
  }

  /** Names a call to `target` may be written with: its own plus import aliases. */
  private namesFor(target: FunctionDef): Set<string> {
    const names = new Set(target.callNames);
    if (!this.aliasCache) {
      const aliases = new Map<string, Set<string>>();
      const defaults: { file: string; b: ImportBinding }[] = [];
      for (const fi of this.files.values()) {
        for (const b of fi.imports) {
          if (
            (b.kind === 'named' || b.kind === 'reexport') &&
            b.imported &&
            b.local &&
            b.local !== b.imported
          ) {
            (aliases.get(b.imported) ?? aliases.set(b.imported, new Set()).get(b.imported))?.add(
              b.local,
            );
          } else if (b.kind === 'default' && b.local) {
            defaults.push({ file: fi.file, b });
          }
        }
      }
      this.aliasCache = { aliases, defaults };
    }
    for (const n of target.callNames) {
      for (const alias of this.aliasCache.aliases.get(n) ?? []) {
        names.add(alias);
      }
    }
    if (target.isDefault) {
      for (const { file, b } of this.aliasCache.defaults) {
        if (b.local && this.moduleFiles(file, b.source).includes(target.file)) {
          names.add(b.local);
        }
      }
    }
    return names;
  }

  /** Resolve every call site named `name` once → edges per target. */
  private resolveName(name: string): NameResolution {
    const cached = this.edgeCache.get(name);
    if (cached) {
      return cached;
    }
    const byTarget = new Map<FunctionDef, CallEdge[]>();
    const dropped: DroppedCalls = { sites: 0, candidates: 0 };
    for (const site of this.callsByName.get(name) ?? []) {
      if (site.ref && !this.byNameOnly) {
        continue; // a function used as a value only counts as a call in fuzzy mode
      }
      const res = this.resolveUncapped(site);
      if (res.targets.length > MAX_CANDIDATES && !this.byNameOnly) {
        dropped.sites++;
        dropped.candidates = Math.max(dropped.candidates, res.targets.length);
        continue;
      }
      const confidence: Confidence =
        res.targets.length > 1 ? 'ambiguous' : res.exact ? 'exact' : 'likely';
      for (const target of res.targets) {
        const list = byTarget.get(target);
        if (list) {
          list.push({ site, confidence });
        } else {
          byTarget.set(target, [{ site, confidence }]);
        }
      }
    }
    const resolved = { byTarget, dropped };
    this.edgeCache.set(name, resolved);
    return resolved;
  }

  /**
   * Calls to `target`'s name that were left unattributed because too many
   * functions share it (so "no callers" would otherwise be misleading).
   */
  droppedCalls(target: FunctionDef): DroppedCalls | undefined {
    let sites = 0;
    let candidates = 0;
    for (const name of target.callNames) {
      const d = this.resolveName(name).dropped;
      sites += d.sites;
      candidates = Math.max(candidates, d.candidates);
    }
    return sites > 0 ? { sites, candidates } : undefined;
  }

  /**
   * Drop function-as-value mentions (`ref` sites) whose name matches no
   * indexed function. Most are variables passed as arguments; keeping them
   * would cost ~40% more call sites. Call after a bulk index.
   */
  pruneRefs(): void {
    for (const [name, list] of this.callsByName) {
      if (this.fnsByCallName.has(name) || !list.some((c) => c.ref)) {
        continue;
      }
      const keep = list.filter((c) => !c.ref);
      if (keep.length) {
        this.callsByName.set(name, keep);
      } else {
        this.callsByName.delete(name);
      }
    }
    for (const fi of this.files.values()) {
      if (fi.calls.some((c) => c.ref && !this.fnsByCallName.has(c.name))) {
        fi.calls = fi.calls.filter((c) => !c.ref || this.fnsByCallName.has(c.name));
      }
    }
  }

  /** Every call that may invoke `target`, grouped by calling function. */
  callersOf(target: FunctionDef): CallerGroup[] {
    const groups = new Map<string, CallerGroup>();
    const seen = new Set<CallSite>();
    for (const name of this.namesFor(target)) {
      for (const edge of this.resolveName(name).byTarget.get(target) ?? []) {
        if (seen.has(edge.site)) {
          continue;
        }
        seen.add(edge.site);
        const caller = this.fnByKey.get(edge.site.callerKey);
        if (!caller) {
          continue;
        }
        const group = groups.get(caller.key);
        if (group) {
          group.edges.push(edge);
          if (RANK[edge.confidence] < RANK[group.confidence]) {
            group.confidence = edge.confidence;
          }
        } else {
          groups.set(caller.key, { caller, edges: [edge], confidence: edge.confidence });
        }
      }
    }
    const out = [...groups.values()];
    for (const g of out) {
      g.edges.sort((a, b) => a.site.line - b.site.line || a.site.col - b.site.col);
    }
    out.sort(
      (a, b) =>
        RANK[a.confidence] - RANK[b.confidence] ||
        a.caller.file.localeCompare(b.caller.file) ||
        a.caller.startLine - b.caller.startLine,
    );
    return out;
  }

  /** Number of distinct callers — cheap enough to compute per visible row. */
  callerCount(target: FunctionDef): number {
    return this.callersOf(target).length;
  }
}
