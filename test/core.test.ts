import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callers, fn, show, workspace } from './helpers';

test('python: self.method() calls resolve, group per caller, carry branch guards', async () => {
  const ix = await workspace({
    'a.py': `class C:
    def target(self):
        pass

    def a(self):
        if self.ok:
            self.target()
        else:
            self.target()
        self.target()
`,
  });
  assert.deepEqual(show(callers(ix, 'C.target')), ['C.a: L7 {self.ok} | L9 {not self.ok} | L10']);
});

test('guards are the FULL chain, not just the outermost condition', async () => {
  const ix = await workspace({
    'a.py': `def t(): pass
def f(x, y):
    if x:
        if y:
            t()
`,
  });
  assert.deepEqual(show(callers(ix, 't')), ['f: L5 {x ∧ y}']);
});

test('go: method calls and package-qualified calls resolve; bare calls stay in the package', async () => {
  const ix = await workspace({
    'pkg/a.go': `package pkg
type S struct{}
func (s *S) Do() {}
func Helper() {}
func run(s *S) {
	if s != nil {
		s.Do()
	}
	Helper()
}
`,
    'other/b.go': `package other
import "x/pkg"
func Helper() {}
func use() {
	pkg.Helper()
	Helper()
}
`,
  });
  assert.deepEqual(show(callers(ix, 'S.Do')), ['run: L7 {s != nil}']);
  // pkg.Helper() from `use` plus the same-package bare call from `run`;
  // `other`'s own bare Helper() must NOT be attributed to pkg.Helper.
  assert.deepEqual(show(callers(ix, 'Helper', 'pkg/a.go')), ['use: L5', 'run: L9']);
  assert.deepEqual(show(callers(ix, 'Helper', 'other/b.go')), ['use: L6']);
});

test('early return makes later calls conditional on the negation (one-liner too)', async () => {
  const ix = await workspace({
    'a.ts': `class A { go(){} }
export function f(a:A){ if(a){return;} a.go(); }
export function g(a:A, n:number) {
  if (n > 3) return;
  a.go();
}
`,
    'b.go': `package main
func target() {}
func h() error {
	err := step()
	if err != nil {
		return err
	}
	target()
	return nil
}
func step() error { return nil }
`,
  });
  assert.deepEqual(show(callers(ix, 'A.go')), ['f: L2 {!a}', 'g: L5 {n <= 3}']);
  assert.deepEqual(show(callers(ix, 'target')), ['h: L8 {err == nil}']);
});

test('a call inside the condition itself is not guarded by that condition', async () => {
  const ix = await workspace({
    'a.ts': `function check(): boolean { return true }
function work() {}
export function f() { if (check()) { work(); } }
`,
  });
  assert.deepEqual(show(callers(ix, 'check')), ['f: L3']);
  assert.deepEqual(show(callers(ix, 'work')), ['f: L3 {check()}']);
});

test('else-if chains accumulate negations of earlier arms', async () => {
  const ix = await workspace({
    'a.ts': `function X() {} function Y() {} function Z() {}
export function f(a: boolean, b: boolean) {
  if (a) { X(); } else if (b) { Y(); } else { Z(); }
}
`,
    'a.py': `def px(): pass
def py_(): pass
def pz(): pass
def g(a, b):
    if a:
        px()
    elif b:
        py_()
    else:
        pz()
`,
  });
  assert.deepEqual(show(callers(ix, 'X')), ['f: L3 {a}']);
  assert.deepEqual(show(callers(ix, 'Y')), ['f: L3 {!a ∧ b}']);
  assert.deepEqual(show(callers(ix, 'Z')), ['f: L3 {!a ∧ !b}']);
  assert.deepEqual(show(callers(ix, 'px')), ['g: L6 {a}']);
  assert.deepEqual(show(callers(ix, 'py_')), ['g: L8 {not a ∧ b}']);
  assert.deepEqual(show(callers(ix, 'pz')), ['g: L10 {not a ∧ not b}']);
});

