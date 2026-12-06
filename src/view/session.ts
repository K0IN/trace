import type { CallIndex } from '../core/callIndex';
import type { DroppedCalls } from '../core/callIndex';
import type { CallerGroup, FunctionDef, Guard } from '../core/types';

export interface SessionOptions {
  /** Drop name-based multi-candidate matches instead of showing them dimmed. */
  hideAmbiguous: boolean;
  /** Count same-named functions as callers when the target can't be told. */
  matchByName?: boolean;
  /** Callers rendered per node before a "show all" row appears. */
  pageSize: number;
}

export interface TraceNode {
  /** Path id within the session, e.g. `0.3.1`. */
  id: string;
  parentId: string | undefined;
  fn: FunctionDef;
  /** How this node calls its parent (undefined for the root). */
  group: CallerGroup | undefined;
  /** Already an ancestor in this chain: shown, not expanded (call cycle). */
  recursive: boolean;
  /** Number of callers this node would expand to. */
  callerCount: number;
  /** Ambiguous callers hidden by the `hideAmbiguous` option. */
  hiddenCount: number;
  /** Calls to this name that exist but could not be attributed to any function. */
  dropped: DroppedCalls | undefined;
  loaded: boolean;
  open: boolean;
  /** Children created so far (a prefix of all callers when paged). */
  children: TraceNode[];
  /** Callers not yet materialized because of paging. */
  remaining: number;
  /** Function keys from the root down to this node. */
  chain: readonly string[];
}

/**
 * Lazily-expanded caller tree for one traced function.
 *
 * Nothing is computed until a node is opened, so tracing a hub function with
 * thousands of transitive callers costs one level, not the whole tree.
 */
export class TraceSession {
  readonly root: TraceNode;
  /** False when the last expand-all stopped at its node budget. */
  complete = true;
  private byId = new Map<string, TraceNode>();

  constructor(
    readonly index: CallIndex,
    target: FunctionDef,
    readonly opts: SessionOptions,
    /** Conditions to reach the traced line inside `target`, when line-tracing. */
    readonly lineGuards?: { line: number; guards: Guard[] },
  ) {
    this.root = this.makeNode('0', undefined, target, undefined, [target.key]);
    this.expand(this.root.id);
  }

  get(id: string): TraceNode | undefined {
    return this.byId.get(id);
  }

  private visibleGroups(fn: FunctionDef): { groups: CallerGroup[]; hidden: number } {
    const all = this.index.callersOf(fn);
    if (!this.opts.hideAmbiguous) {
      return { groups: all, hidden: 0 };
    }
    const groups = all.filter((g) => g.confidence !== 'ambiguous');
    return { groups, hidden: all.length - groups.length };
  }

  private makeNode(
    id: string,
    parentId: string | undefined,
    fn: FunctionDef,
    group: CallerGroup | undefined,
    chain: readonly string[],
  ): TraceNode {
    const recursive = chain.indexOf(fn.key) !== chain.length - 1;
    const { groups, hidden } = recursive ? { groups: [], hidden: 0 } : this.visibleGroups(fn);
    const node: TraceNode = {
      id,
      parentId,
      fn,
      group,
      recursive,
      callerCount: groups.length,
      hiddenCount: hidden,
      dropped: recursive ? undefined : this.index.droppedCalls(fn),
      loaded: false,
      open: false,
      children: [],
      remaining: 0,
      chain,
    };
    this.byId.set(id, node);
    return node;
  }

  /** Open a node, creating its children on first use. */
  expand(id: string): TraceNode | undefined {
    const node = this.byId.get(id);
    if (!node || node.recursive) {
      return node;
    }
    node.open = true;
    if (!node.loaded) {
      node.loaded = true;
      this.materialize(node, this.opts.pageSize);
    }
    return node;
  }

  /** Show every caller of a node whose list was paged. */
  showAll(id: string): TraceNode | undefined {
    const node = this.byId.get(id);
    if (!node) {
      return undefined;
    }
    this.materialize(node, Number.MAX_SAFE_INTEGER);
    return node;
  }

  setOpen(id: string, open: boolean): void {
    const node = this.byId.get(id);
    if (!node) {
      return;
    }
    if (open) {
      this.expand(id);
    } else {
      node.open = false;
    }
  }

  private materialize(node: TraceNode, limit: number): void {
    const { groups } = this.visibleGroups(node.fn);
    const start = node.children.length;
    const end = Math.min(groups.length, Math.max(start, limit));
    for (let i = start; i < end; i++) {
      const g = groups[i];
      const child = this.makeNode(`${node.id}.${i}`, node.id, g.caller, g, [
        ...node.chain,
        g.caller.key,
      ]);
      node.children.push(child);
    }
    node.remaining = groups.length - end;
  }

  /**
   * Open every node breadth-first until `budget` nodes exist, so "expand all"
   * on a huge graph stops instead of hanging the UI. Returns true when the
   * whole tree was opened.
   */
  expandAll(budget: number): boolean {
    this.complete = this.expandAllInner(budget);
    return this.complete;
  }

  private expandAllInner(budget: number): boolean {
    const queue: TraceNode[] = [this.root];
    let created = this.byId.size;
    while (queue.length > 0) {
      const node = queue.shift() as TraceNode;
      if (node.recursive || node.callerCount === 0) {
        continue;
      }
      if (created >= budget) {
        return false;
      }
      this.expand(node.id);
      created = this.byId.size;
      queue.push(...node.children);
    }
    return true;
  }

  collapseAll(): void {
    for (const n of this.byId.values()) {
      n.open = false;
    }
    this.root.open = true;
  }

  /**
   * Position-independent identity of a node: the names of the functions on
   * its chain. Function keys embed line numbers and change on every edit, so
   * they cannot be used to find "the same node" after a re-index.
   */
  signature(node: TraceNode): string {
    const parts: string[] = [];
    for (
      let n: TraceNode | undefined = node;
      n;
      n = n.parentId ? this.byId.get(n.parentId) : undefined
    ) {
      parts.push(`${n.fn.file}::${n.fn.qualified}`);
    }
    return parts.reverse().join('\u0000');
  }

  /** Signatures of every open node — survives a re-index. */
  openPaths(): string[] {
    const out: string[] = [];
    for (const n of this.byId.values()) {
      if (n.open && !n.recursive && n.id !== this.root.id) {
        out.push(this.signature(n));
      }
    }
    return out;
  }

  /** Signatures of nodes the user collapsed after they had been loaded. */
  closedPaths(): string[] {
    const out: string[] = [];
    for (const n of this.byId.values()) {
      if (n.loaded && !n.open && !n.recursive && n.callerCount > 0 && n.id !== this.root.id) {
        out.push(this.signature(n));
      }
    }
    return out;
  }

  /** Collapse the nodes recorded by {@link closedPaths} where they still exist. */
  applyClosed(paths: readonly string[]): void {
    const closed = new Set(paths);
    for (const n of this.byId.values()) {
      if (n.loaded && closed.has(this.signature(n))) {
        n.open = false;
      }
    }
  }

  /** Re-open the nodes recorded by {@link openPaths} where they still exist. */
  restoreOpen(paths: readonly string[], budget = 1500): void {
    const wanted = new Set(paths);
    const visit = (node: TraceNode) => {
      if (this.byId.size >= budget) {
        return;
      }
      if (wanted.has(this.signature(node))) {
        this.expand(node.id);
        node.children.forEach(visit);
      }
    };
    this.root.children.forEach(visit);
  }

  /** Total nodes materialized so far. */
  get size(): number {
    return this.byId.size;
  }
}
