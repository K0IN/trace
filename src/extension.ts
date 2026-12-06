import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { Indexer } from './core/indexer';
import { languageForPath, supportedExtensions } from './core/languages';
import type { FunctionDef } from './core/types';
import { TraceController, type OpenLocation } from './view/controller';
import { renderGraphPage } from './view/graphPage';
import { renderPage } from './view/render';
import type { SessionOptions, TraceSession } from './view/session';

const VIEW_ID = 'trace.callTree';

let output: vscode.OutputChannel;
let indexer: Indexer;
let controller: TraceController;
let indexing: Promise<void> = Promise.resolve();
let indexGeneration = 0;
let status: vscode.StatusBarItem;
let webviewView: vscode.WebviewView | undefined;
let graphPanel: vscode.WebviewPanel | undefined;
let graphReady = false;
let graphNodes = 0;
let graphLayout: 'path' | 'compact' = 'path';
let extensionUri: vscode.Uri;
let hideAmbiguous = false;
let matchByName = false;
let callSiteDecoration: vscode.TextEditorDecorationType;
let tracedLineDecoration: vscode.TextEditorDecorationType;

const cfg = () => vscode.workspace.getConfiguration('trace');

function log(message: string): void {
  output.appendLine(`[${new Date().toISOString().slice(11, 19)}] ${message}`);
}

/** Every command/message handler goes through here: nothing may throw into the host. */
function safe<A extends unknown[]>(
  label: string,
  fn: (...args: A) => unknown,
): (...args: A) => Promise<void> {
  return async (...args: A) => {
    try {
      await fn(...args);
    } catch (e) {
      const text = e instanceof Error ? (e.stack ?? e.message) : String(e);
      log(`ERROR in ${label}: ${text}`);
      vscode.window.showErrorMessage(`trace: ${label} failed — see the "trace" output channel.`);
    }
  };
}

/** Introspection for integration tests running inside a real extension host. */
export interface TraceApi {
  whenIndexed(): Promise<void>;
  state(): {
    indexedFiles: number;
    functions: number;
    viewReady: boolean;
    renderedNodes: number;
    graphNodes: number;
    traced: string | undefined;
    callers: string[];
  };
  /** Deliver a webview message exactly as the page would. */
  send(message: unknown): void;
}