test('short-circuit, ternary, switch, loops and handlers are guards', async () => {
  const ix = await workspace({
    'a.ts': `function t() {}
export function f(x: number, ok: boolean) {
  ok && t();
  ok || t();
  const q = ok ? t() : 0;
  switch (x) { case 1: t(); break; default: t(); }
  for (const i of [1]) { t(); }
  try { t(); } catch (e) { t(); }
}
`,
  });
  const out = show(callers(ix, 't'))[0];
  assert.match(out, /L3 \{ok\}/);
  assert.match(out, /L4 \{!ok\}/);
  assert.match(out, /L5 \{ok\}/);
  assert.match(out, /L6 \{x === 1\}/);
  assert.match(out, /L6 \{default\}/);
  assert.match(out, /L7 \{for \(const i of \[1\]\)\}/);
  assert.match(out, /L8 \{catch \(e\)\}/);
});

test('multiple calls from one caller are grouped, in source order', async () => {
  const ix = await workspace({
    'a.js': `function t() {}
function f() { t(); t(); }
function g() { t(); }
`,
  });
  const groups = callers(ix, 't');
  assert.equal(groups.length, 2);
  const f = groups.find((x) => x.caller.name === 'f');
  assert.deepEqual(
    f?.edges.map((e) => [e.site.line, e.site.col]),
    [
      [1, 15],
      [1, 20],
    ],
  );
});

test('same name in two files: same-file wins, imports pick the exact module, unimported stays ambiguous', async () => {
  const ix = await workspace({
    'a.ts': `export function dup() {}\nexport function inA() { dup(); }`,
    'b.ts': `export function dup() {}\nexport function inB() { dup(); }`,
    'c.ts': `import { dup } from './a'; export function inC() { dup(); }`,
    'd.ts': `export function inD() { dup(); }`, // no import: could be either
  });
  const viaA = callers(ix, 'dup', 'a.ts');
  assert.deepEqual(show(viaA).sort(), ['inA: L2', 'inC: L1', 'inD: L1'].sort());
  assert.equal(viaA.find((g) => g.caller.name === 'inA')?.confidence, 'exact');
  assert.equal(viaA.find((g) => g.caller.name === 'inC')?.confidence, 'exact'); // via the import
  assert.equal(viaA.find((g) => g.caller.name === 'inD')?.confidence, 'ambiguous');
  assert.deepEqual(show(callers(ix, 'dup', 'b.ts')).sort(), ['inB: L2', 'inD: L1']); // inC is NOT b's
});

test('member calls match methods only, never free functions of the same name', async () => {
  const ix = await workspace({
    'a.py': `def run(): pass
class K:
    def run(self): pass
def use(k):
    k.run()
    run()
`,
  });
  assert.deepEqual(show(callers(ix, 'K.run')), ['use: L5']);
  assert.deepEqual(show(callers(ix, 'run')), ['use: L6']);
});

test('recursion is reported as a caller of itself', async () => {
  const ix = await workspace({
    'a.go': `package p\nfunc fib(n int) int { if n < 2 { return n }\n return fib(n-1) + fib(n-2) }\n`,
  });
  assert.deepEqual(show(callers(ix, 'fib')), ['fib: L3 {n >= 2} | L3 {n >= 2}']);
});

test('anonymous callbacks are transparent: calls belong to the enclosing function', async () => {
  const ix = await workspace({
    'a.ts': `function t(x: number) {}
export function f(xs: number[]) { xs.map((x) => t(x)); }
const handler = () => { t(1); };
`,
  });
  assert.deepEqual(show(callers(ix, 't')), ['f: L2', 'handler: L3']);
});

test('constructors: new Foo() and Foo() reach the constructor / __init__', async () => {
  const ix = await workspace({
    'a.ts': `class Foo { constructor() {} }\nexport function f() { return new Foo(); }`,
    'b.py': `class Bar:\n    def __init__(self): pass\ndef g():\n    return Bar()\n`,
  });
  assert.deepEqual(show(callers(ix, 'Foo.constructor')), ['f: L2']);
  assert.deepEqual(show(callers(ix, 'Bar.__init__')), ['g: L4']);
});

test('tsx files use the tsx grammar', async () => {
  const ix = await workspace({
    'a.tsx': `function t() {}\nexport const C = () => <div onClick={() => t()}>{t()}</div>;\n`,
  });
  // two calls on one line, both inside C
  assert.deepEqual(show(callers(ix, 't')), ['C: L2 | L2']);
});

