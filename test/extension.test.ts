import assert from 'node:assert/strict';
import Module from 'node:module';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createVscodeStub } from './vscodeStub';

const ROOT = resolve(process.env.TRACE_WASM_DIR ?? '', '..', '..');
const BUNDLE = join(ROOT, 'dist', 'extension.js');
const SAMPLES = join(ROOT, 'test_code');

// Load the SHIPPED bundle (not the sources) behind a stubbed `vscode`.
async function boot() {
  const stubbed = createVscodeStub(SAMPLES, {
    exclude: ['**/node_modules/**'],
    maxFileSizeKB: 1024,
    maxFiles: 20000,
    pageSize: 200,
    hideAmbiguous: false,
    highlightCallsites: true,
  });
  const M = Module as unknown as { _load: (req: string, ...rest: unknown[]) => unknown };
  const original = M._load;
  M._load = (req, ...rest) => (req === 'vscode' ? stubbed.stub : original(req, ...rest));
  try {
    delete require.cache[BUNDLE];
    const ext = require(BUNDLE) as { activate(c: unknown): void };
    ext.activate({ extensionPath: ROOT, subscriptions: [] });
  } finally {
    M._load = original;
  }
  await stubbed.stub.commands.executeCommand('trace.reindexWorkspace'); // waits for indexing
  return stubbed;
}

const lastRender = (posted: Record<string, unknown>[]) =>
  [...posted].reverse().find((m) => m.type === 'render') as { header: string; tree: string };

test('bundle activates, indexes the sample workspace, and traces end to end', async () => {
  const { state, openAt, attachView } = await boot();
  assert.ok(state.commands.has('trace.traceFunctionAtCursor'));
  assert.ok(
    state.output.some((l) => /indexed \d+ files/.test(l)),
    state.output.join('\n'),
  );

  const { send } = attachView();
  await send({ type: 'ready' });

  // Cursor inside python `leaf`: `return str(i)` (0-based line 22)
  await openAt(join(SAMPLES, 'python', 'main.py'), 22, 11);
  await state.commands.get('trace.traceFunctionAtCursor')?.();
  assert.deepEqual(state.messages, []);

  const r = lastRender(state.posted);
  assert.match(r.header, />leaf</);
  assert.match(r.tree, />helper</); // direct caller
  // helper calls leaf once, unconditionally → "always"
  assert.match(r.tree, /always/);
  assert.match(r.header, /Line 23: unconditional/);

  // The full chain is rendered up front: helper ← middle ← top ← main / C.method
  for (const name of ['helper', 'middle', 'top', 'main', 'C\\.method']) {
    assert.match(r.tree, new RegExp(`>${name}<`), `${name} is in the first render`);
  }
  assert.match(r.tree, /2 calls/); // middle calls helper twice → grouped
  assert.match(r.tree, /for i in range\(x\)/); // guard on the first call
  assert.match(r.tree, /data-line="13"/); // the call on line 14

  // Clicking a site jumps to the call line, not the function start.
  await send({ type: 'open', file: join(SAMPLES, 'python', 'main.py'), line: 13, col: 8 });
  assert.deepEqual(state.shown.at(-1), { file: join(SAMPLES, 'python', 'main.py'), line: 13 });
});

test('tracing a line inside a function reports the conditions to reach it', async () => {
  const { state, openAt, attachView } = await boot();
  const { send } = attachView();
  await send({ type: 'ready' });
  await openAt(join(SAMPLES, 'python', 'main.py'), 7, 8); // `return middle(x)` under `if x > 1`
  await state.commands.get('trace.traceFunctionAtCursor')?.();
  const r = lastRender(state.posted);
  assert.match(r.header, /To reach line 8/);
  assert.match(r.header, /x &gt; 1/);
});

test('cursor on a call traces the callee; go and typescript samples index too', async () => {
  const { state, openAt, attachView } = await boot();
  const { send } = attachView();
  await send({ type: 'ready' });
  // `middle(x)` call inside TS top(): trace what it calls
  await openAt(join(SAMPLES, 'typescript', 'main.ts'), 4, 3); // on `middle` in `middle(x)`
  await state.commands.get('trace.traceFunctionAtCursor')?.();
  assert.match(lastRender(state.posted).header, />middle</);
  await openAt(join(SAMPLES, 'go', 'main.go'), 14, 3); // `return 0` inside nestedCalc
  await state.commands.get('trace.traceFunctionAtCursor')?.();
  assert.match(lastRender(state.posted).header, />nestedCalc</);
});

test('errors never escape a command; unsupported files warn', async () => {
  const { state, openAt } = await boot();
  await openAt(join(ROOT, 'package.json'), 0, 0);
  await state.commands.get('trace.traceFunctionAtCursor')?.();
  assert.ok(
    state.messages.some((m) => m.startsWith('warn:')),
    state.messages.join('|'),
  );
});