export function activate(context: vscode.ExtensionContext): TraceApi {
  extensionUri = context.extensionUri;
  output = vscode.window.createOutputChannel('trace');
  context.subscriptions.push(output);
  hideAmbiguous = cfg().get<boolean>('hideAmbiguous', false);
  matchByName = cfg().get<boolean>('matchByName', false);

  try {
    indexer = new Indexer({
      wasmDir: join(context.extensionPath, 'dist', 'wasm'),
      maxFileBytes: cfg().get<number>('maxFileSizeKB', 1024) * 1024,
    });
  } catch (e) {
    log(`failed to create indexer: ${String(e)}`);
    throw e;
  }
  indexer.index.matchByName = matchByName;
  log(`activated (wasm: ${join(context.extensionPath, 'dist', 'wasm')})`);

  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  status.command = 'trace.reindexWorkspace';
  context.subscriptions.push(status);

  callSiteDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
    borderRadius: '2px',
    overviewRulerColor: new vscode.ThemeColor('editorWarning.foreground'),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });
  tracedLineDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('editor.wordHighlightStrongBackground'),
    overviewRulerColor: new vscode.ThemeColor('editor.wordHighlightStrongBorder'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  context.subscriptions.push(callSiteDecoration, tracedLineDecoration);

  controller = new TraceController(indexer.index, {
    displayPath: (file) => vscode.workspace.asRelativePath(file, false),
    post: (message) => void webviewView?.webview.postMessage(message),
    open: (loc) => void safe('open location', openLocation)(loc),
    options: (): SessionOptions => ({
      hideAmbiguous,
      matchByName,
      pageSize: cfg().get<number>('pageSize', 200),
    }),
    setHideAmbiguous: (value) => {
      hideAmbiguous = value;
      void cfg().update('hideAmbiguous', value, vscode.ConfigurationTarget.Global);
    },
    setMatchByName: (value) => {
      matchByName = value;
      indexer.index.matchByName = value;
      void cfg().update('matchByName', value, vscode.ConfigurationTarget.Global);
    },
    sessionChanged: () => {
      refreshDecorations();
      pushGraph();
    },
    showGraph: () => void safe('graph', showGraph)(),
    source: (file) =>
      vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file)?.getText() ??
      readSource(file),
    info: (message) => void vscode.window.showInformationMessage(message),
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      VIEW_ID,
      {
        resolveWebviewView(view) {
          webviewView = view;
          view.webview.options = { enableScripts: true };
          view.webview.html = renderPage(randomBytes(16).toString('hex'), view.webview.cspSource);
          view.webview.onDidReceiveMessage((m) =>
            safe('view message', () => controller.handle(m))(),
          );
          view.onDidDispose(() => {
            webviewView = undefined;
          });
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.commands.registerCommand('trace.traceFunctionAtCursor', safe('trace', traceAtCursor)),
    vscode.commands.registerCommand('trace.showGraph', safe('graph', showGraph)),
    vscode.commands.registerCommand(
      'trace.clearTrace',
      safe('clear', () => controller.clear()),
    ),
    vscode.commands.registerCommand(
      'trace.reindexWorkspace',
      safe('reindex', () => startIndexing(true)),
    ),
    vscode.window.onDidChangeActiveTextEditor(() => refreshDecorations()),
    vscode.workspace.onDidChangeWorkspaceFolders(
      () => void safe('reindex', () => startIndexing(true))(),
    ),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('trace.exclude') ||
        e.affectsConfiguration('trace.maxFiles') ||
        e.affectsConfiguration('trace.maxFileSizeKB')
      ) {
        void safe('reindex', () => startIndexing(true))();
      } else if (e.affectsConfiguration('trace')) {
        hideAmbiguous = cfg().get<boolean>('hideAmbiguous', false);
        matchByName = cfg().get<boolean>('matchByName', false);
        indexer.index.matchByName = matchByName;
        refreshView();
      }
    }),
  );
  registerLiveUpdates(context);

  // Never block activation on indexing; traces await `indexing` themselves.
  void safe('initial index', () => startIndexing(false))();

  return {
    whenIndexed: () => indexing,
    state: () => ({
      indexedFiles: indexer.index.fileCount,
      functions: indexer.index.stats().functions,
      viewReady: controller.isViewReady,
      renderedNodes: controller.renderedNodes,
      graphNodes,
      traced: controller.session?.root.fn.qualified,
      callers: controller.session?.root.children.map((c) => c.fn.qualified) ?? [],
    }),
    send: (m) => controller.handle(m),
  };
}

export function deactivate(): void {}

// ---------------------------------------------------------------- indexing

function excludePattern(): string {
  const globs = cfg().get<string[]>('exclude', []);
  return globs.length ? `{${globs.join(',')}}` : '';
}

