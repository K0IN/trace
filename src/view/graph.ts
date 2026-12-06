import type { CallIndex } from '../core/callIndex';
import type { Confidence, FunctionDef } from '../core/types';

/**
 * Graph view of the caller tree: functions are nodes (a function reached by
 * several paths appears ONCE), calls are edges pointing caller → callee.
 * Layout is computed here, deterministically, so the webview only draws.
 */

export interface GraphCall {
  line: number;
  col: number;
  endLine: number;
  endCol: number;
  text: string;
  guards: string[];
  /** The same conditions with their kind, for the detail view. */
  conds: { kind: string; text: string; line: number }[];
}

export interface GraphNode {
  id: string;
  name: string;
  params: string;
  /** What is drawn on each line (clipped to fit the box); full text is in `name`/`where`. */
  label: string;
  whereLabel: string;
  where: string;
  file: string;
  line: number;
  col: number;
  /** Hops from the traced function (0 = the target). */
  depth: number;
  target: boolean;
  w: number;
  h: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  /** File of the caller, where every call in `calls` lives. */
  file: string;
  calls: GraphCall[];
  confidence: Confidence;
  /** Short condition summary drawn on the edge (`always`, `!opts.dryRun ∧ …`), wrapped to ≤ 2 lines. */
  label: string;
  labelLines: string[];
}

export interface Pos {
  x: number;
  y: number;
}

export interface LayoutResult {
  /** Node centres, shifted so the drawing starts at (pad, pad). */
  pos: Record<string, Pos>;
  width: number;
  height: number;
  /** Sum of centre-to-centre edge lengths: lower = shorter connections. */
  length: number;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated: boolean;
  layouts: { path: LayoutResult; compact: LayoutResult };
}

export interface GraphOptions {
  maxNodes: number;
  maxDepth: number;
  hideAmbiguous: boolean;
  displayPath(file: string): string;
}

const NODE_H = 42;
const PAD = 40;

const MAX_LABEL = 38;
const MAX_COND = 52;
const COND_LINE = 24;

const KIND_PREFIX: Record<string, string> = {
  else: 'else ',
  loop: 'loop ',
  case: 'case ',
  default: 'default ',
  catch: 'catch ',
};

/** Wrap at a space before COND_LINE characters; the rest (clipped) is the second line. */
function wrapLabel(text: string): string[] {
  if (text.length <= COND_LINE) {
    return [text];
  }
  const cut = text.lastIndexOf(' ', COND_LINE);
  const at = cut > 8 ? cut : COND_LINE;
  return [text.slice(0, at).trimEnd(), clipEnd(text.slice(at).trimStart(), COND_LINE)];
}

/** What must hold for the first call of an edge, outermost condition first. */
function edgeLabel(calls: GraphCall[]): string {
  const first = calls[0];
  const text = first.conds.length
    ? first.conds.map((c) => `${KIND_PREFIX[c.kind] ?? ''}${c.text}`).join(' ∧ ')
    : 'always';
  const more = calls.length > 1 ? ` (+${calls.length - 1})` : '';
  return `${clipEnd(text.replace(/\s+/g, ' '), MAX_COND)}${more}`;
}
const MAX_WHERE = 44;

/** Keep the END of a long string (file name and line matter most). */
function clipStart(s: string, max: number): string {
  return s.length > max ? `…${s.slice(s.length - max + 1)}` : s;
}

