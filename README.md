# Trace Callers — see every way your code can reach a function

**Put your cursor in a function and see *all* the call paths that lead to it** — callers, their callers, and so on
up to the entry points, with the **exact line of every call** and **every condition that has to be true** to get there.
Python, Go, TypeScript and JavaScript. No language server, no build, no config: it reads your code with
tree-sitter WASM and works in VS Code, Cursor, VSCodium and Theia.

![The Trace panel next to the code: every caller of chargeCard, the line of each call and the conditions needed to reach it](docs/images/tree.png)

*Cursor on `chargeCard(...)` in `processOrder`. The panel on the left is the whole answer to “who calls this, and when?”*

## See it

### The call tree

Open the **Trace** view (activity bar) or press `Ctrl+Alt+T` / `Cmd+Alt+T`. The traced function is highlighted at every
call site in your open editors.

In the shot above: `chargeCard` is reached from `processOrder` (line 14, only when `order.total > 0` **and**
`!opts.dryRun`) and from `refundOrder`. `processOrder` in turn is called from `handleCheckout` (only for authenticated
`POST` requests), from `handleWebhook` (two different `case`s) and from `retryFailed` (inside a loop, `job.attempts < MAX_RETRIES`) —
each with the arguments it passes.

### The call graph

**Graph** opens the same trace as a node-link diagram in an editor tab. A function reached by several paths is drawn once.

![The call graph of chargeCard laid out by path: entry points on the left, the traced function on the right](docs/images/graph.png)

- Two auto-layouts: **By path** (columns = number of hops from the target, rows ordered to limit crossings) and
  **Shortest links** (a spring layout that minimizes the total connection length; the toolbar shows both lengths).
- `×2` marks several calls on one edge; dashed edges are ambiguous matches; hover an edge for the lines and conditions.
- Click a node or edge to jump to the code, double-click a node to re-trace from it. Scroll to zoom, drag to pan, **Fit**
  for the overview.

### Match by name (fuzzy mode)

Static analysis without a type checker can't always prove who calls what. Tick **match by name** (or set
`trace.matchByName`) and Trace Callers stops being strict, at *every level* of the tree:

- a call counts for every function with that name when the receiver's type can't be determined;
- unresolved imports and library-typed receivers fall back to the name;
- **functions passed as values count as calls** — `router.post('/checkout', handleCheckout)`, `Run: runIt`,
  `xs.map(handler)`, `Thread(target=work)`.

![Same trace with match by name on: main now shows up as the entry point that registers handleCheckout](docs/images/fuzzy.png)

*Same function, match by name on: `main` appears because it registers `handleCheckout` as a route handler. Those
matches are marked as ambiguous so you can tell them from exact ones.*

## Install

Install **Trace Callers** (`k0in.trace-callers`) from the Marketplace, or from a `.vsix`
(`code --install-extension trace-callers-<version>.vsix`). It is self-contained: the WASM grammars ship inside it.

## Using it

| Command | Key | |
| --- | --- | --- |
| **Trace: Show Callers** | `Ctrl+Alt+T` / `Cmd+Alt+T` | Callers of the function at the cursor. Cursor **on a call** → callers of what it calls. Cursor on a **line** → also shows the conditions needed to reach that line. |
| **Trace: Show Call Graph** | | Open the graph for the current trace. |
| Trace: Clear | | |
| Trace: Re-index Workspace | | Also available from the status bar item. |

In the **Trace** panel:

- **▸ / ▾** expands a caller to *its* callers; **Expand all** opens up to 2,000 nodes at once. The full trace is shown
  by default.
- **⌖** re-roots the tree on that function (walk up the chain). **↺ recursive** marks cycles (not expanded).
- **hide ambiguous** removes name-only matches among several candidates; **match by name** is described above.
- Languages: **Python, Go, TypeScript/TSX, JavaScript/JSX**, across files and packages (imports, re-exports, Go package
  directories, `__init__.py`, barrel files).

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
whose type is not declared nearby (e.g. the result of another call); functions passed as values (`router.post(path, handler)`, `.then(handler)`,
`Thread(target=f)`) only count as calls in **match by name** mode, and dynamic dispatch is never a call site; decorators and JSX components are not treated as calls;
tsconfig `paths` aliases are matched by path suffix. Anonymous callbacks (`xs.map(x => f(x))`) are attributed to the
enclosing function.

Measured against ground truth on real code: all 419 package-qualified `strings.TrimSpace(` call sites in the Go
standard library were found (the one grep "miss" is a commented-out line); every `textwrap.dedent` caller in the
Python stdlib and both `getWorkspaces` callers in npm's JS source were found, with the guards matching the source.

## Performance

Parse + analysis ≈ 2 ms per file, in the background, yielding to the editor every ~12 ms. Measured here:
Go stdlib (6,827 files, 92k functions, 667k call sites) indexes in ~30 s using ~450 MB; Python stdlib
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
npm run vscode:bundle      # → .vsix (CommonJS bundle + dist/wasm, no node_modules)
npm run test:vscode        # the same checks inside a real VS Code (xvfb on headless Linux)
npm run screenshots        # re-take docs/images/*.png from the demo/ project in a real VS Code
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
