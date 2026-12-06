import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TraceController, type ControllerHost } from '../src/view/controller';
import { renderChildren } from '../src/view/render';
import { TraceSession } from '../src/view/session';
import { fn, workspace } from './helpers';

const env = { displayPath: (f: string) => f.replace('/ws/', '') };
const opts = { hideAmbiguous: false, pageSize: 200 };

function fakeHost(overrides: Partial<ControllerHost> = {}) {
  const posted: Record<string, unknown>[] = [];
  const opened: unknown[] = [];
  const host: ControllerHost = {
    ...env,
    post: (m) => void posted.push(m as Record<string, unknown>),
    open: (l) => void opened.push(l),
    options: () => opts,
    setHideAmbiguous: () => undefined,
    sessionChanged: () => undefined,
    info: () => undefined,
    showGraph: () => undefined,
    ...overrides,
  };
  return { host, posted, opened };
}

test('session is lazy: only the first level exists until a node is opened', async () => {
  const ix = await workspace({
    'a.py': `def d(): pass\ndef c(): d()\ndef b(): c()\ndef a(): b()\n`,
  });
  const s = new TraceSession(ix.index, fn(ix, 'd'), opts);
  assert.equal(s.size, 2); // root + c
  const c = s.root.children[0];
  assert.equal(c.callerCount, 1);
  assert.equal(c.loaded, false);
  s.expand(c.id);
  assert.equal(s.size, 3);
  assert.equal(c.children[0].fn.name, 'b');
});

test('call cycles are marked recursive and never expanded', async () => {
  const ix = await workspace({ 'a.py': `def a(): b()\ndef b(): a()\n` });
  const s = new TraceSession(ix.index, fn(ix, 'a'), opts);
  const b = s.root.children[0]; // b calls a
  s.expand(b.id);
  const a2 = b.children[0]; // a calls b → a is the root again
  assert.equal(a2.fn.name, 'a');
  assert.equal(a2.recursive, true);
  assert.equal(a2.callerCount, 0);
  s.expand(a2.id);
  assert.equal(a2.children.length, 0);
});

test('hub functions are paged and "show all" completes the list', async () => {
  const callersSrc = Array.from({ length: 30 }, (_, i) => `def c${i}(): hub()`).join('\n');
  const ix = await workspace({ 'a.py': `def hub(): pass\n${callersSrc}\n` });
  const s = new TraceSession(ix.index, fn(ix, 'hub'), { hideAmbiguous: false, pageSize: 10 });
  assert.equal(s.root.children.length, 10);
  assert.equal(s.root.remaining, 20);
  s.showAll(s.root.id);
  assert.equal(s.root.children.length, 30);
  assert.equal(s.root.remaining, 0);
  // ids stay stable across paging
  assert.equal(new Set(s.root.children.map((c) => c.id)).size, 30);
});

test('hideAmbiguous removes name-only matches and reports how many', async () => {
  const ix = await workspace({
    'a.ts': `export function dup() {}\nexport function inA() { dup(); }`,
    'b.ts': `export function dup() {}\nexport function inB() { dup(); }`,
    'c.ts': `export function inC() { dup(); }`,
  });
  const target = fn(ix, 'dup', 'a.ts');
  const shown = new TraceSession(ix.index, target, opts);
  assert.deepEqual(shown.root.children.map((c) => c.fn.name).sort(), ['inA', 'inC']);
  const hidden = new TraceSession(ix.index, target, { hideAmbiguous: true, pageSize: 200 });
  assert.deepEqual(
    hidden.root.children.map((c) => c.fn.name),
    ['inA'],
  );
  assert.equal(hidden.root.hiddenCount, 1);
});