function startIndexing(force: boolean): Promise<void> {
  const generation = ++indexGeneration;
  indexing = (async () => {
    if (force) {
      for (const file of indexer.index.getFiles()) {
        indexer.remove(file);
      }
    }
    await indexer.ready();
    indexer.maxFileBytes = cfg().get<number>('maxFileSizeKB', 1024) * 1024;
    const include = `**/*.{${supportedExtensions().join(',')}}`;
    const uris = await vscode.workspace.findFiles(
      include,
      excludePattern() || undefined,
      cfg().get<number>('maxFiles', 20000),
    );
    const files = uris
      .filter((u) => u.scheme === 'file' && languageForPath(u.fsPath))
      .map((u) => u.fsPath);
    const started = Date.now();
    status.show();
    const summary = await indexer.indexFiles(
      files,
      (p) => {
        status.text = `$(sync~spin) trace: indexing ${p.done}/${p.total}`;
      },
      () => generation !== indexGeneration,
    );
    if (generation !== indexGeneration) {
      return; // superseded by a newer indexing run
    }
    const stats = indexer.index.stats();
    status.text = `$(type-hierarchy) trace: ${stats.functions} functions`;
    status.tooltip = `${stats.files} files · ${stats.calls} calls indexed. Click to re-index.`;
    log(
      `indexed ${summary.indexed} files (${summary.skipped} skipped, ${summary.failed} failed) in ${Date.now() - started} ms — ${stats.functions} functions, ${stats.calls} calls`,
    );
    controller.refresh();
  })().catch((e) => {
    status.text = '$(warning) trace: indexing failed';
    status.tooltip = String(e);
    log(`indexing failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    throw e;
  });
  return indexing;
}

/** Keep the index current: edits (debounced), saves, and disk changes. */
function registerLiveUpdates(context: vscode.ExtensionContext): void {
  const timers = new Map<string, NodeJS.Timeout>();
  let refreshTimer: NodeJS.Timeout | undefined;
  const scheduleRefresh = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => controller.refresh(), 400);
  };
  const excludedSegments = () =>
    cfg()
      .get<string[]>('exclude', [])
      .map((g) => /^\*\*\/([^*/{}]+)\/\*\*$/.exec(g)?.[1])
      .filter((s): s is string => !!s);
  const isExcluded = (file: string) => {
    const parts = file.split(/[\\/]/);
    return excludedSegments().some((seg) => parts.includes(seg));
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      const doc = e.document;
      if (
        doc.uri.scheme !== 'file' ||
        e.contentChanges.length === 0 ||
        !languageForPath(doc.uri.fsPath)
      ) {
        return;
      }
      const file = doc.uri.fsPath;
      clearTimeout(timers.get(file));
      timers.set(
        file,
        setTimeout(() => {
          timers.delete(file);
          void safe('reparse', async () => {
            await indexer.indexText(file, doc.getText());
            scheduleRefresh();
          })();
        }, 600),
      );
    }),
  );

  const watcher = vscode.workspace.createFileSystemWatcher(
    `**/*.{${supportedExtensions().join(',')}}`,
  );
  const changed = (uri: vscode.Uri) =>
    void safe('file watcher', async () => {
      if (uri.scheme !== 'file' || isExcluded(uri.fsPath)) {
        return;
      }
      // An open, edited document is the source of truth, not the disk.
      if (vscode.workspace.textDocuments.some((d) => d.uri.fsPath === uri.fsPath && d.isDirty)) {
        return;
      }
      await indexer.indexFile(uri.fsPath);
      scheduleRefresh();
    })();
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate(changed),
    watcher.onDidChange(changed),
    watcher.onDidDelete((uri) => {
      indexer.remove(uri.fsPath);
      scheduleRefresh();
    }),
    { dispose: () => timers.forEach((t) => clearTimeout(t)) },
  );
}

// ------------------------------------------------------------------ tracing

async function traceAtCursor(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showWarningMessage('trace: open a file and put the cursor in a function.');
    return;
  }
  const doc = editor.document;
  const file = doc.uri.fsPath;
  if (doc.uri.scheme !== 'file' || !languageForPath(file)) {
    void vscode.window.showWarningMessage(
      `trace: ${doc.languageId} is not supported (Python, Go, TypeScript, JavaScript).`,
    );
    return;
  }

  // Never trace against a half-built index: callers would silently be missing.
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'trace: waiting for the workspace index…' },
    () => indexing,
  );
  const text = doc.getText();
  await indexer.indexText(file, text);

  const pos = editor.selection.active;
  const index = indexer.index;

  // Cursor on a call → trace what it calls; otherwise the enclosing function.
  let target: FunctionDef | undefined;
  let viaCall = false;
  const call = index.callAt(file, pos.line, pos.character);
  if (call) {
    const targets = index.resolve(call, { capped: false }).targets.slice(0, 100);
    if (targets.length === 1) {
      target = targets[0];
      viaCall = true;
    } else if (targets.length > 1) {
      const pick = await vscode.window.showQuickPick(
        targets.map((t) => ({
          label: t.qualified,
          description: `${vscode.workspace.asRelativePath(t.file, false)}:${t.startLine + 1}`,
          fn: t,
        })),
        { placeHolder: `Which ${call.name}?` },
      );
      if (!pick) {
        return;
      }
      target = pick.fn;
      viaCall = true;
    }
  }
  target ??= index.functionAt(file, pos.line, pos.character);
  if (!target) {
    void vscode.window.showWarningMessage('trace: no function at the cursor.');
    return;
  }

  let lineGuards: { line: number; guards: Awaited<ReturnType<Indexer['guardsAt']>> } | undefined;
  if (!viaCall && pos.line > target.startLine) {
    const col = Math.max(0, doc.lineAt(pos.line).firstNonWhitespaceCharacterIndex);
    lineGuards = { line: pos.line, guards: await indexer.guardsAt(file, text, pos.line, col) };
  }

  const session = controller.trace(target, lineGuards);
  log(`traced ${target.qualified} (${session.root.callerCount} callers)`);
  if (webviewView) {
    webviewView.show(true);
  } else {
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
  }
}

async function openLocation(loc: OpenLocation): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(loc.file));
  const start = new vscode.Position(loc.line, loc.col);
  const end =
    loc.endLine !== undefined && loc.endCol !== undefined
      ? new vscode.Position(loc.endLine, loc.endCol)
      : start;
  const editor = await vscode.window.showTextDocument(doc, {
    viewColumn: vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One,
    selection: new vscode.Range(start, end),
  });
  editor.revealRange(
    new vscode.Range(start, end),
    vscode.TextEditorRevealType.InCenterIfOutsideViewport,
  );
}

// -------------------------------------------------------------------- graph

/** Source for the graph's code view when the file is not open in an editor. */
function readSource(file: string): string | undefined {
  try {
    return statSync(file).size > 2_000_000 ? undefined : readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function pushGraph(): void {
  if (!graphPanel || !graphReady) {
    return;
  }
  const data = controller.graphData();
  if (data) {
    graphPanel.title = `Call graph: ${controller.session?.root.fn.qualified}`;
    void graphPanel.webview.postMessage({ type: 'graph', data, layout: graphLayout });
  }
}

async function showGraph(): Promise<void> {
  if (!controller.session) {
    void vscode.window.showInformationMessage(
      'trace: trace a function first (Ctrl+Alt+T), then open the graph.',
    );
    return;
  }
  if (graphPanel) {
    graphPanel.reveal(vscode.ViewColumn.Beside, true);
    pushGraph();
    return;
  }
  const panel = vscode.window.createWebviewPanel(
    'trace.graph',
    'Call graph',
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { enableScripts: true, retainContextWhenHidden: true },
  );
  graphPanel = panel;
  graphReady = false;
  panel.iconPath = {
    light: vscode.Uri.joinPath(extensionUri, 'resources', 'trace-icon-light.svg'),
    dark: vscode.Uri.joinPath(extensionUri, 'resources', 'trace-icon.svg'),
  };
  panel.webview.html = renderGraphPage(randomBytes(16).toString('hex'), panel.webview.cspSource);
  panel.webview.onDidReceiveMessage((m: Record<string, unknown>) =>
    safe('graph message', async () => {
      switch (m.type) {
        case 'ready':
          graphReady = true;
          pushGraph();
          return;
        case 'rendered':
          graphNodes = typeof m.nodes === 'number' ? m.nodes : 0;
          return;
        case 'layout':
          graphLayout = m.layout === 'compact' ? 'compact' : 'path';
          return;
        case 'open':
        case 'toggleCode':
        case 'codeAll':
          controller.handle(m);
          return;
        case 'focus': {
          const fn = typeof m.key === 'string' ? indexer.index.getFunction(m.key) : undefined;
          if (fn) {
            controller.trace(fn);
          }
          return;
        }
      }
    })(),
  );
  panel.onDidDispose(() => {
    graphPanel = undefined;
    graphReady = false;
    graphNodes = 0;
  });
}

// -------------------------------------------------------------- decorations

function refreshView(): void {
  controller.refresh();
}

/** Highlight the traced function's call sites (and the traced line) in the editor. */
function refreshDecorations(): void {
  const session: TraceSession | undefined = controller?.session;
  const enabled = cfg().get<boolean>('highlightCallsites', true);
  for (const editor of vscode.window.visibleTextEditors) {
    if (!session || !enabled || editor.document.uri.scheme !== 'file') {
      editor.setDecorations(callSiteDecoration, []);
      editor.setDecorations(tracedLineDecoration, []);
      continue;
    }
    const file = editor.document.uri.fsPath;
    const sites: vscode.DecorationOptions[] = [];
    for (const child of session.root.children) {
      for (const edge of child.group?.edges ?? []) {
        if (edge.site.file === file) {
          sites.push({
            range: new vscode.Range(
              edge.site.line,
              edge.site.col,
              edge.site.endLine,
              edge.site.endCol,
            ),
            hoverMessage: new vscode.MarkdownString(
              edge.site.guards.length
                ? `**Reached only if**\n${edge.site.guards.map((g) => `- \`${g.text}\``).join('\n')}`
                : 'Unconditional call',
            ),
          });
        }
      }
    }
    editor.setDecorations(callSiteDecoration, sites);
    const lg = session.lineGuards;
    editor.setDecorations(
      tracedLineDecoration,
      lg && session.root.fn.file === file ? [new vscode.Range(lg.line, 0, lg.line, 0)] : [],
    );
  }
}
