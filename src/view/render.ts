import type { CallEdge, Confidence, Guard, GuardKind } from '../core/types';
import type { TraceNode, TraceSession } from './session';

/**
 * Pure HTML rendering for the call tree. Everything user-controlled (names,
 * conditions, paths) goes through {@link esc}; the page itself only needs a
 * nonce-protected script and style.
 */

export interface RenderEnv {
  /** Path shown next to a function (workspace-relative where possible). */
  displayPath(file: string): string;
}

const MAX_SITES_SHOWN = 8;

export function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const KIND_LABEL: Record<GuardKind, string> = {
  if: 'if',
  else: 'else',
  loop: 'loop',
  case: 'case',
  default: 'default',
  catch: 'catch',
  and: '&&',
  or: '||',
  exit: 'unless exit',
};

function guardChips(guards: readonly Guard[], file: string): string {
  if (guards.length === 0) {
    return '<span class="always">always</span>';
  }
  return guards
    .map(
      (g) =>
        `<span class="g g-${g.kind}" data-act="open" data-file="${esc(file)}" data-line="${g.line}" data-col="0" ` +
        `title="${esc(KIND_LABEL[g.kind])} · line ${g.line + 1}">` +
        `<i>${esc(KIND_LABEL[g.kind])}</i>${esc(g.text)}</span>`,
    )
    .join('<span class="and">∧</span>');
}

function siteRow(edge: CallEdge): string {
  const s = edge.site;
  const amb = edge.confidence === 'ambiguous' ? ' amb' : '';
  return (
    `<div class="site${amb}" data-act="open" data-file="${esc(s.file)}" data-line="${s.line}" ` +
    `data-col="${s.col}" data-endline="${s.endLine}" data-endcol="${s.endCol}" ` +
    `title="${esc(s.receiver ? `${s.receiver}.${s.name}` : s.name)}() — click to jump">` +
    `<span class="ln">L${s.line + 1}</span>` +
    `<span class="body"><span class="call">${esc(s.receiver ? `${s.receiver}.${s.name}` : s.name)}${s.ref ? '' : `(${esc(s.args ?? '')})`}</span>` +
    `<span class="guards">${guardChips(s.guards, s.file)}</span></span></div>`
  );
}

const CONFIDENCE_HINT: Record<Confidence, string> = {
  exact: '',
  likely: 'Resolved by name; no type information, so another same-named method is possible.',
  ambiguous: 'Several functions share this name and the call cannot be narrowed down.',
};

export function renderNode(node: TraceNode, env: RenderEnv): string {
  const fn = node.fn;
  const expandable = !node.recursive && node.callerCount > 0;
  const conf = node.group?.confidence ?? 'exact';

  const toggle = expandable
    ? `<span class="tw" data-act="toggle" role="button" tabindex="0" aria-label="expand callers">${node.open ? '▾' : '▸'}</span>`
    : '<span class="tw none"></span>';

  const badges: string[] = [];
  if (node.recursive) {
    badges.push(
      '<span class="badge rec" title="Already on this call chain (recursion / cycle)">↺ recursive</span>',
    );
  } else if (node.callerCount === 0) {
    badges.push(
      `<span class="badge entry" title="Nothing calls this function">${
        node.hiddenCount > 0 ? `only ambiguous callers (${node.hiddenCount} hidden)` : 'entry point'
      }</span>`,
    );
  } else {
    badges.push(
      `<span class="badge count">${node.callerCount} caller${node.callerCount === 1 ? '' : 's'}</span>`,
    );
  }
  if (node.group && node.group.edges.length > 1) {
    badges.push(`<span class="badge calls">${node.group.edges.length} calls</span>`);
  }
  if (conf !== 'exact') {
    badges.push(
      `<span class="badge ${conf}" title="${esc(CONFIDENCE_HINT[conf])}">${conf === 'ambiguous' ? '? ambiguous' : '~ inferred'}</span>`,
    );
  }

  const edges = node.group?.edges ?? [];
  const shown = edges.slice(0, MAX_SITES_SHOWN);
  const extra = edges.slice(MAX_SITES_SHOWN);
  const sites =
    edges.length === 0
      ? ''
      : `<div class="sites">${shown.map(siteRow).join('')}` +
        (extra.length > 0
          ? `<details class="more-sites"><summary>${extra.length} more call${extra.length === 1 ? '' : 's'}</summary>${extra
              .map(siteRow)
              .join('')}</details>`
          : '') +
        `</div>`;

  const children = node.open ? renderChildren(node, env) : '';
  const cls = [
    'node',
    node.open ? 'open' : '',
    node.recursive ? 'recursive' : '',
    conf === 'ambiguous' ? 'amb' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    `<div class="${cls}" data-id="${esc(node.id)}" data-loaded="${node.loaded ? 1 : 0}">` +
    `<div class="row">${toggle}` +
    `<span class="fn" data-act="open" data-file="${esc(fn.file)}" data-line="${fn.startLine}" data-col="${fn.startCol}" ` +
    `title="${esc(fn.qualified)}(${esc(fn.params ?? '')}) — ${esc(env.displayPath(fn.file))}:${fn.startLine + 1}">${esc(fn.qualified)}</span>` +
    `<span class="params">(${esc(fn.params ?? '')})</span>` +
    `<span class="where">${esc(env.displayPath(fn.file))}</span>${badges.join('')}` +
    `<span class="focus" data-act="focus" role="button" tabindex="0" title="Trace this function instead">⌖</span>` +
    `</div>${sites}` +
    `<div class="children">${children}</div>` +
    `</div>`
  );
}

