import assert from 'node:assert/strict';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { TraceApi } from '../../src/extension';

/**
 * Runs INSIDE a real VS Code extension host (see scripts/run-vscode-tests.mjs).
 * The webview is a real Chromium page under the real CSP: `viewReady` and
 * `renderedNodes` can only become true if its script actually executed.
 */
const until = async (what: string, cond: () => boolean, ms = 30000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for: ${what}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
};

async function cursorAt(file: string, line: number, col: number) {
  const doc = await vscode.workspace.openTextDocument(file);
  const editor = await vscode.window.showTextDocument(doc);
  editor.selection = new vscode.Selection(line, col, line, col);
}

export async function run(): Promise<void> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  assert.ok(root, 'workspace folder');
  const ext = vscode.extensions.getExtension<TraceApi>('k0in.trace-callers');
  assert.ok(ext, 'extension is installed in the dev host');
  const api = await ext.activate();
  assert.equal(ext.isActive, true);

  const commands = await vscode.commands.getCommands(true);
  for (const c of [
    'trace.traceFunctionAtCursor',
    'trace.showGraph',
    'trace.clearTrace',
    'trace.reindexWorkspace',
  ]) {
    assert.ok(commands.includes(c), `command ${c} registered`);
  }

  await api.whenIndexed();
  let s = api.state();
  assert.ok(s.indexedFiles >= 4, `indexed the sample files (got ${s.indexedFiles})`);
  assert.ok(s.functions >= 20, `found functions (got ${s.functions})`);

  // Python `leaf` is called by `helper`.
  await cursorAt(join(root, 'python', 'main.py'), 22, 11);
  await vscode.commands.executeCommand('trace.traceFunctionAtCursor');
  await until(
    'webview ready + rendered',
    () => api.state().viewReady && api.state().renderedNodes > 0,
  );
  s = api.state();
  assert.equal(s.traced, 'leaf');
  assert.deepEqual(s.callers, ['helper']);

  // The full chain (helper ← middle ← top ← main …) is rendered without any clicks.
  assert.ok(
    api.state().renderedNodes >= 4,
    `full trace rendered (got ${api.state().renderedNodes} nodes)`,
  );

  // The call graph opens in an editor tab and its page renders the traced chain.
  await vscode.commands.executeCommand('trace.showGraph');
  await until('graph rendered', () => api.state().graphNodes >= 2);

  // Optional: keep the window up on a richer trace so it can be screenshotted.
  if (process.env.TRACE_HOLD_MS) {
    await cursorAt(join(root, 'python', 'main.py'), 18, 4); // helper (on `return`, not on the call)
    await vscode.commands.executeCommand('trace.traceFunctionAtCursor');
    await until('helper traced', () => api.state().traced === 'helper');
    api.send({ type: 'toggle', id: '0.0', open: true });
    await until('graph retraced', () => api.state().graphNodes >= 3);
    await new Promise((r) => setTimeout(r, Number(process.env.TRACE_HOLD_MS)));
  }

  // Go and TypeScript trace too.
  await cursorAt(join(root, 'go', 'main.go'), 14, 3);
  await vscode.commands.executeCommand('trace.traceFunctionAtCursor');
  await until('go traced', () => api.state().traced === 'nestedCalc');
  assert.ok(api.state().callers.includes('nestedCalc'), 'nestedCalc is recursive');
  await cursorAt(join(root, 'typescript', 'main.ts'), 3, 4);
  await vscode.commands.executeCommand('trace.traceFunctionAtCursor');
  await until('ts traced', () => api.state().traced === 'top');

  await vscode.commands.executeCommand('trace.clearTrace');
  assert.equal(api.state().traced, undefined);
  console.log('host tests passed');
}
