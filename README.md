# trace — every call path to a function

Put the cursor in a function (or on a line, or on a call) and see **all** the ways it can be reached:
callers, their callers, and so on, as a tree — with the **line of every call** and **every condition that
must hold** to reach it. Python, Go, TypeScript, JavaScript. Pure WASM tree-sitter: no native binaries, no
language server needed, works in VS Code, Cursor, VSCodium, Theia.

```
processOrder    orders/service.ts:42                              3 callers
 ▾ handleRequest   server/http.ts                                 1 caller
     L88   if  req.method === "POST"  ∧  unless exit  !cfg.dryRun
   ▸ router        server/router.ts                               entry point
 ▾ retryLoop       jobs/retry.ts                                  2 calls
     L31   loop  for (const job of queue)  ∧  if  job.attempts < 3
     L57   else  !(job.ok)
 ▸ main            cmd/main.go                                    ~ inferred
     L12   always
```

## Using it

| Command | Key | |
| --- | --- | --- |
| **Trace: Show Callers** | `Ctrl+Alt+T` / `Cmd+Alt+T` | Callers of the function at the cursor. Cursor **on a call** → callers of what it calls. Cursor on a **line** → also shows the conditions needed to reach that line. |
| Trace: Clear | | |
| Trace: Re-index Workspace | | Also available from the status bar item. |

In the **Trace** side panel:

- **▸ / ▾** expands a caller to *its* callers. Nothing is computed until you expand, so hub functions with
  thousands of transitive callers stay instant. **Expand all** opens up to 600 nodes at once.
- Each caller lists **every call site** (`L42`), grouped when one function calls the target several times.
  Click a line to jump to that exact call; click a condition chip to jump to the `if`/loop that introduces it.
- Condition chips are the **full chain**, outermost first, ANDed together: `if`, `else`/`elif` (negated for you:
  `err != nil` → `err == nil`), loops, `switch`/`match` cases, `catch`, `a && b` / `a || b` short-circuits, ternaries,
  and **early exits** (`if (x) return;` makes everything after it conditional on `!x`).
- Every function shows its **parameters** (`helper(i)`) and every call site the **arguments** actually passed
  (`helper(-x)`).
- **Graph** (toolbar button or *Trace: Show Call Graph*) opens the same trace as a node-link graph in an editor tab.
  Functions reached by several paths appear once; arrows point caller → callee; `×N` marks several calls; dashed =
  ambiguous; hover an arrow for the lines and conditions; click a node/arrow to jump; double-click a node to trace it.
  Two auto-layouts: **By path** (columns by number of hops, callers left, target right, rows ordered to limit
  crossings) and **Shortest links** (spring layout minimizing total connection length; the toolbar shows both lengths).
  Scroll to zoom, drag to pan, **Fit** for the overview. Up to 120 functions / 10 hops, then it says it is truncated.
- **⌖** re-roots the tree on that function (walk up the chain). **↺ recursive** marks cycles (not expanded).
- Call sites of the traced function are highlighted in open editors, with the conditions on hover.

## How calls are resolved (and where it can be wrong)

There is no type checker, so resolution is by name plus scope rules. Each caller carries a confidence:

| Badge | Meaning |
| --- | --- |
| *(none)* | Strict match: same-file / same-package bare call, `self.`/`this.` call within the same class, or `module.func()` / `Class.method()` naming the target. |
| `~ inferred` | Exactly one function in the workspace has that name, but it was not provable from scope (e.g. `obj.run()`). |
| `? ambiguous` | 2–10 candidates share the name and the call cannot be narrowed. Shown dimmed; the **hide ambiguous** toggle removes them. |

Rules, in order:

1. **Imports win.** Each file's imports are followed to the files they name: aliases (`import { a as b }`,
   `from .x import y as z`, `import u "…/util"`), namespaces (`import * as F`, `import pkg.mod as m`), default imports,
   `require`, relative and package-path imports, and re-exports (`export * from`, `__init__.py`, barrel files).
   A call through an import is exact. A call into something imported from a **library** (`axios.get()`,
   `fmt.Println()`, `os.path.join()`) is never mistaken for a same-named local function.
2. **Receiver types (Go).** When the receiver's declared type is visible, the call goes to that type's method:
   parameters and receivers (`c *ca.CaService`), `var c T`, `c := &T{}` / `new(T)` / `NewT()` (via `NewT`'s result
   type), struct fields (`h.svc.Issue()`), embedded structs (promoted methods) and interfaces (to the types that
   implement them). Mocks, fakes, generated code and tests are demoted when a real implementation exists. A type that
   is not declared in the workspace (`context.Context`) is a library type, so its methods are not attributed to
   same-named local ones. This is what makes a method name shared by dozens of types traceable.
3. Otherwise: bare calls resolve to functions only (never methods), preferring the same file, and for Go the same
   package directory. Member calls resolve to methods; `self.`/`this.` calls stay inside their class;
   `Class.method()` and `module.func()` name their target. Nested functions are only visible inside their parent.