function droppedNote(node: TraceNode): string | undefined {
  const d = node.dropped;
  if (!d) {
    return undefined;
  }
  return `+ ${d.sites} call${d.sites === 1 ? '' : 's'} to ${node.fn.name}() not attributed — the name is shared by ${d.candidates} functions (tick “match by name” to count them anyway)`;
}

/** HTML for a node's children (plus the "show all" row when paged). */
export function renderChildren(node: TraceNode, env: RenderEnv): string {
  let html = node.children.map((c) => renderNode(c, env)).join('');
  if (node.remaining > 0) {
    html += `<div class="more" data-act="more" role="button" tabindex="0">… ${node.remaining} more caller${node.remaining === 1 ? '' : 's'} — show all</div>`;
  }
  const note = droppedNote(node);
  if (note) {
    html += `<div class="hidden-note" title="Without type information these cannot be told apart.">${esc(note)}</div>`;
  }
  if (node.hiddenCount > 0 && node.callerCount > 0) {
    html += `<div class="hidden-note">${node.hiddenCount} ambiguous caller${node.hiddenCount === 1 ? '' : 's'} hidden</div>`;
  }
  return html;
}

/**
 * The tree body: the traced function's callers (the function itself is in the
 * header). The root's children live in a real `.node` so paging, "show all" and
 * the `children` reply address it like any other node.
 */
export function renderTree(session: TraceSession, env: RenderEnv): string {
  const root = session.root;
  if (root.callerCount === 0) {
    const note = droppedNote(root);
    return renderEmpty(
      note
        ? `No callers could be attributed. ${note.replace(/^\+ /, '')}, so any callers are indistinguishable by name.`
        : root.hiddenCount > 0
          ? `Only ambiguous callers found (${root.hiddenCount} hidden). Untick “hide ambiguous” to see them.`
          : 'No callers found in the workspace. This is an entry point, or it is only reached dynamically (callbacks, reflection, framework hooks) or from files that are not indexed.',
    );
  }
  return (
    `<div class="node root open" data-id="${esc(root.id)}" data-loaded="1">` +
    `<div class="children">${renderChildren(root, env)}</div></div>`
  );
}

