import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { TraceApi } from '../../src/extension';

/**
 * Dev tool, not a test: drives a real VS Code over `demo/` and saves the
 * README screenshots (needs a display + ImageMagick `import`).
 * Run with `npm run screenshots`.
 */
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, cond: () => boolean, ms = 30000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for: ${what}`);
    }
    await wait(100);
  }
};

export async function run(): Promise<void> {
  const out = process.env.TRACE_SHOT_DIR as string;
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath as string;
  const api = await (
    vscode.extensions.getExtension('k0in.trace-callers') as vscode.Extension<TraceApi>
  ).activate();
  await api.whenIndexed();
  const shot = (name: string) =>
    execFileSync('import', ['-window', 'root', '-crop', '1440x900+80+50', '+repage', join(out, `${name}.png`)]);

  const cmd = (id: string) => vscode.commands.executeCommand(id);
  const cfg = vscode.workspace.getConfiguration();
  await cfg.update('git.openRepositoryInParentFolders', 'never', vscode.ConfigurationTarget.Global);
  await cfg.update('workbench.startupEditor', 'none', vscode.ConfigurationTarget.Global);
  await cmd('workbench.action.closePanel');
  await cmd('workbench.action.closeAuxiliaryBar');
  const doc = await vscode.workspace.openTextDocument(join(root, 'src/orders/service.ts'));
  const editor = await vscode.window.showTextDocument(doc);
  // the `chargeCard(order, order.total + fee)` call in processOrder
  const line = doc.getText().split('\n').findIndex((l) => l.includes('chargeCard(order, order.total'));
  editor.selection = new vscode.Selection(line, 20, line, 20);
  await vscode.commands.executeCommand('trace.traceFunctionAtCursor');
  await until('trace rendered', () => api.state().viewReady && api.state().renderedNodes >= 6);
  await cmd('workbench.view.extension.trace-explorer');
  for (let i = 0; i < 9; i++) {
    await cmd('workbench.action.increaseViewWidth');
  }
  await cmd('notifications.clearAll');
  await wait(2500);
  await cmd('notifications.clearAll');
  shot('tree');

  // fuzzy mode: handlers registered as values (`router.post(path, handler)`) become callers
  api.send({ type: 'matchByName', value: true });
  await until('fuzzy trace', () => api.state().callers.includes('main') || api.state().renderedNodes >= 9);
  await wait(2000);
  await cmd('notifications.clearAll');
  shot('fuzzy');

  await vscode.commands.executeCommand('trace.showGraph');
  await until('graph', () => api.state().graphNodes >= 6);
  // give the graph the whole window
  await cmd('workbench.action.closeSidebar');
  await cmd('workbench.action.focusFirstEditorGroup');
  await cmd('workbench.action.closeEditorsInGroup');
  await cmd('notifications.clearAll');
  await wait(3000);
  shot('graph');
  // drop the empty space above and below the cards: toolbar + the band with the nodes
  const g = join(out, 'graph.png');
  execFileSync('convert', [g, '(', '-clone', '0', '-crop', '1370x40+55+66', '+repage', ')', '(', '-clone', '0', '-crop', '1370x290+55+335', '+repage', ')', '-delete', '0', '-append', g]);

  // every card with its code
  api.send({ type: 'codeAll', on: true });
  await wait(3500);
  await cmd('notifications.clearAll');
  shot('graph-code');
  const gc = join(out, 'graph-code.png');
  execFileSync('convert', [gc, '(', '-clone', '0', '-crop', '1370x40+55+66', '+repage', ')', '(', '-clone', '0', '-crop', '1370x390+55+290', '+repage', ')', '-delete', '0', '-append', gc]);
  api.send({ type: 'matchByName', value: false });
  console.log('screenshots saved to', out);
}
