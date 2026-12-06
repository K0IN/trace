/**
 * The call graph webview page. Layout arrives precomputed (see graph.ts); this
 * script only draws SVG, pans/zooms and reports clicks. Colors are the theme's
 * own foreground / description / editor background: nothing custom.
 * No inline `style` attributes (blocked by the CSP) — classes and SVG
 * presentation via CSS only.
 */

const STYLE = `
  html, body { height: 100%; margin: 0; }
  body { font: var(--vscode-font-size, 13px) var(--vscode-font-family, sans-serif); color: var(--vscode-foreground); background: var(--vscode-editor-background); display: flex; flex-direction: column; }
  .bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 6px 10px; border-bottom: 1px solid var(--vscode-panel-border, transparent); }
  .bar button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; border-radius: 2px; padding: 3px 10px; cursor: pointer; font: inherit; }
  .bar button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .bar button.on { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .info { color: var(--vscode-descriptionForeground); margin-left: auto; }
  svg { flex: 1; width: 100%; min-height: 0; cursor: grab; }
  svg.drag { cursor: grabbing; }
  .edge path { fill: none; stroke: var(--vscode-descriptionForeground); stroke-width: 1.4; }
  .edge.amb path { stroke-dasharray: 5 4; }
  .edge .hit { stroke: transparent; stroke-width: 12; cursor: pointer; }
  .edge:hover path:not(.hit) { stroke: var(--vscode-foreground); stroke-width: 2.2; }
  .arrow { fill: var(--vscode-descriptionForeground); }
  .node rect { fill: var(--vscode-editor-background); stroke: var(--vscode-foreground); stroke-opacity: .55; stroke-width: 1; rx: 6; }
  .node.target rect { stroke-opacity: 1; stroke-width: 2.5; }
  .node:hover rect { stroke-opacity: 1; }
  .node { cursor: pointer; }
  .node .name { fill: var(--vscode-foreground); font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; }
  .node .where { fill: var(--vscode-descriptionForeground); font-size: 10px; }
  .node .rt { fill: var(--vscode-foreground); font-size: 11px; font-weight: 600; cursor: pointer; }
  .node .rt:hover { text-decoration: underline; }
  .node .cd { fill: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family, monospace); font-size: 10.5px; }
  .node .sep { stroke: var(--vscode-descriptionForeground); stroke-opacity: .35; }
  .node .code { fill: var(--vscode-foreground); font-family: var(--vscode-editor-font-family, monospace); font-size: 10.5px; white-space: pre; cursor: pointer; }
  .node .code:hover { text-decoration: underline; }
  .node .lnum { fill: var(--vscode-descriptionForeground); font-size: 9px; text-anchor: end; }
  .node .mark { fill: var(--vscode-editor-findMatchHighlightBackground, var(--vscode-editor-selectionBackground)); }
  .node .tog rect { fill: transparent; stroke: var(--vscode-descriptionForeground); stroke-width: 1; rx: 3; }
  .node .tog.on rect { fill: var(--vscode-button-background); stroke: var(--vscode-button-background); }
  .node .tog text { fill: var(--vscode-foreground); font-size: 9px; text-anchor: middle; pointer-events: none; }
  .node .tog { cursor: pointer; }
  .empty { padding: 24px; color: var(--vscode-descriptionForeground); }
`;