export function renderHeader(session: TraceSession, env: RenderEnv): string {
  const fn = session.root.fn;
  let html =
    `<div class="title"><span class="fn" data-act="open" data-file="${esc(fn.file)}" data-line="${fn.startLine}" ` +
    `data-col="${fn.startCol}">${esc(fn.qualified)}</span>` +
    `<span class="params">(${esc(fn.params ?? '')})</span>` +
    `<span class="where">${esc(env.displayPath(fn.file))}:${fn.startLine + 1}</span>` +
    `<span class="badge count">${session.root.callerCount} caller${session.root.callerCount === 1 ? '' : 's'}</span></div>`;
  if (!session.complete) {
    html += `<div class="hidden-note">Large trace: showing the first ${session.size} nodes. Expand the rest manually.</div>`;
  }
  const lg = session.lineGuards;
  if (lg) {
    html +=
      lg.guards.length === 0
        ? `<div class="linebox"><div class="lead">Line ${lg.line + 1}: unconditional within this function</div></div>`
        : `<div class="linebox"><div class="lead">To reach line ${lg.line + 1}:</div>` +
          `<div class="guards">${guardChips(lg.guards, fn.file)}</div></div>`;
  }
  return html;
}

export function renderEmpty(message: string): string {
  return `<div class="empty">${esc(message)}</div>`;
}

/**
 * Deliberately unstyled: only the theme's own foreground, description
 * foreground, list hover and focus colors. No backgrounds, no accent colors,
 * so it looks like any other VS Code view in any theme.
 */
export const STYLE = `
  body { font: var(--vscode-font-size, 13px)/1.5 var(--vscode-font-family, sans-serif); color: var(--vscode-foreground); padding: 0 8px 24px; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 6px 0; }
  .toolbar button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; border-radius: 2px; padding: 3px 10px; cursor: pointer; font: inherit; }
  .toolbar button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .toolbar label { margin-left: auto; color: var(--vscode-descriptionForeground); display: flex; gap: 4px; align-items: center; cursor: pointer; }
  .title { padding: 6px 0 2px; font-weight: 600; }
  .linebox { margin: 2px 0 6px; }
  .lead { color: var(--vscode-descriptionForeground); }
  .fn, .where, .params { overflow-wrap: anywhere; min-width: 0; }
  .fn { cursor: pointer; font-family: var(--vscode-editor-font-family, monospace); }
  .fn:hover { text-decoration: underline; }
  .params { color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family, monospace); }
  .body { display: flex; flex-direction: column; min-width: 0; }
  .call { font-family: var(--vscode-editor-font-family, monospace); overflow-wrap: anywhere; }
  .where { color: var(--vscode-descriptionForeground); margin-left: 8px; }
  .children { margin-left: 8px; padding-left: 8px; border-left: 1px solid var(--vscode-tree-indentGuidesStroke, transparent); }
  .node:not(.open) > .children { display: none; }
  .node.root > .children { margin-left: 0; padding-left: 0; border-left: 0; }
  .row { display: flex; align-items: baseline; flex-wrap: wrap; padding-top: 2px; }
  .tw { width: 16px; flex: none; cursor: pointer; color: var(--vscode-descriptionForeground); user-select: none; text-align: center; }
  .tw.none { cursor: default; }
  .sites { margin: 0 0 3px 16px; }
  .site { display: flex; gap: 8px; align-items: baseline; padding: 1px 4px; cursor: pointer; }
  .site:hover { background: var(--vscode-list-hoverBackground); }
  .ln { flex: none; min-width: 3.2em; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family, monospace); }
  .guards { display: flex; flex-wrap: wrap; gap: 0 6px; align-items: baseline; }
  .always { color: var(--vscode-descriptionForeground); font-style: italic; }
  .g { font-family: var(--vscode-editor-font-family, monospace); }
  .g:hover { text-decoration: underline; }
  .g i { font-style: italic; color: var(--vscode-descriptionForeground); margin-right: 4px; }
  .and { color: var(--vscode-descriptionForeground); }
  .badge { margin-left: 8px; color: var(--vscode-descriptionForeground); }
  .node.amb > .row .fn, .node.amb > .sites { opacity: .7; }
  .focus { margin-left: auto; padding-left: 8px; cursor: pointer; opacity: 0; color: var(--vscode-descriptionForeground); }
  .row:hover .focus, .focus:focus { opacity: 1; }
  .more, .hidden-note { margin: 2px 0 2px 16px; color: var(--vscode-descriptionForeground); }
  .more { cursor: pointer; text-decoration: underline; }
  .hidden-note { font-style: italic; }
  details.more-sites summary { cursor: pointer; color: var(--vscode-descriptionForeground); padding: 1px 4px; }
  .empty { color: var(--vscode-descriptionForeground); padding: 12px 2px; line-height: 1.6; }
  .legend { color: var(--vscode-descriptionForeground); margin-top: 14px; }
  [data-act]:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
`;