test('expandAll stops at its node budget instead of exploding', async () => {
  // fan-out 3 per level, 6 deep = 1+3+9+…+729 nodes
  let src = 'def f0(): pass\n';
  for (let level = 1; level <= 6; level++) {
    for (let i = 0; i < 3 ** level; i++) {
      src += `def f${level}_${i}(): f${level - 1}_${Math.floor(i / 3)}()\n`;
    }
  }
  src = src.replace('def f0(): pass', 'def f0_0(): pass');
  const ix = await workspace({ 'a.py': src });
  const s = new TraceSession(ix.index, fn(ix, 'f0_0'), opts);
  const complete = s.expandAll(100);
  assert.equal(complete, false);
  assert.ok(s.size < 100 + 3 ** 3, `size ${s.size}`);
});

test('controller: toggle loads children once, open jumps to the call line, focus re-roots', async () => {
  const ix = await workspace({
    'a.py': `def t(): pass\ndef m():\n    if x:\n        t()\n    t()\ndef top(): m()\n`,
  });
  const { host, posted, opened } = fakeHost();
  const c = new TraceController(ix.index, host);
  c.handle({ type: 'ready' });
  c.trace(fn(ix, 't'));
  const render = posted.filter((p) => p.type === 'render').at(-1) as {
    header: string;
    tree: string;
  };
  assert.match(render.header, />t</);
  assert.match(render.tree, /2 calls/);
  assert.match(render.tree, /data-line="3"/); // call on line 4
  assert.match(render.tree, /data-line="4"/); // call on line 5
  const mId = c.session?.root.children[0].id as string;
  // the full trace is shown from the start: m's caller `top` is already loaded
  assert.equal(c.session?.get(mId)?.loaded, true);
  assert.match(render.tree, />top</);
  posted.length = 0;
  c.handle({ type: 'toggle', id: mId, open: false });
  c.handle({ type: 'toggle', id: mId, open: true }); // already loaded → no re-send
  assert.equal(posted.filter((p) => p.type === 'children').length, 0);
  c.handle({ type: 'open', file: '/ws/a.py', line: 3, col: 8, endLine: 3, endCol: 9 });
  assert.deepEqual(opened, [{ file: '/ws/a.py', line: 3, col: 8, endLine: 3, endCol: 9 }]);
  c.handle({ type: 'focus', id: mId });
  assert.equal(c.session?.root.fn.name, 'm');
  // malformed messages are ignored, never thrown
  c.handle(null);
  c.handle({ type: 'toggle', id: 42 });
  c.handle({ type: 'nope' });
});

test('refresh after an edit keeps the expanded nodes open', async () => {
  const ix = await workspace({ 'a.py': `def t(): pass\ndef m(): t()\ndef top(): m()\n` });
  const { host } = fakeHost();
  const c = new TraceController(ix.index, host);
  c.handle({ type: 'ready' });
  const s = c.trace(fn(ix, 't'));
  assert.equal(c.session?.root.children[0].open, true); // auto-expanded
  // edit: insert lines above so every function key (which embeds the line) changes
  await ix.indexText('/ws/a.py', `# c\n# c\ndef t(): pass\ndef m(): t()\ndef top(): m()\n`);
  c.refresh();
  assert.notEqual(c.session, s);
  assert.equal(c.session?.root.children[0].open, true);
  assert.equal(c.session?.root.children[0].children[0]?.fn.name, 'top');
  // a node the user collapsed stays collapsed across a refresh
  c.handle({ type: 'toggle', id: c.session?.root.children[0].id, open: false });
  c.refresh();
  assert.equal(c.session?.root.children[0].open, false);
  // deleting the traced function clears the trace
  await ix.indexText('/ws/a.py', `def other(): pass\n`);
  c.refresh();
  assert.equal(c.session, undefined);
});

test('everything user-controlled is HTML-escaped', async () => {
  const ix = await workspace({
    'a.ts': `function target() {}\nexport function f(a: any) { if (a < "</script><img src=x onerror=alert(1)>") { target(); } }\n`,
  });
  const s = new TraceSession(ix.index, fn(ix, 'target'), opts);
  const html = renderChildren(s.root, env);
  assert.ok(!html.includes('<img'), html);
  assert.ok(!html.includes('</script>'), html);
  assert.match(html, /&lt;\/script&gt;/);
});
