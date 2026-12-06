import type { CallIndex } from '../core/callIndex';
import type { FunctionDef, Guard } from '../core/types';
import { buildGraph, type GraphData } from './graph';
import { renderChildren, renderEmpty, renderHeader, renderTree, type RenderEnv } from './render';
import { TraceSession, type SessionOptions } from './session';

export interface OpenLocation {
  file: string;
  line: number;
  col: number;
  endLine?: number;
  endCol?: number;
}

/** What the controller needs from its environment (VS Code, or a test fake). */
export interface ControllerHost extends RenderEnv {
  /** Send a message to the webview. Dropped when the view is not visible. */
  post(message: unknown): void;
  open(location: OpenLocation): void;
  options(): SessionOptions;
  setHideAmbiguous(value: boolean): void;
  setMatchByName?(value: boolean): void;
  /** The traced function / its call sites changed (decorations etc.). */
  sessionChanged(session: TraceSession | undefined): void;
  info(message: string): void;
  /** Open (or reveal) the call graph for the current trace. */
  showGraph(): void;
  /** Source text of a file for the graph's code view (open editors first); undefined if unreadable. */
  source?(file: string): string | undefined;
}

/** Nodes created when a trace opens (and by "Expand all") before stopping. */
const EXPAND_ALL_BUDGET = 2000;

export class TraceController {
  session: TraceSession | undefined;
  private viewReady = false;
  /** `.node` elements the webview last reported rendering (proves the page ran). */
  renderedNodes = 0;
  // Where the root came from, to find it again after the file is re-indexed.
  /** Graph cards currently showing their code, and the "show all code" switch. */
  private codeShown = new Set<string>();
  private codeAll = false;
  private rootRef: { file: string; qualified: string; line: number } | undefined;

  constructor(
    private readonly index: CallIndex,
    private readonly host: ControllerHost,
  ) {}

  /** Start tracing `fn`; `line` adds the "conditions to reach line N" box. */
  trace(fn: FunctionDef, line?: { line: number; guards: Guard[] }): TraceSession {
    if (this.rootRef?.file !== fn.file || this.rootRef.qualified !== fn.qualified) {
      this.codeShown.clear();
    }
    this.session = new TraceSession(this.index, fn, this.host.options(), line);
    this.session.expandAll(EXPAND_ALL_BUDGET); // always show the full trace
    this.rootRef = { file: fn.file, qualified: fn.qualified, line: fn.startLine };
    this.push();
    this.host.sessionChanged(this.session);
    return this.session;
  }

  clear(): void {
    this.session = undefined;
    this.rootRef = undefined;
    this.push();
    this.host.sessionChanged(undefined);
  }

  /** Call after the index changed: rebuild the tree, keeping open nodes. */
  refresh(): void {
    const old = this.session;
    const ref = this.rootRef;
    if (!old || !ref) {
      return;
    }
    const fn = this.findRoot(ref);
    if (!fn) {
      this.session = undefined;
      this.push();
      this.host.sessionChanged(undefined);
      this.host.info(`trace: ${ref.qualified} no longer exists`);
      return;
    }
    const closed = old.closedPaths();
    const next = new TraceSession(this.index, fn, this.host.options(), old.lineGuards);
    next.expandAll(EXPAND_ALL_BUDGET);
    next.applyClosed(closed);
    this.session = next;
    this.rootRef = { file: fn.file, qualified: fn.qualified, line: fn.startLine };
    this.push();
    this.host.sessionChanged(next);
  }

  private findRoot(ref: {
    file: string;
    qualified: string;
    line: number;
  }): FunctionDef | undefined {
    let best: FunctionDef | undefined;
    for (const f of this.index.getFile(ref.file)?.functions ?? []) {
      if (
        f.qualified === ref.qualified &&
        (!best || Math.abs(f.startLine - ref.line) < Math.abs(best.startLine - ref.line))
      ) {
        best = f;
      }
    }
    return best;
  }