4. **Classes and structs are traceable:** `new Foo()`, `Foo()` (Python), `Foo{}`, `&Foo{}`, `new(Foo)` and
   `var x Foo` (Go) count as calls to `Foo`, with or without an explicit constructor; put the cursor in the class
   body to trace its instantiations.
5. A call whose name matches **more than 10** methods (`x.Close()`) is left unresolved instead of guessed, and the
   panel says how many such calls were not attributed. Tick **match by name** (or set `trace.matchByName`) to count them for every same-named function anyway.

Known limits: types are inferred only from local declarations and are implemented for Go; in TypeScript and Python
`user.save()` on an instance is matched by method name only (badged *inferred* / *ambiguous*), as is any Go receiver
whose type is not declared nearby (e.g. the result of another call); callbacks passed as values (`.then(handler)`,
`Thread(target=f)`) and dynamic dispatch are not call sites; decorators and JSX components are not treated as calls;
tsconfig `paths` aliases are matched by path suffix. Anonymous callbacks (`xs.map(x => f(x))`) are attributed to the
enclosing function.

Measured against ground truth on real code: all 419 package-qualified `strings.TrimSpace(` call sites in the Go
standard library were found (the one grep "miss" is a commented-out line); every `textwrap.dedent` caller in the
Python stdlib and both `getWorkspaces` callers in npm's JS source were found, with the guards matching the source.

## Performance

Parse + analysis ≈ 2 ms per file, in the background, yielding to the editor every ~12 ms. Measured here:
Go stdlib (6,827 files, 92k functions, 667k call sites) indexes in ~30 s using ~330 MB; Python stdlib
(596 files) in ~3 s. Expanding a node is a cached lookup (p50 < 0.1 ms, worst cold ≈ 70 ms). Edits are re-parsed
per file (debounced), so the tree stays correct for unsaved changes. Files over 1 MB and minified bundles are skipped.

`npm run bench -- <dir>` reproduces these numbers; `node scripts/trace-cli.mjs <dir> <function> [file-suffix] [depth]`
prints the same trace as text.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `trace.exclude` | node_modules, .git, dist, out, build, vendor, target, venvs, `*.min.js` | Globs not indexed. |
| `trace.maxFiles` / `trace.maxFileSizeKB` | 20000 / 1024 | Index limits. |
| `trace.pageSize` | 200 | Callers shown per node before “show all”. |
| `trace.hideAmbiguous` | false | Hide name-only matches among several candidates. |
| `trace.matchByName` | false | Fuzzy mode, applied at every level of the tree: a call counts as a caller of every function with that name when its receiver type can't be determined (shown as ambiguous); library/unresolvable imports and library-typed receivers fall back to the name; and functions passed as values (`router.POST(path, h.Serve)`, `Run: runIt`, `map(handler)`, `target=work`) count as calls. Also a "match by name" checkbox in the panel. |
| `trace.highlightCallsites` | true | Highlight call sites in editors. |

## Architecture (and adding a language)

```
src/core/              no VS Code imports — runs in node, tests, scripts
  engine.ts            web-tree-sitter runtime + lazy grammar loading
  languages/spec.ts    LanguageSpec: the ONLY per-language contract + registry
  languages/{python,go,jsFamily,index}.ts
  analyze.ts           one pass per file → functions, calls, full guard chains (plain data)
  callIndex.ts         workspace index; lazy, cached caller resolution; per-file updates
  indexer.ts           file discovery, size caps, bounded parsing, stale-read protection
src/view/              session.ts (lazy tree state) · render.ts (HTML) · controller.ts (protocol)
src/extension.ts       VS Code glue: commands, webview, watchers, decorations
```

To add a language: write a `LanguageSpec` (see `python.ts`, ~200 lines: which node types are functions/calls, how
to name them, which parents introduce guards), drop its `tree-sitter-<lang>.wasm` in `scripts/copy-wasm.mjs`, and call
`registerLanguage`. The analyzer, index, view and extension need no changes.

## Build & test

```sh
git submodule update --init --recursive && npm install
npm run vendor:wasm        # prebuilt grammar wasm for the pinned tags (or falls back to node_modules)
npm test                   # builds the extension bundle, then runs all tests against the real grammars
npm run vscode:bundle            # → .vsix (CommonJS bundle + dist/wasm, no node_modules)
```

The extension is a **CommonJS** bundle. web-tree-sitter is aliased to its `.cjs` build because its ESM build reads
`import.meta.url`, which does not exist in a CJS bundle.

`npm test` covers: language rules (guards, early exits, else-if chains, resolution, grouping, arguments, UTF-16
columns, tsx), negation formatting, the lazy session/controller, the call graph (merging, caps, layouts without
overlaps, shorter links), the webview scripts run in jsdom against the real controller, and the shipped
`dist/extension.js` behind a stubbed `vscode`.

`npm run test:vscode` downloads a real VS Code into `.vscode-test/` and runs `test/host/suite.ts` **inside its
extension host** (under xvfb on headless Linux): activation, indexing, tracing Python/Go/TypeScript, and the webviews
reporting that their scripts ran under VS Code's real CSP. Verified on VS Code 1.149. Sample code to trace is in
`test_code/`.

## License

MIT