function clipEnd(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Box width from BOTH lines, so neither the name nor the path can overflow. */
function nodeWidth(label: string, whereLabel: string): number {
  return Math.min(
    420,
    Math.max(110, Math.round(Math.max(label.length * 7.4, whereLabel.length * 6.3) + 28)),
  );
}

/** Breadth-first walk up the callers of `target`, merging shared functions. */
export function buildGraph(index: CallIndex, target: FunctionDef, opts: GraphOptions): GraphData {
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  let truncated = false;

  const addNode = (fn: FunctionDef, depth: number): GraphNode => {
    const params =
      (fn.params ?? '').length > 40 ? `${(fn.params ?? '').slice(0, 39)}…` : (fn.params ?? '');
    const where = `${opts.displayPath(fn.file)}:${fn.startLine + 1}`;
    const label = clipEnd(`${fn.qualified}(${params})`, MAX_LABEL);
    const whereLabel = clipStart(where, MAX_WHERE);
    const node: GraphNode = {
      id: fn.key,
      name: fn.qualified,
      params,
      label,
      whereLabel,
      where,
      file: fn.file,
      line: fn.startLine,
      col: fn.startCol,
      depth,
      target: fn.key === target.key,
      w: nodeWidth(label, whereLabel),
      h: NODE_H,
    };
    nodes.set(fn.key, node);
    return node;
  };

  addNode(target, 0);
  const queue: FunctionDef[] = [target];
  while (queue.length > 0) {
    const fn = queue.shift() as FunctionDef;
    const depth = nodes.get(fn.key)?.depth ?? 0;
    if (depth >= opts.maxDepth) {
      if (index.callersOf(fn).length > 0) {
        truncated = true;
      }
      continue;
    }
    for (const g of index.callersOf(fn)) {
      if (opts.hideAmbiguous && g.confidence === 'ambiguous') {
        continue;
      }
      if (!nodes.has(g.caller.key)) {
        if (nodes.size >= opts.maxNodes) {
          truncated = true;
          continue;
        }
        addNode(g.caller, depth + 1);
        queue.push(g.caller);
      }
      const calls: GraphCall[] = g.edges.map((e) => ({
        line: e.site.line,
        col: e.site.col,
        endLine: e.site.endLine,
        endCol: e.site.endCol,
        text: `${e.site.receiver ? `${e.site.receiver}.` : ''}${e.site.name}${e.site.ref ? ' (reference)' : `(${e.site.args ?? ''})`}`,
        guards: e.site.guards.map((x) => x.text),
        conds: e.site.guards.map((x) => ({ kind: x.kind, text: x.text, line: x.line })),
      }));
      edges.push({
        from: g.caller.key,
        to: fn.key,
        file: g.caller.file,
        confidence: g.confidence,
        calls,
        label: edgeLabel(calls),
        labelLines: wrapLabel(edgeLabel(calls)),
      });
    }
  }

  const list = [...nodes.values()];
  // Columns are spaced to leave room for the condition written on each edge.
  const gap = Math.max(70, Math.min(300, Math.max(0, ...edges.flatMap((e) => e.labelLines.map((l) => l.length))) * 6 + 44));
  const layered = layeredLayout(list, edges, gap);
  const forced = forceLayout(list, edges, layered, 150 + (gap - 70) / 2);
  return {
    nodes: list,
    edges,
    truncated,
    layouts: { path: finish(list, edges, layered), compact: finish(list, edges, forced) },
  };
}

type Positions = Record<string, Pos>;

/**
 * "By path": one column per hop from the target (callers on the left, the
 * target on the right), rows ordered by barycentre sweeps to keep edges short
 * and uncrossed.
 */
export function layeredLayout(nodes: GraphNode[], edges: GraphEdge[], gap = 70): Positions {
  const maxDepth = Math.max(0, ...nodes.map((n) => n.depth));
  const columns: GraphNode[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const n of nodes) {
    columns[n.depth].push(n);
  }
  const neighbours = new Map<string, string[]>();
  for (const e of edges) {
    if (e.from === e.to) {
      continue;
    }
    (neighbours.get(e.from) ?? neighbours.set(e.from, []).get(e.from))?.push(e.to);
    (neighbours.get(e.to) ?? neighbours.set(e.to, []).get(e.to))?.push(e.from);
  }

  // x: deepest column leftmost.
  const pos: Positions = {};
  const rowGap = NODE_H + 18;
  let x = 0;
  for (let d = maxDepth; d >= 0; d--) {
    const colW = Math.max(0, ...columns[d].map((n) => n.w));
    x += colW / 2;
    columns[d].forEach((n, i) => {
      pos[n.id] = { x, y: (i - (columns[d].length - 1) / 2) * rowGap };
    });
    x += colW / 2 + gap;
  }

  const sweep = (d: number) => {
    const col = columns[d];
    const key = new Map<string, number>();
    for (const n of col) {
      const ys = (neighbours.get(n.id) ?? []).map((id) => pos[id].y);
      key.set(n.id, ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : pos[n.id].y);
    }
    const order = [...col].sort((a, b) => (key.get(a.id) ?? 0) - (key.get(b.id) ?? 0));
    order.forEach((n, i) => {
      pos[n.id].y = (i - (order.length - 1) / 2) * rowGap;
    });
    columns[d] = order;
  };
  for (let iter = 0; iter < 8; iter++) {
    for (let d = 0; d <= maxDepth; d++) {
      sweep(d);
    }
    for (let d = maxDepth; d >= 0; d--) {
      sweep(d);
    }
  }
  return pos;
}

/**
 * "Shortest links": Fruchterman–Reingold spring layout seeded from the
 * layered one (so it is deterministic), then rectangles are pushed apart.
 * Attraction along calls pulls connected functions together, which minimizes
 * total connection length.
 */
export function forceLayout(
  nodes: GraphNode[],
  edges: GraphEdge[],
  start: Positions,
  k = 150,
): Positions {
  const n = nodes.length;
  const pos: Positions = {};
  nodes.forEach((node, i) => {
    // tiny deterministic offset so coincident nodes can separate
    pos[node.id] = { x: start[node.id].x + (i % 3) * 0.01, y: start[node.id].y + (i % 5) * 0.01 };
  });
  if (n < 2) {
    return pos;
  }
  const iterations = 300;
  const real = edges.filter((e) => e.from !== e.to);
  for (let it = 0; it < iterations; it++) {
    const t = 40 * (1 - it / iterations) + 0.5;
    const dx = new Float64Array(n);
    const dy = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const a = pos[nodes[i].id];
      for (let j = i + 1; j < n; j++) {
        const b = pos[nodes[j].id];
        let ex = a.x - b.x;
        let ey = a.y - b.y;
        const d = Math.max(Math.hypot(ex, ey), 0.01);
        const f = (k * k) / d;
        ex /= d;
        ey /= d;
        dx[i] += ex * f;
        dy[i] += ey * f;
        dx[j] -= ex * f;
        dy[j] -= ey * f;
      }
    }
    const idx = new Map(nodes.map((nd, i) => [nd.id, i]));
    for (const e of real) {
      const i = idx.get(e.from) as number;
      const j = idx.get(e.to) as number;
      const a = pos[e.from];
      const b = pos[e.to];
      let ex = a.x - b.x;
      let ey = a.y - b.y;
      const d = Math.max(Math.hypot(ex, ey), 0.01);
      const f = (d * d) / k;
      ex /= d;
      ey /= d;
      dx[i] -= ex * f;
      dy[i] -= ey * f;
      dx[j] += ex * f;
      dy[j] += ey * f;
    }
    for (let i = 0; i < n; i++) {
      const p = pos[nodes[i].id];
      dx[i] -= p.x * 0.4;
      dy[i] -= p.y * 0.4;
      const d = Math.max(Math.hypot(dx[i], dy[i]), 0.01);
      const m = Math.min(d, t);
      p.x += (dx[i] / d) * m;
      p.y += (dy[i] / d) * m;
    }
  }
  separate(nodes, pos);
  return pos;
}