test('positions are UTF-16 columns even after non-ASCII text', async () => {
  const ix = await workspace({ 'a.py': `def t(): pass\ndef f():\n    s = "é😀é"; t()\n` });
  const site = callers(ix, 't')[0].edges[0].site;
  assert.deepEqual([site.line, site.col, site.endCol], [2, 16, 17]);
});

test('guardsAt reports the conditions for an arbitrary line', async () => {
  const ix = await workspace({ 'a.py': `def f(x):\n    if x > 1:\n        y = 1\n    return 2\n` });
  const text = `def f(x):\n    if x > 1:\n        y = 1\n    return 2\n`;
  assert.deepEqual(
    (await ix.guardsAt('/ws/a.py', text, 2, 8)).map((g) => g.text),
    ['x > 1'],
  );
  assert.deepEqual(
    (await ix.guardsAt('/ws/a.py', text, 3, 4)).map((g) => g.text),
    [],
  );
});

test('module-level calls attribute to the file, functionAt finds innermost function', async () => {
  const ix = await workspace({
    'a.js': `function t() {}\nt();\nfunction outer() {\n  function inner() { t(); }\n}\n`,
  });
  assert.deepEqual(show(callers(ix, 't')), ['a.js: L2', 'outer.inner: L4']);
  assert.equal(ix.index.functionAt('/ws/a.js', 3, 22)?.qualified, 'outer.inner');
  assert.equal(ix.index.functionAt('/ws/a.js', 1, 0)?.kind, 'module');
  void fn;
});

test('re-indexing a file replaces its edges; removing a file drops them', async () => {
  const ix = await workspace({ 'a.py': `def t(): pass\ndef f(): t()\n` });
  assert.equal(callers(ix, 't').length, 1);
  await ix.indexText('/ws/a.py', `def t(): pass\ndef f(): pass\ndef g(): t()\n`);
  assert.deepEqual(show(callers(ix, 't')), ['g: L3']);
  ix.remove('/ws/a.py');
  assert.equal(ix.index.stats().functions, 0);
});

test('names shared by too many methods are not guessed (no false-path flood)', async () => {
  const classes = Array.from({ length: 12 }, (_, i) => `class K${i} { close() {} }`).join('\n');
  const ix = await workspace({
    'a.ts': `${classes}\nexport function use(x: any) { x.close(); }\n`,
    'b.ts': `class A { run() {} }\nclass B { run() {} }\nexport function use2(x: any) { x.run(); }\n`,
  });
  assert.deepEqual(show(callers(ix, 'K3.close')), []);
  // a handful of candidates is still reported, flagged ambiguous
  const g = callers(ix, 'A.run');
  assert.equal(g.length, 1);
  assert.equal(g[0].confidence, 'ambiguous');
});

test('receiver naming a module or class beats same-named methods elsewhere', async () => {
  const ix = await workspace({
    'textwrap.py': `def dedent(s): return s\n`,
    'other.py': `class Editor:\n    def dedent(self): pass\n    @classmethod\n    def create(cls): pass\nclass Other:\n    def create(cls): pass\n`,
    'use.py': `import textwrap\ndef f(s, e):\n    textwrap.dedent(s)\n    e.dedent()\n    Editor.create()\n`,
  });
  const viaModule = callers(ix, 'dedent', 'textwrap.py');
  assert.deepEqual(show(viaModule), ['f: L3']);
  assert.equal(viaModule[0].confidence, 'exact');
  // `e.dedent()` stays a (likely) call to the only METHOD of that name.
  assert.deepEqual(show(callers(ix, 'Editor.dedent')), ['f: L4']);
  // Editor.create() names its class: only Editor.create, not Other.create.
  assert.deepEqual(show(callers(ix, 'Editor.create')), ['f: L5']);
  assert.deepEqual(show(callers(ix, 'Other.create')), []);
});

