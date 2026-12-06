import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { buildGraph, type GraphData } from '../src/view/graph';
import { renderGraphPage } from '../src/view/graphPage';
import { fn, workspace } from './helpers';

const opts = {
  maxNodes: 120,
  maxDepth: 10,
  hideAmbiguous: false,
  displayPath: (f: string) => f.replace('/ws/', ''),
};

function overlaps(g: GraphData, layout: 'path' | 'compact'): string[] {
  const out: string[] = [];
  const L = g.layouts[layout];
  for (let i = 0; i < g.nodes.length; i++) {
    for (let j = i + 1; j < g.nodes.length; j++) {
      const a = g.nodes[i];
      const b = g.nodes[j];
      const pa = L.pos[a.id];
      const pb = L.pos[b.id];
      if (Math.abs(pa.x - pb.x) < (a.w + b.w) / 2 && Math.abs(pa.y - pb.y) < (a.h + b.h) / 2) {
        out.push(`${a.name}/${b.name}`);
      }
    }
  }
  return out;
}

test('graph merges functions reached by several paths into one node', async () => {
  // diamond: top → a → leaf, top → b → leaf
  const ix = await workspace({
    'a.py': `def leaf(): pass\ndef a(): leaf()\ndef b(): leaf()\ndef top():\n    a()\n    b()\n`,
  });
  const g = buildGraph(ix.index, fn(ix, 'leaf'), opts);
  assert.deepEqual(g.nodes.map((n) => n.name).sort(), ['a', 'b', 'leaf', 'top']);
  assert.equal(g.nodes.filter((n) => n.name === 'top').length, 1);
  assert.equal(g.edges.length, 4);
  assert.equal(g.nodes.find((n) => n.name === 'top')?.depth, 2);
  assert.equal(g.nodes.find((n) => n.target)?.name, 'leaf');
});

test('graph handles cycles and self-recursion, and caps node count', async () => {
  const ix = await workspace({ 'a.py': `def a(): b()\ndef b(): a()\ndef r(): r()\n` });
  const g = buildGraph(ix.index, fn(ix, 'a'), opts);
  assert.equal(g.nodes.length, 2);
  assert.equal(g.edges.length, 2);
  assert.ok(Number.isFinite(g.layouts.compact.length));
  const self = buildGraph(ix.index, fn(ix, 'r'), opts);
  assert.equal(self.edges.length, 1);

  const many = Array.from({ length: 40 }, (_, i) => `def c${i}(): hub()`).join('\n');
  const ix2 = await workspace({ 'b.py': `def hub(): pass\n${many}\n` });
  const capped = buildGraph(ix2.index, fn(ix2, 'hub'), { ...opts, maxNodes: 10 });
  assert.equal(capped.nodes.length, 10);
  assert.equal(capped.truncated, true);
});

test('layouts: columns follow path depth, nothing overlaps, results are deterministic', async () => {
  const src = [
    'def leaf(): pass',
    ...Array.from({ length: 6 }, (_, i) => `def mid${i}(): leaf()`),
    ...Array.from(
      { length: 6 },
      (_, i) => `def top${i}():\n    mid${i}()\n    mid${(i + 1) % 6}()`,
    ),
  ].join('\n');
  const ix = await workspace({ 'a.py': src });
  const g = buildGraph(ix.index, fn(ix, 'leaf'), opts);
  const again = buildGraph(ix.index, fn(ix, 'leaf'), opts);
  assert.deepEqual(g.layouts, again.layouts);

  const P = g.layouts.path.pos;
  const x = (name: string) => P[g.nodes.find((n) => n.name === name)?.id as string].x;
  assert.ok(
    x('top0') < x('mid0') && x('mid0') < x('leaf'),
    'callers left of callees, target rightmost',
  );
  for (const layout of ['path', 'compact'] as const) {
    assert.deepEqual(overlaps(g, layout), [], `${layout} has overlapping nodes`);
    for (const p of Object.values(g.layouts[layout].pos)) {
      assert.ok(p.x >= 0 && p.y >= 0 && Number.isFinite(p.x + p.y));
    }
  }
});

test('"shortest links" layout has shorter total connection length on a wide fan-in', async () => {
  const src = [
    'def hub(): pass',
    ...Array.from({ length: 24 }, (_, i) => `def c${i}(): hub()`),
  ].join('\n');
  const ix = await workspace({ 'a.py': src });
  const g = buildGraph(ix.index, fn(ix, 'hub'), opts);
  assert.ok(
    g.layouts.compact.length < g.layouts.path.length,
    `${g.layouts.compact.length} < ${g.layouts.path.length}`,
  );
  assert.deepEqual(overlaps(g, 'compact'), []);
});

