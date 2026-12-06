# Trace Callers, see every way your code can reach a function

**Put your cursor in a function and see *all* the call paths that lead to it** — callers, their callers, and so on
up to the entry points, with the **exact line of every call** and **every condition that has to be true** to get there. Build ontop of tree-sitter WASM.

## Supported Languages

| Language | File Extensions | note |
| --- | --- | --- |
| Python | ✅ |  |
| Go | ✅ |  |
| TypeScript | ✅ | also tsx |
| JavaScript | ✅ | also jsx |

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

![The call graph of chargeCard laid out by path, with the condition for each call written on its edge](docs/images/graph.png)

- **The condition to take each edge is written on it** (`always`, `order.total > 0 ∧ !opts.dryRun`, `case req.event === 'payment.retry'`, `loop for (const job of queue) ∧ …`). The **Conditions** button hides the labels.
- **Click an edge** to see every call below the graph with its line, arguments and full chain of conditions. Click a row or a condition to jump to the code.
- Two auto-layouts: **By path** (columns = hops from the target) and **Shortest links** (spring layout that minimizes the total connection length). `×2` marks several calls on one edge, dashed = ambiguous.
- Click a node to open it, double-click to re-trace from it; scroll to zoom, drag to pan, **Fit** for the overview.

### Match by name (fuzzy mode)

Static analysis without a type checker can't always prove who calls what. Tick **match by name** (or set
`trace.matchByName`) and Trace Callers stops being strict, at *every level* of the tree:

- a call counts for every function with that name when the receiver's type can't be determined;
- unresolved imports and library-typed receivers fall back to the name;
- **functions passed as values count as calls** e.g. `router.post('/checkout', handleCheckout)`

![Same trace with match by name on: main now shows up as the entry point that registers handleCheckout](docs/images/fuzzy.png)

*Same function, match by name on: `main` appears because it registers `handleCheckout` as a route handler. Those calls are considered ambiguous since the exact receiver type can't be determined, so you can distinguish them from exact matches.*

## Install

Install [**Trace Callers** (`k0in.trace-callers`)](https://marketplace.visualstudio.com/items?itemName=k0in.trace-callers) from the Marketplace, or from a `.vsix`
(`code --install-extension trace-callers-<version>.vsix`). It is self-contained: the WASM grammars ship inside it.

## Using it

| Command | Key | |
| --- | --- | --- |
| **Trace: Show Callers** | `Ctrl+Alt+T` / `Cmd+Alt+T` | Callers of the function at the cursor. Cursor **on a call** → callers of what it calls. Cursor on a **line** → also shows the conditions needed to reach that line. |
| **Trace: Show Call Graph** | | Open the graph for the current trace. |
| Trace: Clear | | |
| Trace: Re-index Workspace | | Also available from the status bar item. |

## Settings

| Setting | Default | |
| --- | --- | --- |
| `trace.exclude` | node_modules, .git, dist, out, build, vendor, target, venvs, `*.min.js` | Globs not indexed. |
| `trace.maxFiles` / `trace.maxFileSizeKB` | 20000 / 1024 | Index limits. |
| `trace.pageSize` | 200 | Callers shown per node before “show all”. |
| `trace.hideAmbiguous` | false | Hide name-only matches among several candidates. |
| `trace.matchByName` | false | Fuzzy mode, applied at every level of the tree: a call counts as a caller of every function with that name when its receiver type can't be determined (shown as ambiguous); library/unresolvable imports and library-typed receivers fall back to the name; and functions passed as values (`router.POST(path, h.Serve)`, `Run: runIt`, `map(handler)`, `target=work`) count as calls. Also a "match by name" checkbox in the panel. |
| `trace.highlightCallsites` | true | Highlight call sites in editors. |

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
