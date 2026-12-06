# trace test code

Small per-language samples to trace by hand. Open this folder in the extension development host
(`F5`), put the cursor in a function and press `Ctrl+Alt+T`.

| Folder | Try tracing |
| --- | --- |
| `go/` | `nestedCalc` (recursion, early returns), `add` (called from several places) |
| `python/` | `leaf` (chain up through `helper` → `middle` → `top` → `main`), `helper` (called twice from `middle`, once inside a loop) |
| `typescript/` | `middle` (guarded call in `top`), `leaf` (also reached through a callback) |
| `javascript/` | `top`, `main` |

The automated tests in `test/` run the real extension bundle against this folder.