test('graph page script draws nodes/edges, toggles layout, and reports clicks', async () => {
  const ix = await workspace({
    'a.py': `def leaf(x, y): pass\ndef a():\n    if q:\n        leaf(1, 2)\n    leaf(3, 4)\ndef top(): a()\n`,
  });
  const g = buildGraph(ix.index, fn(ix, 'leaf'), opts);
  const sent: Record<string, unknown>[] = [];
  const dom = new JSDOM(renderGraphPage('n1', 'vscode-resource:'), {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(w) {
      (w as unknown as Record<string, unknown>).acquireVsCodeApi = () => ({
        postMessage: (m: Record<string, unknown>) => sent.push(m),
      });
    },
  });
  const w = dom.window;
  assert.ok(sent.some((m) => m.type === 'ready'));
  w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'graph', data: g } }));
  const q = (s: string) => [...w.document.querySelectorAll(s)] as unknown as SVGElement[];
  assert.equal(q('.node').length, 3);
  assert.equal(q('.node.target').length, 1);
  assert.equal(q('.edge').length, 2);
  assert.match(q('.node.target .name')[0].textContent ?? '', /^leaf\(x, y\)$/);
  assert.equal(q('.edge text')[0].textContent, '\u00d72'); // a calls leaf twice
  assert.match(q('.edge title')[0].textContent ?? '', /L4 {2}leaf\(1, 2\)\n {4}if q/);
  assert.deepEqual(JSON.parse(JSON.stringify(sent.at(-1))), { type: 'rendered', nodes: 3 });

  const before = q('.node')[0].getAttribute('transform');
  (w.document.getElementById('lc') as HTMLElement).click();
  assert.ok(sent.some((m) => m.type === 'layout' && m.layout === 'compact'));
  assert.equal(q('.node').length, 3);
  assert.notEqual(
    q('.node')[0].getAttribute('transform') === before &&
      q('.node')[1].getAttribute('transform') === before,
    true,
  );

  // Conditions are written on the edges; the unconditional call says so.
  const labels = q('.edge').map((e) =>
    [...e.querySelectorAll('text.cond')].map((t) => t.textContent).join(' '),
  );
  assert.deepEqual(labels.sort(), ['always', 'q (+1)']);
  // Clicking an edge lists every call with its full condition chain; rows jump to the code.
  const detail = w.document.getElementById('detail') as HTMLElement;
  assert.equal(detail.hidden, true);
  const aToLeaf = q('.edge').find((e) => /×2|\u00d72/.test(e.textContent ?? '')) as SVGElement;
  aToLeaf.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  assert.equal(detail.hidden, false);
  assert.match(detail.textContent ?? '', /a\s+→\s+leaf/);
  assert.equal(detail.querySelectorAll('.site').length, 2);
  assert.match(detail.querySelector('.site .chip')?.textContent ?? '', /if\s*q/);
  assert.match(detail.textContent ?? '', /always/);
  (detail.querySelector('.site') as HTMLElement).click();
  const open = sent.at(-1) as Record<string, unknown>;
  assert.equal(open.type, 'open');
  assert.equal(open.line, 3);
  (detail.querySelector('.chip') as HTMLElement).click();
  assert.equal((sent.at(-1) as Record<string, unknown>).line, 2); // the `if q:` line
  // the Conditions button hides the edge labels
  (w.document.getElementById('cd') as HTMLElement).click();
  assert.ok(w.document.getElementById('svg')?.classList.contains('hideCond'));
  q('.node.target')[0].dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true }));
  assert.deepEqual(JSON.parse(JSON.stringify(sent.at(-1))), {
    type: 'focus',
    key: g.nodes.find((n) => n.target)?.id,
  });
  assert.ok(!dom.serialize().includes('style="'), 'no inline style attributes (CSP)');
});

test('node boxes are wide enough for their text; long paths/params are clipped, not overflowing', async () => {
  const long =
    'a/very/deeply/nested/directory/structure/with/many/segments/and_a_long_file_name.py';
  const params = Array.from({ length: 12 }, (_, i) => `argument_${i}`).join(', ');
  const ix = await workspace({
    [long]: `def target(${params}): pass\ndef caller(): target(${params})\n`,
    'short.py': `def s(): pass\n`,
  });
  const g = buildGraph(ix.index, fn(ix, 'target'), opts);
  for (const n of g.nodes) {
    assert.ok(n.label.length <= 44, `label ${n.label.length}`);
    assert.ok(n.whereLabel.length <= 52, `where ${n.whereLabel.length}`);
    // widths budget 7.4px/char for the name line and 6.3px/char for the path line
    assert.ok(
      n.w >= n.label.length * 7.4 + 20 && n.w >= n.whereLabel.length * 6.3 + 20,
      `${n.name}: w=${n.w}`,
    );
  }
  const t = g.nodes.find((n) => n.target);
  assert.match(t?.whereLabel ?? '', /^….*and_a_long_file_name\.py:1$/); // file name + line survive
  assert.match(t?.label ?? '', /…$/);
  assert.match(t?.where ?? '', /^a\/very/); // full text kept for the tooltip
});
