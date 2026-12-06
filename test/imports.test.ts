import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callers, workspace } from './helpers';

const names = (g: ReturnType<typeof callers>) => g.map((x) => x.caller.qualified).sort();

test('TS/JS: aliased, namespace, default, re-exported and required imports resolve across files', async () => {
  const ix = await workspace({
    'lib/format.ts': `export function render(x: number) { return String(x); }
export default function fmt(x: number) { return render(x); }
export class Cfg { static load() {} }
`,
    'lib/other.ts': `export function render(x: string) { return x; }\n`,
    'lib/index.ts': `export * from './format';\nexport { render as show } from './other';\n`,
    'app/a.ts': `import { render as draw } from '../lib/format';
import fmt from '../lib/format';
import * as F from '../lib/format';
import { render } from '../lib/other';
import { Cfg } from '../lib/format';
export function useAlias() { draw(1); }
export function useDefault() { fmt(2); }
export function useNs() { F.render(3); }
export function useOther() { render('s'); }
export function useStatic() { Cfg.load(); }
`,
    'app/b.ts': `import { show, render as r2 } from '../lib';
export function viaBarrel() { show('x'); r2(1); }
`,
    'app/c.js': `const { render: rr } = require('../lib/format');
const f = require('../lib/format');
function viaRequire() { rr(1); f.render(2); }
`,
  });
  assert.deepEqual(names(callers(ix, 'render', 'lib/format.ts')), [
    'fmt',
    'useAlias',
    'useNs',
    'viaBarrel',
    'viaRequire',
  ]);
  assert.deepEqual(names(callers(ix, 'render', 'lib/other.ts')), ['useOther', 'viaBarrel']);
  assert.deepEqual(names(callers(ix, 'fmt')), ['useDefault']);
  assert.deepEqual(names(callers(ix, 'Cfg.load')), ['useStatic']);
  // import-resolved calls are exact, not "ambiguous" just because two `render`s exist
  assert.ok(callers(ix, 'render', 'lib/other.ts').every((g) => g.confidence === 'exact'));
});

test('Python: relative, aliased, dotted and __init__ re-exported imports resolve', async () => {
  const ix = await workspace({
    'pkg/__init__.py': `from .helpers import clean\n`,
    'pkg/helpers.py': `def clean(s): return s\n`,
    'pkg/other.py': `def clean(s): return s.strip()\nclass Tool:\n    @staticmethod\n    def make(): pass\n`,
    'pkg/main.py': `from .helpers import clean as c
from . import other as o
import pkg.helpers as H
import pkg.other
from .other import Tool
def a(): c("x")
def b(): o.clean("y")
def d(): H.clean("z")
def e(): pkg.other.clean("w")
def f(): Tool.make()
`,
    'app.py': `from pkg import clean
def g(): clean("v")
`,
  });
  assert.deepEqual(names(callers(ix, 'clean', 'pkg/helpers.py')), ['a', 'd', 'g']);
  assert.deepEqual(names(callers(ix, 'clean', 'pkg/other.py')), ['b', 'e']);
  assert.deepEqual(names(callers(ix, 'Tool.make')), ['f']);
});

test('Go: aliased and implicit package imports resolve to the right package directory', async () => {
  const ix = await workspace({
    'util/util.go': `package util\nfunc Do() {}\ntype Box struct{}\n`,
    'other/util.go': `package util\nfunc Do() {}\n`,
    'svc/svc.go': `package svc
import u "example.com/app/util"
import "example.com/app/other"
func Run() { u.Do(); util.Do(); _ = u.Box{} }
`,
  });
  // `u` → app/util ; the unaliased import's package name is `util` → app/other
  assert.deepEqual(names(callers(ix, 'Do', 'util/util.go')), ['Run']);
  assert.deepEqual(names(callers(ix, 'Do', 'other/util.go')), ['Run']);
  assert.deepEqual(names(callers(ix, 'Box')), ['Run']);
});

test('calls into imported libraries are not guessed as local functions', async () => {
  const ix = await workspace({
    'a.ts': `import axios from 'axios';
import { useState } from 'react';
class Api { get() {} }
export function load() { axios.get('/x'); useState(1); }
export function mine(a: Api) { a.get(); }
function useState(x: number) {}
`,
    'b.go': `package p
import "fmt"
type L struct{}
func (l L) Println() {}
func f(l L) { fmt.Println("x"); l.Println() }
`,
    'c.py': `import os
class P:
    def join(self): pass
def h(p): os.path.join("a"); p.join()
`,
  });
  assert.deepEqual(names(callers(ix, 'Api.get')), ['mine']);
  assert.deepEqual(names(callers(ix, 'useState')), []); // imported `useState` is react's, not the local one
  assert.deepEqual(names(callers(ix, 'L.Println')), ['f']);
  assert.deepEqual(
    callers(ix, 'L.Println')[0].edges.map((e) => e.site.receiver),
    ['l'],
  ); // not fmt
  assert.deepEqual(names(callers(ix, 'P.join')), ['h']);
  assert.deepEqual(
    callers(ix, 'P.join')[0].edges.map((e) => e.site.receiver),
    ['p'],
  ); // not os.path
});

test('editing a module re-routes importers (resolution caches are invalidated)', async () => {
  const ix = await workspace({
    'm.ts': `export function f() {}\n`,
    'u.ts': `import { f as g } from './m';\nexport function use() { g(); }\n`,
  });
  assert.deepEqual(names(callers(ix, 'f')), ['use']);
  await ix.indexText('/ws/m.ts', `export function other() {}\n`); // f removed
  assert.deepEqual(names(callers(ix, 'other')), []);
  await ix.indexText('/ws/m.ts', `export function f() {}\n`);
  assert.deepEqual(names(callers(ix, 'f')), ['use']);
});

test('Go external test packages (pkg_test in the same directory) resolve their import of pkg', async () => {
  const ix = await workspace({
    'strs/strs.go': `package strs\nfunc Trim(s string) string { return s }\n`,
    'strs/example_test.go': `package strs_test\nimport "x/strs"\nfunc Example() { _ = strs.Trim(" a ") }\n`,
  });
  assert.deepEqual(names(callers(ix, 'Trim')), ['Example']);
});
