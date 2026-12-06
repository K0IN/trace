import type { CallIndex } from '../core/callIndex';
import type { Confidence, FunctionDef } from '../core/types';

/**
 * Graph view of the caller tree: functions are cards (a function reached by
 * several paths appears ONCE), calls are edges pointing caller → callee.
 * Each card lists the calls it makes with the conditions that must hold to
 * reach them, and can show its source. Layout is computed here,
 * deterministically, so the webview only draws.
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

/** One outgoing call (edge) as listed inside its caller's card. */
export interface CardRow {
  to: string;
  title: string;
  /** Wrapped text lines: `L14  cond ∧ cond` per call. */
  lines: string[];
  /** Offset of the row's top inside the card. */
  y: number;
  h: number;
}

export interface CardCode {
  /** 0-based line of the first shown line. */
  start: number;
  lines: string[];
  /** Indexes into `lines` that hold an outgoing call. */
  marks: number[];
  truncated: boolean;
  /** False when the source could not be read. */
  available: boolean;
}

export interface GraphNode {
  id: string;
  name: string;
  params: string;
  /** What is drawn on each line (clipped to fit the card); full text is in `name`/`where`. */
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
  /** Calls this function makes (within the graph) with their conditions. */
  rows: CardRow[];
  expanded: boolean;
  code?: CardCode;
  /** Offset of the code block's top inside the card. */
  codeY: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  /** File of the caller, where every call in `calls` lives. */
  file: string;
  calls: GraphCall[];
  confidence: Confidence;
  /** Offset (from the caller card's top) of the row this edge starts at. */
  rowY: number;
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
  /** Id of the traced function, so the page can tell a new trace from a redraw. */
  root: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated: boolean;
  /** Every card shows its code. */
  codeAll: boolean;
  layouts: { path: LayoutResult; compact: LayoutResult };
}

export interface GraphOptions {
  maxNodes: number;
  maxDepth: number;
  hideAmbiguous: boolean;
  displayPath(file: string): string;
  /** Source text of a file (for the code view); undefined when unreadable. */
  source?(file: string): string | undefined;
  /** Ids of the cards that show their code. */
  expanded?: ReadonlySet<string>;
  codeAll?: boolean;
}

const PAD = 40;
export const CARD_W = 320;
export const CARD_W_CODE = 540;
const HEAD_H = 40;
const TITLE_H = 16;
const COND_LH = 13;
const ROW_GAP = 6;
const CODE_LH = 13;
const MAX_CODE = 28;
const MAX_CALLS = 3;
const MAX_CALL_LINES = 3;
const COL_GAP = 90;
const ROW_SPACING = 22;

const NAME_PX = 7.3;
const WHERE_PX = 6;
const COND_PX = 6.4;
const CODE_PX = 6.3;

const KIND_PREFIX: Record<string, string> = {
  else: 'else ',
  loop: 'loop ',
  case: 'case ',
  default: 'default ',
  catch: 'catch ',
};

/** Keep the END of a long string (file name and line matter most). */
function clipStart(s: string, max: number): string {
  return s.length > max ? `…${s.slice(s.length - max + 1)}` : s;
}

function clipEnd(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Word-wrap `text` to `width` characters, at most `maxLines` lines (the last one clipped). */
export function wrap(text: string, width: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  const lines: string[] = [];
  let cur = '';
  for (let word of words) {
    while (word.length > width) {
      if (cur) {
        lines.push(cur);
        cur = '';
      }
      lines.push(word.slice(0, width));
      word = word.slice(width);
    }
    if (cur && cur.length + 1 + word.length > width) {
      lines.push(cur);
      cur = word;
    } else {
      cur = cur ? `${cur} ${word}` : word;
    }
  }
  if (cur) {
    lines.push(cur);
  }
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[maxLines - 1] = clipEnd(`${kept[maxLines - 1]} …`, width);
    return kept;
  }
  return lines;
}

function condText(call: GraphCall): string {
  return call.conds.length
    ? call.conds.map((c) => `${KIND_PREFIX[c.kind] ?? ''}${c.text}`).join(' ∧ ')
    : 'always';
}

/** The function's own source, dedented, with the lines that hold outgoing calls marked. */
function codeOf(
  fn: FunctionDef,
  text: string | undefined,
  callLines: ReadonlySet<number>,
  chars: number,
): CardCode {
  if (text === undefined) {
    return { start: fn.startLine, lines: [], marks: [], truncated: false, available: false };
  }
  const end = Math.min(fn.endLine, fn.startLine + MAX_CODE - 1);
  const raw = text
    .split(/\r?\n/)
    .slice(fn.startLine, end + 1)
    .map((l) => l.replace(/\t/g, '  ').trimEnd());
  // Dedent by the indentation of the function's first line, keeping the body's own nesting.
  const base = raw.length ? raw[0].length - raw[0].trimStart().length : 0;
  const lines = raw.map((l) => {
    const own = l.length - l.trimStart().length;
    return clipEnd(l.slice(Math.min(base, own)), chars);
  });
  const marks: number[] = [];
  lines.forEach((_, i) => {
    if (callLines.has(fn.startLine + i)) {
      marks.push(i);
    }
  });
  return { start: fn.startLine, lines, marks, truncated: end < fn.endLine, available: true };
}

