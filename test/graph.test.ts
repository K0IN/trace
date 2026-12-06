import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { buildGraph, wrap, type GraphData } from '../src/view/graph';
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

  // Each caller's card lists the calls it makes with the conditions to reach them.
  const cardA = q('.node').find((n) => /^a\(/.test(n.querySelector('.name')?.textContent ?? ''));
  assert.match(cardA?.querySelector('.rt')?.textContent ?? '', /^→ leaf\s+×2$/);
  assert.deepEqual(
    [...(cardA?.querySelectorAll('.cd') ?? [])].map((t) => t.textContent),
    ['L4 q', 'L5 always'],
  );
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
  // the </> button on a card asks for its code; the Code button asks for all of it
  (cardA?.querySelector('.tog') as unknown as SVGElement).dispatchEvent(
    new w.MouseEvent('click', { bubbles: true }),
  );
  assert.deepEqual(JSON.parse(JSON.stringify(sent.at(-1))), {
    type: 'toggleCode',
    id: g.nodes.find((n) => n.name === 'a')?.id,
  });
  (w.document.getElementById('cd') as HTMLElement).click();
  assert.deepEqual(JSON.parse(JSON.stringify(sent.at(-1))), { type: 'codeAll', on: true });
  // clicking a row title opens the same details as clicking its arrow
  (cardA?.querySelector('.rt') as unknown as SVGElement).dispatchEvent(
    new w.MouseEvent('click', { bubbles: true }),
  );
  assert.equal(detail.hidden, false);
  q('.node.target')[0].dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true }));
  assert.deepEqual(JSON.parse(JSON.stringify(sent.at(-1))), {
    type: 'focus',
    key: g.nodes.find((n) => n.target)?.id,
  });
  assert.ok(!dom.serialize().includes('style="'), 'no inline style attributes (CSP)');
});

test('cards are wide enough for their text; long paths/params are clipped, not overflowing', async () => {
  const long =
    'a/very/deeply/nested/directory/structure/with/many/segments/and_a_long_file_name.py';
  const params = Array.from({ length: 12 }, (_, i) => `argument_${i}`).join(', ');
  const ix = await workspace({
    [long]: `def target(${params}): pass\ndef caller(): target(${params})\n`,
    'short.py': `def s(): pass\n`,
  });
  const g = buildGraph(ix.index, fn(ix, 'target'), opts);
  for (const n of g.nodes) {
    // widths budget 7.3px/char for the name line and 6px/char for the path line (+ the </> button)
    assert.ok(n.label.length * 7.3 + 44 <= n.w, `${n.name} label ${n.label.length} in ${n.w}`);
    assert.ok(n.whereLabel.length * 6 + 24 <= n.w, `${n.name} where in ${n.w}`);
  }
  const t = g.nodes.find((n) => n.target);
  assert.match(t?.whereLabel ?? '', /^….*and_a_long_file_name\.py:1$/); // file name + line survive
  assert.match(t?.label ?? '', /…$/);
  assert.match(t?.where ?? '', /^a\/very/); // full text kept for the tooltip
});

test('wrap breaks at spaces, splits over-long words and clips with an ellipsis', () => {
  assert.deepEqual(wrap('aa bb cc', 5, 3), ['aa bb', 'cc']);
  assert.deepEqual(wrap('abcdefghij', 4, 5), ['abcd', 'efgh', 'ij']);
  const clipped = wrap('one two three four five six seven', 8, 2);
  assert.equal(clipped.length, 2);
  assert.match(clipped[1], /…$/);
  assert.ok(clipped.every((l) => l.length <= 8));
});

test('cards list their calls with conditions; edges start at that row', async () => {
  const ix = await workspace({
    'a.py': `def leaf(): pass
def a(x, y):
    if x > 0 and not y:
        leaf()
    for i in range(3):
        leaf()
    other()
def other(): leaf()
`,
  });
  const g = buildGraph(ix.index, fn(ix, 'leaf'), opts);
  const a = g.nodes.find((n) => n.name === 'a');
  assert.deepEqual(a?.rows.map((r) => r.title), ['→ leaf  ×2', '→ other']); // ordered by line
  assert.match(a?.rows[0].lines.join(' ') ?? '', /L4 x > 0 and not y/);
  assert.match(a?.rows[0].lines.join(' ') ?? '', /L6 loop .*range\(3\)/);
  assert.match(a?.rows[1].lines.join(' ') ?? '', /L7 always/);
  const edge = g.edges.find((e) => e.from === a?.id);
  assert.equal(edge?.rowY, (a?.rows[0].y ?? 0) + 8);
  assert.ok((a?.h ?? 0) > 40 + (a?.rows[0].lines.length ?? 0) * 13); // the card grows with its rows
  assert.deepEqual(overlaps(g, 'path'), []);
});

test('the code view shows the function with its call lines marked, and layouts still do not overlap', async () => {
  const src = `def leaf(): pass
def a(x):
    # decide
    if x:
        leaf()
    return 1
def b(): a(1)
`;
  const ix = await workspace({ 'a.py': src });
  const file = [...(ix.index as unknown as { files: Map<string, unknown> }).files.keys()][0];
  const base = { ...opts, source: (f: string) => (f === file ? src : undefined) };
  const closed = buildGraph(ix.index, fn(ix, 'leaf'), base);
  assert.ok(closed.nodes.every((n) => !n.expanded && !n.code));

  const a = closed.nodes.find((n) => n.name === 'a');
  const open = buildGraph(ix.index, fn(ix, 'leaf'), { ...base, expanded: new Set([a?.id as string]) });
  const card = open.nodes.find((n) => n.name === 'a');
  assert.equal(card?.expanded, true);
  assert.deepEqual(card?.code?.lines, ['def a(x):', '    # decide', '    if x:', '        leaf()', '    return 1']);
  assert.deepEqual(card?.code?.marks, [3]); // the `leaf()` line
  assert.equal(card?.code?.start, 1);
  assert.ok((card?.w ?? 0) > (a?.w ?? 0) && (card?.h ?? 0) > (a?.h ?? 0));
  assert.deepEqual(overlaps(open, 'path'), []);
  assert.deepEqual(overlaps(open, 'compact'), []);

  const all = buildGraph(ix.index, fn(ix, 'leaf'), { ...base, codeAll: true });
  assert.ok(all.nodes.every((n) => n.expanded) && all.codeAll);

  // unreadable source is reported, not thrown
  const none = buildGraph(ix.index, fn(ix, 'leaf'), { ...opts, codeAll: true });
  assert.equal(none.nodes[0].code?.available, false);
});