const SCRIPT = `
  const vscode = acquireVsCodeApi();
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.getElementById('svg');
  const vp = document.getElementById('vp');
  const info = document.getElementById('info');
  const post = (m) => vscode.postMessage(m);
  let data = null, layout = 'path';
  const view = { x: 0, y: 0, k: 1 };
  let touched = false; // the user panned/zoomed: stop auto-fitting on resize
  const el = (tag, attrs, parent) => {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  };
  const apply = () => vp.setAttribute('transform', 'translate(' + view.x + ' ' + view.y + ') scale(' + view.k + ')');
  const size = () => ({ w: svg.clientWidth || 900, h: svg.clientHeight || 600 });
  const fit = (overview) => {
    if (!data) return;
    const L = data.layouts[layout], s = size();
    // Default zoom never drops below readable (Fit shows everything): if the drawing is wider than the pane, keep
    // the traced function in view and let the user pan.
    view.k = Math.max(overview === true ? 0.1 : 0.65, Math.min(1.4, Math.min(s.w / L.width, s.h / L.height)));
    const t = data.nodes.find((n) => n.target), tp = t ? L.pos[t.id] : { x: L.width / 2, y: L.height / 2 };
    const place = (viewport, content, focus) => content * view.k <= viewport
      ? (viewport - content * view.k) / 2
      : Math.max(viewport - content * view.k, Math.min(0, viewport / 2 - focus * view.k));
    view.x = place(s.w, L.width, tp.x);
    view.y = place(s.h, L.height, tp.y);
    apply();
  };
  const clip = (n, p, q) => {
    // point on the border of node rect n (centre p) towards q
    const dx = q.x - p.x, dy = q.y - p.y;
    if (!dx && !dy) return p;
    const t = Math.min((n.w / 2) / Math.abs(dx || 1e-9), (n.h / 2) / Math.abs(dy || 1e-9));
    return { x: p.x + dx * t, y: p.y + dy * t };
  };
  const tip = (e) => e.calls.map((c) => 'L' + (c.line + 1) + '  ' + c.text + (c.guards.length ? '\\n    if ' + c.guards.join('  AND  ') : '')).join('\\n');
  const detail = document.getElementById('detail');
  const KIND = { if: 'if', else: 'else', loop: 'loop', case: 'case', default: 'default', catch: 'catch', and: '&&', or: '||', exit: 'unless exit' };
  const div = (cls, parent, text) => { const d = document.createElement('div'); if (cls) d.className = cls; if (text !== undefined) d.textContent = text; if (parent) parent.appendChild(d); return d; };
  const span = (cls, parent, text) => { const d = document.createElement('span'); d.className = cls; d.textContent = text; parent.appendChild(d); return d; };
  const showDetail = (e, from, to) => {
    detail.replaceChildren();
    detail.hidden = false;
    detail.appendChild(document.createElement('h4')).textContent = from.name + '  \\u2192  ' + to.name;
    e.calls.forEach((c) => {
      const row = div('site', detail);
      span('ln', row, 'L' + (c.line + 1));
      span('call', row, c.text);
      const conds = span('conds', row, '');
      if (!c.conds.length) span('always', conds, 'always');
      c.conds.forEach((g, i) => {
        if (i) span('and', conds, '\\u2227');
        const chip = span('chip', conds, '');
        const k = document.createElement('i'); k.textContent = KIND[g.kind] || g.kind; chip.appendChild(k);
        chip.appendChild(document.createTextNode(g.text));
        chip.addEventListener('click', (ev) => { ev.stopPropagation(); post({ type: 'open', file: e.file, line: g.line, col: 0 }); });
      });
      row.addEventListener('click', () => post({ type: 'open', file: e.file, line: c.line, col: c.col, endLine: c.endLine, endCol: c.endCol }));
    });
  };
  let selected = null;
  const draw = () => {
    vp.replaceChildren();
    detail.hidden = true; selected = null;
    if (!data || !data.nodes.length) return;
    const L = data.layouts[layout];
    const byId = {};
    data.nodes.forEach((n) => { byId[n.id] = n; });
    const edgeOf = (from, to) => data.edges.find((x) => x.from === from && x.to === to);
    const gEdges = el('g', {}, vp), gNodes = el('g', {}, vp);
    const select = (e, g) => {
      selected = e;
      gEdges.querySelectorAll('.sel').forEach((x) => x.classList.remove('sel'));
      if (g) g.classList.add('sel');
      showDetail(e, byId[e.from], byId[e.to]);
    };
    const edgeEls = new Map();
    data.edges.forEach((e) => {
      const a = byId[e.from], b = byId[e.to];
      if (!a || !b) return;
      const pa = L.pos[a.id], pb = L.pos[b.id];
      const g = el('g', { class: 'edge' + (e.confidence === 'ambiguous' ? ' amb' : '') }, gEdges);
      // Leaves the caller's card at the row that lists this call; arrives at the callee's header.
      const sy = pa.y - a.h / 2 + e.rowY, ey = pb.y - b.h / 2 + 20;
      let d, mid;
      if (a.id === b.id) {
        const x = pa.x + a.w / 2;
        d = 'M ' + x + ' ' + sy + ' C ' + (x + 50) + ' ' + sy + ' ' + (x + 50) + ' ' + (pa.y - a.h / 2 + 20) + ' ' + x + ' ' + (pa.y - a.h / 2 + 20);
        mid = { x: x + 40, y: (sy + pa.y - a.h / 2 + 20) / 2 };
      } else if (pb.x - b.w / 2 > pa.x + a.w / 2 + 8) {
        const x1 = pa.x + a.w / 2, x2 = pb.x - b.w / 2, c = Math.max(30, (x2 - x1) / 2);
        d = 'M ' + x1 + ' ' + sy + ' C ' + (x1 + c) + ' ' + sy + ' ' + (x2 - c) + ' ' + ey + ' ' + x2 + ' ' + ey;
        mid = { x: (x1 + x2) / 2, y: (sy + ey) / 2 };
      } else if (pa.x - a.w / 2 > pb.x + b.w / 2 + 8) {
        const x1 = pa.x - a.w / 2, x2 = pb.x + b.w / 2, c = Math.max(30, (x1 - x2) / 2);
        d = 'M ' + x1 + ' ' + sy + ' C ' + (x1 - c) + ' ' + sy + ' ' + (x2 + c) + ' ' + ey + ' ' + x2 + ' ' + ey;
        mid = { x: (x1 + x2) / 2, y: (sy + ey) / 2 };
      } else {
        // stacked in the same column: loop around the right-hand side
        const x1 = pa.x + a.w / 2, x2 = pb.x + b.w / 2, o = 56;
        d = 'M ' + x1 + ' ' + sy + ' C ' + (x1 + o) + ' ' + sy + ' ' + (x2 + o) + ' ' + ey + ' ' + x2 + ' ' + ey;
        mid = { x: Math.max(x1, x2) + o * 0.75, y: (sy + ey) / 2 };
      }
      el('path', { d, class: 'hit' }, g);
      el('path', { d, 'marker-end': 'url(#arrow)' }, g);
      if (e.calls.length > 1) el('text', { x: mid.x, y: mid.y - 4 }, g).textContent = '×' + e.calls.length;
      el('title', {}, g).textContent = tip(e);
      g.addEventListener('click', (ev) => { ev.stopPropagation(); select(e, g); });
      edgeEls.set(e, g);
    });
    data.nodes.forEach((n) => {
      const p = L.pos[n.id];
      const g = el('g', { class: 'node' + (n.target ? ' target' : ''), transform: 'translate(' + (p.x - n.w / 2) + ' ' + (p.y - n.h / 2) + ')' }, gNodes);
      el('rect', { width: n.w, height: n.h }, g);
      el('text', { class: 'name', x: 12, y: 17 }, g).textContent = n.label;
      el('text', { class: 'where', x: 12, y: 31 }, g).textContent = n.whereLabel;
      el('title', {}, g).textContent = n.name + '(' + n.params + ')\\n' + n.where + '\\nclick: open · double-click: trace this';
      g.addEventListener('click', () => post({ type: 'open', file: n.file, line: n.line, col: n.col }));
      g.addEventListener('dblclick', () => post({ type: 'focus', key: n.id }));
      // show / hide this function's code
      const tog = el('g', { class: 'tog' + (n.expanded ? ' on' : ''), transform: 'translate(' + (n.w - 30) + ' 7)' }, g);
      el('rect', { width: 22, height: 15 }, tog);
      el('text', { x: 11, y: 11 }, tog).textContent = '</>';
      el('title', {}, tog).textContent = n.expanded ? 'Hide code' : 'Show code';
      tog.addEventListener('click', (ev) => { ev.stopPropagation(); post({ type: 'toggleCode', id: n.id }); });
      tog.addEventListener('dblclick', (ev) => ev.stopPropagation());
      // the calls this function makes, with the conditions to reach each
      n.rows.forEach((r) => {
        const t = el('text', { class: 'rt', x: 12, y: r.y + 12 }, g);
        t.textContent = r.title;
        t.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const e = edgeOf(n.id, r.to);
          if (e) select(e, edgeEls.get(e));
        });
        t.addEventListener('dblclick', (ev) => ev.stopPropagation());
        r.lines.forEach((line, i) => { el('text', { class: 'cd', x: 20, y: r.y + 16 + 10 + i * 13 }, g).textContent = line; });
      });
      if (n.expanded) {
        if (n.rows.length) el('line', { class: 'sep', x1: 8, x2: n.w - 8, y1: n.codeY + 2, y2: n.codeY + 2 }, g);
        const c = n.code;
        if (!c || !c.available) {
          el('text', { class: 'cd', x: 12, y: n.codeY + 18 }, g).textContent = 'source not available';
        } else {
          c.lines.forEach((line, i) => {
            const y = n.codeY + 10 + i * 13;
            if (c.marks.includes(i)) el('rect', { class: 'mark', x: 6, y: y - 1, width: n.w - 12, height: 13 }, g);
            el('text', { class: 'lnum', x: 36, y: y + 9 }, g).textContent = String(c.start + i + 1);
            const t = el('text', { class: 'code', x: 42, y: y + 9, 'xml:space': 'preserve' }, g);
            t.textContent = line;
            t.addEventListener('click', (ev) => { ev.stopPropagation(); post({ type: 'open', file: n.file, line: c.start + i, col: 0 }); });
            t.addEventListener('dblclick', (ev) => ev.stopPropagation());
          });
          if (c.truncated) el('text', { class: 'cd', x: 42, y: n.codeY + 10 + c.lines.length * 13 + 9 }, g).textContent = '…';
        }
      }
    });
    const L2 = data.layouts;
    info.textContent = data.nodes.length + ' functions · ' + data.edges.length + ' links · link length ' + L.length +
      ' (by path ' + L2.path.length + ' / shortest ' + L2.compact.length + ')' + (data.truncated ? ' · truncated' : '');
    document.getElementById('lp').classList.toggle('on', layout === 'path');
    document.getElementById('lc').classList.toggle('on', layout === 'compact');
    document.getElementById('cd').classList.toggle('on', !!data.codeAll);
    post({ type: 'rendered', nodes: data.nodes.length });
  };
  const setLayout = (l) => { layout = l; draw(); fit(); post({ type: 'layout', layout: l }); };
  document.getElementById('lp').addEventListener('click', () => setLayout('path'));
  document.getElementById('lc').addEventListener('click', () => setLayout('compact'));
  const cd = document.getElementById('cd');
  cd.addEventListener('click', () => post({ type: 'codeAll', on: !(data && data.codeAll) }));
  svg.addEventListener('click', () => { if (moved) return; selected = null; detail.hidden = true; vp.querySelectorAll('.sel').forEach((x) => x.classList.remove('sel')); });
  document.getElementById('fit').addEventListener('click', () => { touched = false; fit(true); });
  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    touched = true;
    const r = svg.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
    const k = Math.max(0.1, Math.min(4, view.k * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    view.x = mx - (mx - view.x) * (k / view.k);
    view.y = my - (my - view.y) * (k / view.k);
    view.k = k; apply();
  }, { passive: false });
  let drag = null, moved = false;
  svg.addEventListener('mousedown', (e) => { touched = true; moved = false; drag = { x: e.clientX - view.x, y: e.clientY - view.y }; svg.classList.add('drag'); });
  window.addEventListener('mousemove', (e) => { if (drag) { moved = true; view.x = e.clientX - drag.x; view.y = e.clientY - drag.y; apply(); } });
  window.addEventListener('mouseup', () => { drag = null; svg.classList.remove('drag'); });
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'graph') {
      // the same trace redrawn (code shown/hidden, edit): keep the user's viewpoint
      // (the Code button changes every card's size, so that one re-fits)
      const same = data && data.root === m.data.root && !!data.codeAll === !!m.data.codeAll;
      data = m.data; if (m.layout) layout = m.layout;
      if (!same) touched = false;
      draw();
      if (!same) fit(!!data.codeAll); // all code shown: show the whole drawing
    }
  });
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { if (!touched) fit(); }).observe(svg);
  post({ type: 'ready' });
`;

export function renderGraphPage(nonce: string, cspSource: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}' ${cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">${STYLE}</style></head>
<body>
<div class="bar">
  <button id="lp" class="on" title="Columns by number of hops from the traced function">By path</button>
  <button id="lc" title="Spring layout that minimizes the total length of connections">Shortest links</button>
  <button id="cd" title="Show the code of every function (or use the &lt;/&gt; button on a card)">Code</button>
  <button id="fit">Fit</button>
  <span class="info" id="info">Run “Trace: Show Callers” first.</span>
</div>
<svg id="svg" xmlns="http://www.w3.org/2000/svg">
  <defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="arrow" d="M 0 0 L 10 5 L 0 10 z"/></marker></defs>
  <g id="vp"></g>
</svg>
<div class="detail" id="detail" hidden></div>
<script nonce="${nonce}">${SCRIPT}</script>
</body></html>`;
}