/** Breadth-first walk up the callers of `target`, merging shared functions. */
export function buildGraph(index: CallIndex, target: FunctionDef, opts: GraphOptions): GraphData {
  const nodes = new Map<string, GraphNode>();
  const defs = new Map<string, FunctionDef>();
  const edges: GraphEdge[] = [];
  let truncated = false;

  const addNode = (fn: FunctionDef, depth: number): GraphNode => {
    const expanded = opts.codeAll === true || opts.expanded?.has(fn.key) === true;
    const w = expanded ? CARD_W_CODE : CARD_W;
    const params = fn.params ?? '';
    const where = `${opts.displayPath(fn.file)}:${fn.startLine + 1}`;
    const node: GraphNode = {
      id: fn.key,
      name: fn.qualified,
      params,
      label: clipEnd(`${fn.qualified}(${params})`, Math.floor((w - 44) / NAME_PX)),
      whereLabel: clipStart(where, Math.floor((w - 24) / WHERE_PX)),
      where,
      file: fn.file,
      line: fn.startLine,
      col: fn.startCol,
      depth,
      target: fn.key === target.key,
      w,
      h: HEAD_H,
      rows: [],
      expanded,
      codeY: HEAD_H,
    };
    nodes.set(fn.key, node);
    defs.set(fn.key, fn);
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
        rowY: 0,
      });
    }
  }

  // Each card lists its outgoing calls with their conditions, and optionally its code.
  const list = [...nodes.values()];
  for (const node of list) {
    const out = edges
      .filter((e) => e.from === node.id)
      .sort((a, b) => a.calls[0].line - b.calls[0].line);
    const chars = Math.floor((node.w - 28) / COND_PX);
    let y = HEAD_H;
    const callLines = new Set<number>();
    for (const e of out) {
      const lines: string[] = [];
      e.calls.slice(0, MAX_CALLS).forEach((c) => {
        lines.push(...wrap(`L${c.line + 1}  ${condText(c)}`, chars, MAX_CALL_LINES));
      });
      if (e.calls.length > MAX_CALLS) {
        lines.push(`+${e.calls.length - MAX_CALLS} more calls (click the arrow)`);
      }
      for (const c of e.calls) {
        callLines.add(c.line);
      }
      const to = nodes.get(e.to);
      const title = `→ ${e.to === node.id ? 'itself' : (to?.name ?? '')}${e.calls.length > 1 ? `  ×${e.calls.length}` : ''}`;
      const h = TITLE_H + lines.length * COND_LH + ROW_GAP;
      node.rows.push({ to: e.to, title, lines, y, h });
      e.rowY = y + TITLE_H / 2;
      y += h;
    }
    node.codeY = y;
    if (node.expanded) {
      const fn = defs.get(node.id) as FunctionDef;
      node.code = codeOf(
        fn,
        opts.source?.(fn.file),
        callLines,
        Math.floor((node.w - 56) / CODE_PX),
      );
      const shown = node.code.available ? node.code.lines.length + (node.code.truncated ? 1 : 0) : 1;
      y += 10 + shown * CODE_LH + 6;
    }
    node.h = Math.max(HEAD_H + 6, y + (node.rows.length && !node.expanded ? 2 : 0));
  }

  const layered = layeredLayout(list, edges);
  const forced = forceLayout(list, edges, layered);
  return {
    root: target.key,
    nodes: list,
    edges,
    truncated,
    codeAll: opts.codeAll === true,
    layouts: { path: finish(list, edges, layered), compact: finish(list, edges, forced) },
  };
}

type Positions = Record<string, Pos>;

/**
 * "By path": one column per hop from the target (callers on the left, the
 * target on the right), rows ordered by barycentre sweeps to keep edges short
 * and uncrossed. Cards have different heights, so a column is stacked by them.
 */
export function layeredLayout(nodes: GraphNode[], edges: GraphEdge[], gap = COL_GAP): Positions {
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

  const pos: Positions = {};
  const stack = (col: GraphNode[]) => {
    const total = col.reduce((s, n) => s + n.h, 0) + ROW_SPACING * Math.max(0, col.length - 1);
    let y = -total / 2;
    for (const n of col) {
      pos[n.id].y = y + n.h / 2;
      y += n.h + ROW_SPACING;
    }
  };

  // x: deepest column leftmost.
  let x = 0;
  for (let d = maxDepth; d >= 0; d--) {
    const colW = Math.max(0, ...columns[d].map((n) => n.w));
    x += colW / 2;
    for (const n of columns[d]) {
      pos[n.id] = { x, y: 0 };
    }
    stack(columns[d]);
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
    columns[d] = order;
    stack(order);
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
  k = 260,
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
  const idx = new Map(nodes.map((nd, i) => [nd.id, i]));
  for (let it = 0; it < iterations; it++) {
    const t = 60 * (1 - it / iterations) + 0.5;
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
  const gap = 18;
  for (let pass = 0; pass < 120; pass++) {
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
