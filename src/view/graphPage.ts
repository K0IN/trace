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
  .edge text { fill: var(--vscode-descriptionForeground); font-size: 11px; text-anchor: middle; paint-order: stroke; stroke: var(--vscode-editor-background); stroke-width: 4px; }
  .arrow { fill: var(--vscode-descriptionForeground); }
  .node rect { fill: var(--vscode-editor-background); stroke: var(--vscode-foreground); stroke-opacity: .55; stroke-width: 1; rx: 6; }
  .node.target rect { stroke-opacity: 1; stroke-width: 2.5; }
  .node:hover rect { stroke-opacity: 1; }
  .node { cursor: pointer; }
  .node .name { fill: var(--vscode-foreground); font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; text-anchor: middle; }
  .node .where { fill: var(--vscode-descriptionForeground); font-size: 10px; text-anchor: middle; }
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
    view.k = Math.max(overview === true ? 0.1 : 0.75, Math.min(1.4, Math.min(s.w / L.width, s.h / L.height)));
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
  const draw = () => {
    vp.replaceChildren();
    if (!data || !data.nodes.length) return;
    const L = data.layouts[layout];
    const byId = {};
    data.nodes.forEach((n) => { byId[n.id] = n; });
    const gEdges = el('g', {}, vp), gNodes = el('g', {}, vp);
    data.edges.forEach((e) => {
      const a = byId[e.from], b = byId[e.to];
      if (!a || !b) return;
      const pa = L.pos[a.id], pb = L.pos[b.id];
      const g = el('g', { class: 'edge' + (e.confidence === 'ambiguous' ? ' amb' : '') }, gEdges);
      let d, mid;
      if (a.id === b.id) {
        d = 'M ' + (pa.x - 14) + ' ' + (pa.y - a.h / 2) + ' c -30 -38 58 -38 28 0';
        mid = { x: pa.x, y: pa.y - a.h / 2 - 26 };
      } else if (layout === 'path' && pb.x - b.w / 2 > pa.x + a.w / 2 + 8) {
        const x1 = pa.x + a.w / 2, x2 = pb.x - b.w / 2, c = (x2 - x1) / 2;
        d = 'M ' + x1 + ' ' + pa.y + ' C ' + (x1 + c) + ' ' + pa.y + ' ' + (x2 - c) + ' ' + pb.y + ' ' + x2 + ' ' + pb.y;
        mid = { x: (x1 + x2) / 2, y: (pa.y + pb.y) / 2 };
      } else {
        const s = clip(a, pa, pb), t = clip(b, pb, pa);
        d = 'M ' + s.x + ' ' + s.y + ' L ' + t.x + ' ' + t.y;
        mid = { x: (s.x + t.x) / 2, y: (s.y + t.y) / 2 };
      }
      el('path', { d, class: 'hit' }, g);
      el('path', { d, 'marker-end': 'url(#arrow)' }, g);
      if (e.calls.length > 1) el('text', { x: mid.x, y: mid.y - 4 }, g).textContent = '\\u00d7' + e.calls.length;
      el('title', {}, g).textContent = tip(e);
      g.addEventListener('click', () => {
        const c = e.calls[0];
        post({ type: 'open', file: e.file, line: c.line, col: c.col, endLine: c.endLine, endCol: c.endCol });
      });
    });
    data.nodes.forEach((n) => {
      const p = L.pos[n.id];
      const g = el('g', { class: 'node' + (n.target ? ' target' : ''), transform: 'translate(' + (p.x - n.w / 2) + ' ' + (p.y - n.h / 2) + ')' }, gNodes);
      el('rect', { width: n.w, height: n.h }, g);
      el('text', { class: 'name', x: n.w / 2, y: 17 }, g).textContent = n.label;
      el('text', { class: 'where', x: n.w / 2, y: 33 }, g).textContent = n.whereLabel;
      el('title', {}, g).textContent = n.name + '(' + n.params + ')\\n' + n.where + '\\nclick: open · double-click: trace this';
      g.addEventListener('click', () => post({ type: 'open', file: n.file, line: n.line, col: n.col }));
      g.addEventListener('dblclick', () => post({ type: 'focus', key: n.id }));
    });
    const L2 = data.layouts;
    info.textContent = data.nodes.length + ' functions · ' + data.edges.length + ' links · link length ' + L.length +
      ' (by path ' + L2.path.length + ' / shortest ' + L2.compact.length + ')' + (data.truncated ? ' · truncated' : '');
    document.getElementById('lp').classList.toggle('on', layout === 'path');
    document.getElementById('lc').classList.toggle('on', layout === 'compact');
    post({ type: 'rendered', nodes: data.nodes.length });
  };
  const setLayout = (l) => { layout = l; draw(); fit(); post({ type: 'layout', layout: l }); };
  document.getElementById('lp').addEventListener('click', () => setLayout('path'));
  document.getElementById('lc').addEventListener('click', () => setLayout('compact'));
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
  let drag = null;
  svg.addEventListener('mousedown', (e) => { touched = true; drag = { x: e.clientX - view.x, y: e.clientY - view.y }; svg.classList.add('drag'); });
  window.addEventListener('mousemove', (e) => { if (drag) { view.x = e.clientX - drag.x; view.y = e.clientY - drag.y; apply(); } });
  window.addEventListener('mouseup', () => { drag = null; svg.classList.remove('drag'); });
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'graph') {
      data = m.data; if (m.layout) layout = m.layout;
      touched = false; draw(); fit();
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
  <button id="fit">Fit</button>
  <span class="info" id="info">Run “Trace: Show Callers” first.</span>
</div>
<svg id="svg" xmlns="http://www.w3.org/2000/svg">
  <defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="arrow" d="M 0 0 L 10 5 L 0 10 z"/></marker></defs>
  <g id="vp"></g>
</svg>
<script nonce="${nonce}">${SCRIPT}</script>
</body></html>`;
}