export const CLIENT_SCRIPT = `
  const vscode = acquireVsCodeApi();
  const tree = document.getElementById('tree');
  const header = document.getElementById('header');
  const hide = document.getElementById('hideAmbiguous');
  const byName = document.getElementById('matchByName');
  const post = (m) => vscode.postMessage(m);
  const reportRendered = () => post({ type: 'rendered', nodes: tree.querySelectorAll('.node').length });
  const setOpen = (node, open) => {
    node.classList.toggle('open', open);
    const tw = node.querySelector(':scope > .row > .tw');
    if (tw && !tw.classList.contains('none')) tw.textContent = open ? '▾' : '▸';
  };
  const activate = (el) => {
    const act = el.dataset.act;
    const node = el.closest('.node');
    if (act === 'toggle' && node) {
      const open = !node.classList.contains('open');
      if (open && node.dataset.loaded !== '1') { post({ type: 'toggle', id: node.dataset.id, open: true }); }
      else { setOpen(node, open); post({ type: 'toggle', id: node.dataset.id, open }); }
    } else if (act === 'open') {
      post({ type: 'open', file: el.dataset.file, line: +el.dataset.line, col: +el.dataset.col,
             endLine: el.dataset.endline === undefined ? undefined : +el.dataset.endline,
             endCol: el.dataset.endcol === undefined ? undefined : +el.dataset.endcol });
    } else if (act === 'focus' && node) post({ type: 'focus', id: node.dataset.id });
    else if (act === 'more' && node) post({ type: 'more', id: node.dataset.id });
    else if (act === 'expandAll') post({ type: 'expandAll' });
    else if (act === 'collapseAll') post({ type: 'collapseAll' });
    else if (act === 'showGraph') post({ type: 'showGraph' });
  };
  document.addEventListener('click', (e) => { const el = e.target.closest('[data-act]'); if (el) activate(el); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = e.target.closest && e.target.closest('[data-act]');
    if (el) { e.preventDefault(); activate(el); }
  });
  hide.addEventListener('change', () => post({ type: 'hideAmbiguous', value: hide.checked }));
  byName.addEventListener('change', () => post({ type: 'matchByName', value: byName.checked }));
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'render') {
      const y = window.scrollY;
      header.innerHTML = m.header; tree.innerHTML = m.tree; hide.checked = !!m.hideAmbiguous; byName.checked = !!m.matchByName;
      window.scrollTo(0, y);
      reportRendered();
    } else if (m.type === 'children') {
      const node = tree.querySelector('.node[data-id="' + m.id + '"]');
      if (!node) return;
      node.querySelector(':scope > .children').innerHTML = m.html;
      node.dataset.loaded = '1';
      setOpen(node, true);
      reportRendered();
    }
  });
  post({ type: 'ready' });
`;

export function renderPage(nonce: string, cspSource: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}' ${cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">${STYLE}</style></head>
<body>
<div class="toolbar">
  <button data-act="expandAll" title="Expand every caller chain (bounded)">Expand all</button>
  <button data-act="collapseAll">Collapse all</button>
  <button data-act="showGraph" title="Open the call graph in an editor tab">Graph</button>
  <label title="Hide callers that can only be matched by name among several candidates"><input type="checkbox" id="hideAmbiguous"> hide ambiguous</label>
  <label title="Fuzzy: at every level, count same-named functions as callers when the target is unclear, and functions passed as values (handlers, callbacks) as calls"><input type="checkbox" id="matchByName"> match by name</label>
</div>
<div id="header"></div>
<div id="tree"><div class="empty">Put the cursor in a function and run <b>Trace: Show Callers</b> (Ctrl+Alt+T).</div></div>
<div class="legend">Each caller lists the line(s) where it calls the function and every condition that must hold to reach that call. <b>~ inferred</b>: matched by name only. <b>? ambiguous</b>: several functions share the name.</div>
<script nonce="${nonce}">${CLIENT_SCRIPT}</script>
</body></html>`;
}