test('early-exit guards are not invented from returns nested in try/loops/switch/defs', async () => {
  const ix = await workspace({
    'a.ts': `function t() {}
export function f1(a: boolean) { if (a) { try { t() } catch (e) { return } } t(); }
export function f2(a: boolean, xs: number[]) { if (a) { for (const x of xs) { return } } t(); }
export function f3(a: boolean) { if (a) { while (a) { break } } t(); }
export function f4(a: boolean, x: number) { if (a) { switch (x) { default: return } } t(); }
export function f5(a: boolean) { if (a) { if (a) { return } else { return } } t(); }
export function f6(a: boolean) { if (a) { return } t(); }
`,
    'a.py': `def pt(): pass
def g(a):
    if a:
        def h():
            return 1
    pt()
def g2(a):
    if a:
        return 1
    pt()
`,
  });
  const out = show(callers(ix, 't'));
  // the trailing t() in f1..f5 is only reached via the bare path; no `!a` guard
  for (const name of ['f2', 'f3', 'f4', 'f5']) {
    const line = out.find((l) => l.startsWith(`${name}:`)) ?? '';
    assert.doesNotMatch(line, /!a/, `${name}: ${line}`);
  }
  assert.match(
    out.find((l) => l.startsWith('f1:')) ?? '',
    /^f1: L2 \{a\} \| L2 \{a\}$|^f1: L2 \{a\} \| L2$/,
  );
  assert.match(out.find((l) => l.startsWith('f6:')) ?? '', /!a/); // a real early return still guards
  assert.deepEqual(show(callers(ix, 'pt')), ['g: L6', 'g2: L10 {not a}']);
});

test('function parameters and call arguments are captured', async () => {
  const ix = await workspace({
    'a.ts': `function target(a: number, b = { x: 1 }) {}\nexport function f() { target(1 + 2,\n   "s"); }\n`,
    'b.py': `def pt(self, a, *rest, k=1): pass\ndef g(): pt(1, [x for x in y], k=2)\n`,
    'c.go': `package p\nfunc gt(a int, b string) {}\nfunc h() { gt(1, "x") }\n`,
  });
  assert.equal(fn(ix, 'target').params, 'a: number, b = { x: 1 }');
  assert.equal(callers(ix, 'target')[0].edges[0].site.args, '1 + 2, "s"');
  assert.equal(fn(ix, 'pt').params, 'self, a, *rest, k=1');
  assert.equal(callers(ix, 'pt')[0].edges[0].site.args, '1, [x for x in y], k=2');
  assert.equal(fn(ix, 'gt').params, 'a int, b string');
  assert.equal(callers(ix, 'gt')[0].edges[0].site.args, '1, "x"');
});

test('classes and structs: instantiations are callers, with or without an explicit constructor', async () => {
  const ix = await workspace({
    'p/a.go': `package p
type Foo struct{ a int }
type Handler func()
func NewFoo() *Foo { return &Foo{a: 1} }
func run() {
	x := Foo{}
	y := new(Foo)
	var z Foo
	h := Handler(nil)
	_, _, _, _ = x, y, z, h
}
`,
    'q/b.go': `package q
import "x/p"
func use() { _ = p.Foo{} }
`,
    'a.ts': `class Plain { run() {} }
export class Boxed { constructor(public n: number) {} }
export function f() { new Plain(); new Boxed(1); }
`,
    'a.py': `class Bare:
    x = 1
class Init:
    def __init__(self): pass
def g():
    Bare()
    Init()
`,
  });
  assert.deepEqual(show(callers(ix, 'Foo')), ['NewFoo: L4', 'run: L6 | L7 | L8', 'use: L3']);
  assert.deepEqual(show(callers(ix, 'Handler')), ['run: L9']);
  assert.deepEqual(show(callers(ix, 'Plain')), ['f: L3']);
  assert.deepEqual(show(callers(ix, 'Boxed.constructor')), ['f: L3']);
  assert.deepEqual(show(callers(ix, 'Bare')), ['g: L6']);
  assert.deepEqual(show(callers(ix, 'Init.__init__')), ['g: L7']);
  // the cursor anywhere in a class body (outside its methods) selects the class
  assert.equal(ix.index.functionAt('/ws/p/a.go', 1, 20)?.qualified, 'Foo');
  assert.equal(ix.index.functionAt('/ws/a.ts', 0, 8)?.qualified, 'Plain');
});
