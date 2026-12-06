import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Just enough of the `vscode` API for the extension to activate and run a
 * trace end to end. It records what the extension does so tests can assert on
 * it. This is NOT a replacement for a real host; it proves the shipped bundle
 * loads (wasm path, CJS, no import.meta) and wires commands/webview/indexing.
 */

type Listener<T> = (e: T) => unknown;
const disposable = { dispose() {} };

function event<T>() {
  const ls: Listener<T>[] = [];
  const e = (l: Listener<T>) => {
    ls.push(l);
    return disposable;
  };
  return Object.assign(e, { fire: (v: T) => ls.forEach((l) => l(v)) });
}

export class Position {
  constructor(
    public line: number,
    public character: number,
  ) {}
}
export class Range {
  start: Position;
  end: Position;
  constructor(a: number | Position, b: number | Position, c?: number, d?: number) {
    this.start = typeof a === 'number' ? new Position(a, b as number) : a;
    this.end = typeof a === 'number' ? new Position(c as number, d as number) : (b as Position);
  }
}
export class ThemeColor {
  constructor(public id: string) {}
}
export class MarkdownString {
  constructor(public value = '') {}
}
export const Uri = {
  file: (fsPath: string) => ({ scheme: 'file', fsPath, toString: () => `file://${fsPath}` }),
};

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== 'node_modules' && !name.startsWith('.')) {
        walk(p, out);
      }
    } else {
      out.push(p);
    }
  }
  return out;
}

export interface StubState {
  commands: Map<string, (...a: unknown[]) => unknown>;
  provider?: { resolveWebviewView(v: unknown): void };
  posted: Record<string, unknown>[];
  shown: { file: string; line: number }[];
  messages: string[];
  output: string[];
  activeTextEditor?: unknown;
  onMessage?: (m: unknown) => unknown;
}

export function createVscodeStub(root: string, defaults: Record<string, unknown>) {
  const state: StubState = { commands: new Map(), posted: [], shown: [], messages: [], output: [] };
  const docs = new Map<string, ReturnType<typeof makeDoc>>();

  function makeDoc(fsPath: string) {
    const text = readFileSync(fsPath, 'utf8');
    const lines = text.split('\n');
    return {
      uri: Uri.file(fsPath),
      languageId: fsPath.split('.').pop(),
      isDirty: false,
      getText: () => text,
      lineAt: (n: number) => ({
        firstNonWhitespaceCharacterIndex: lines[n].search(/\S|$/),
        text: lines[n],
      }),
    };
  }

  const stub = {
    Position,
    Range,
    ThemeColor,
    MarkdownString,
    Uri,
    StatusBarAlignment: { Left: 1 },
    OverviewRulerLane: { Left: 1, Right: 4 },
    ProgressLocation: { Window: 10 },
    ConfigurationTarget: { Global: 1 },
    ViewColumn: { One: 1 },
    TextEditorRevealType: { InCenterIfOutsideViewport: 2 },
    window: {
      createOutputChannel: () => ({
        appendLine: (l: string) => state.output.push(l),
        dispose() {},
      }),
      createStatusBarItem: () => ({ show() {}, dispose() {}, text: '', tooltip: '', command: '' }),
      createTextEditorDecorationType: () => ({ dispose() {} }),
      registerWebviewViewProvider: (_id: string, p: StubState['provider']) => {
        state.provider = p;
        return disposable;
      },
      onDidChangeActiveTextEditor: event(),
      get activeTextEditor() {
        return state.activeTextEditor;
      },
      visibleTextEditors: [] as unknown[],
      showWarningMessage: async (m: string) => void state.messages.push(`warn: ${m}`),
      showInformationMessage: async (m: string) => void state.messages.push(`info: ${m}`),
      showErrorMessage: async (m: string) => void state.messages.push(`error: ${m}`),
      showQuickPick: async (items: unknown[]) => items[0],
      withProgress: async (_o: unknown, task: () => Promise<unknown>) => task(),
      showTextDocument: async (doc: { uri: { fsPath: string } }, o: { selection: Range }) => {
        state.shown.push({ file: doc.uri.fsPath, line: o.selection.start.line });
        return { revealRange() {} };
      },
    },
    commands: {
      registerCommand: (id: string, fn: (...a: unknown[]) => unknown) => {
        state.commands.set(id, fn);
        return disposable;
      },
      executeCommand: async (id: string, ...a: unknown[]) => state.commands.get(id)?.(...a),
    },
    workspace: {
      getConfiguration: () => ({
        get: (k: string, d?: unknown) => (k in defaults ? defaults[k] : d),
        update: async () => undefined,
      }),
      findFiles: async (include: string) => {
        const exts = /\{([^}]*)\}/.exec(include)?.[1].split(',') ?? [];
        return walk(root, [])
          .filter((f) => exts.includes(f.split('.').pop() as string))
          .map((f) => Uri.file(f));
      },
      asRelativePath: (p: string) => relative(root, p),
      openTextDocument: async (u: { fsPath: string }) => {
        if (!docs.has(u.fsPath)) {
          docs.set(u.fsPath, makeDoc(u.fsPath));
        }
        return docs.get(u.fsPath);
      },
      textDocuments: [] as unknown[],
      onDidChangeTextDocument: event(),
      onDidChangeWorkspaceFolders: event(),
      onDidChangeConfiguration: event(),
      createFileSystemWatcher: () => ({
        onDidCreate: event(),
        onDidChange: event(),
        onDidDelete: event(),
        dispose() {},
      }),
    },
  };

  /** Open `file` in the stub editor with the cursor at (line, character). */
  async function openAt(file: string, line: number, character: number) {
    const doc = await stub.workspace.openTextDocument(Uri.file(file));
    state.activeTextEditor = {
      document: doc,
      selection: { active: new Position(line, character) },
      viewColumn: 1,
    };
  }

  /** Attach a fake webview view and return a function that sends messages to the extension. */
  function attachView() {
    let handler: (m: unknown) => unknown = () => undefined;
    const view = {
      webview: {
        options: {},
        html: '',
        cspSource: 'vscode-resource:',
        postMessage: async (m: Record<string, unknown>) => void state.posted.push(m),
        onDidReceiveMessage: (h: (m: unknown) => unknown) => {
          handler = h;
          return disposable;
        },
      },
      show() {},
      onDidDispose: () => disposable,
    };
    state.provider?.resolveWebviewView(view);
    return { view, send: async (m: unknown) => handler(m) };
  }

  return { stub, state, openAt, attachView };
}