  /** Graph of the current trace (callers merged, laid out), if any. */
  graphData(): GraphData | undefined {
    const s = this.session;
    if (!s) {
      return undefined;
    }
    return buildGraph(this.index, s.root.fn, {
      maxNodes: 120,
      maxDepth: 10,
      hideAmbiguous: this.host.options().hideAmbiguous,
      displayPath: (f) => this.host.displayPath(f),
      source: (f) => this.host.source?.(f),
      expanded: this.codeShown,
      codeAll: this.codeAll,
    });
  }

  get isViewReady(): boolean {
    return this.viewReady;
  }

  /** Full (re)render of header + tree. */
  push(): void {
    if (!this.viewReady) {
      return;
    }
    const s = this.session;
    this.host.post({
      type: 'render',
      header: s ? renderHeader(s, this.host) : '',
      tree: s
        ? renderTree(s, this.host)
        : renderEmpty(
            'No active trace. Put the cursor in a function and run “Trace: Show Callers” (Ctrl+Alt+T).',
          ),
      hideAmbiguous: this.host.options().hideAmbiguous,
      matchByName: this.host.options().matchByName === true,
    });
  }

  private pushChildren(id: string): void {
    const node = this.session?.get(id);
    if (node) {
      this.host.post({ type: 'children', id, html: renderChildren(node, this.host) });
    }
  }

  /** Handle a message from the webview. */
  handle(msg: unknown): void {
    const m = msg as Record<string, unknown> | null;
    if (!m || typeof m.type !== 'string') {
      return;
    }
    const s = this.session;
    switch (m.type) {
      case 'ready':
        this.viewReady = true;
        this.push();
        return;
      case 'showGraph':
        this.host.showGraph();
        return;
      case 'toggleCode':
        if (typeof m.id === 'string') {
          if (!this.codeShown.delete(m.id)) {
            this.codeShown.add(m.id);
          }
          this.codeAll = false;
          this.host.sessionChanged(s);
        }
        return;
      case 'codeAll':
        this.codeAll = m.on === true;
        this.codeShown.clear();
        this.host.sessionChanged(s);
        return;
      case 'rendered':
        this.renderedNodes = typeof m.nodes === 'number' ? m.nodes : 0;
        return;
      case 'toggle': {
        if (!s || typeof m.id !== 'string') {
          return;
        }
        const node = s.get(m.id);
        if (!node) {
          return;
        }
        const wasLoaded = node.loaded;
        s.setOpen(m.id, m.open === true);
        if (m.open === true && !wasLoaded) {
          this.pushChildren(m.id);
        }
        return;
      }
      case 'more':
        if (s && typeof m.id === 'string' && s.showAll(m.id)) {
          this.pushChildren(m.id);
        }
        return;
      case 'focus': {
        const node = s && typeof m.id === 'string' ? s.get(m.id) : undefined;
        if (node) {
          this.trace(node.fn);
        }
        return;
      }
      case 'expandAll':
        if (s) {
          const complete = s.expandAll(EXPAND_ALL_BUDGET);
          this.push();
          if (!complete) {
            this.host.info(`trace: expanded the first ${s.size} nodes; expand the rest manually.`);
          }
        }
        return;
      case 'collapseAll':
        if (s) {
          s.collapseAll();
          this.push();
        }
        return;
      case 'matchByName':
        this.host.setMatchByName?.(m.value === true);
        this.refresh();
        return;
      case 'hideAmbiguous':
        this.host.setHideAmbiguous(m.value === true);
        this.refresh();
        return;
      case 'open':
        if (typeof m.file === 'string' && typeof m.line === 'number' && typeof m.col === 'number') {
          this.host.open({
            file: m.file,
            line: m.line,
            col: m.col,
            endLine: typeof m.endLine === 'number' ? m.endLine : undefined,
            endCol: typeof m.endCol === 'number' ? m.endCol : undefined,
          });
        }
        return;
      default:
        return;
    }
  }
}