/** Push overlapping node rectangles apart along their smaller overlap axis. */
function separate(nodes: GraphNode[], pos: Positions): void {
  const gap = 14;
  for (let pass = 0; pass < 80; pass++) {
    let moved = false;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = pos[nodes[i].id];
        const b = pos[nodes[j].id];
        const ox = (nodes[i].w + nodes[j].w) / 2 + gap - Math.abs(a.x - b.x);
        const oy = (nodes[i].h + nodes[j].h) / 2 + gap - Math.abs(a.y - b.y);
        if (ox <= 0 || oy <= 0) {
          continue;
        }
        moved = true;
        if (ox < oy) {
          const s = a.x <= b.x ? -1 : 1;
          a.x += (s * ox) / 2;
          b.x -= (s * ox) / 2;
        } else {
          const s = a.y <= b.y ? -1 : 1;
          a.y += (s * oy) / 2;
          b.y -= (s * oy) / 2;
        }
      }
    }
    if (!moved) {
      return;
    }
  }
}

export function totalLength(edges: GraphEdge[], pos: Positions): number {
  let sum = 0;
  for (const e of edges) {
    if (e.from !== e.to) {
      sum += Math.hypot(pos[e.from].x - pos[e.to].x, pos[e.from].y - pos[e.to].y);
    }
  }
  return Math.round(sum);
}

function finish(nodes: GraphNode[], edges: GraphEdge[], pos: Positions): LayoutResult {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const nd of nodes) {
    const p = pos[nd.id];
    minX = Math.min(minX, p.x - nd.w / 2);
    maxX = Math.max(maxX, p.x + nd.w / 2);
    minY = Math.min(minY, p.y - nd.h / 2);
    maxY = Math.max(maxY, p.y + nd.h / 2);
  }
  const out: Positions = {};
  for (const nd of nodes) {
    out[nd.id] = {
      x: Math.round((pos[nd.id].x - minX + PAD) * 10) / 10,
      y: Math.round((pos[nd.id].y - minY + PAD) * 10) / 10,
    };
  }
  return {
    pos: out,
    width: Math.ceil(maxX - minX + PAD * 2),
    height: Math.ceil(maxY - minY + PAD * 2),
    length: totalLength(edges, out),
  };
}
