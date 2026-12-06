import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { TraceController, type ControllerHost } from '../src/view/controller';
import { renderPage } from '../src/view/render';
import { fn, workspace } from './helpers';

/**
 * Closed loop: the real controller renders real HTML into a jsdom page that
 * runs the REAL client script; clicks in the page post messages that go back
 * into the controller, whose replies are delivered to the page.
 */
async function harness(files: Record<string, string>, pageSize = 200) {
  const ix = await workspace(files);
  const toExtension: Record<string, unknown>[] = [];
  const opened: unknown[] = [];
  const dom = new JSDOM(renderPage('nonce123', 'vscode-resource:'), {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      (window as unknown as Record<string, unknown>).acquireVsCodeApi = () => ({
        postMessage: (m: Record<string, unknown>) => {
          toExtension.push(m);
          queueMicrotask(() => controller.handle(m));
        },
      });
    },
  });
  const win = dom.window;
  const host: ControllerHost = {
    displayPath: (f) => f.replace('/ws/', ''),
    post: (m) => win.dispatchEvent(new win.MessageEvent('message', { data: m })),
    open: (l) => void opened.push(l),
    options: () => ({ hideAmbiguous: false, pageSize }),
    setHideAmbiguous: () => undefined,
    sessionChanged: () => undefined,
    info: () => undefined,
    showGraph: () => undefined,
  };
  const controller = new TraceController(ix.index, host);
  const flush = () => new Promise((r) => setTimeout(r, 0));
  await flush(); // page script posted `ready`
  const $ = (sel: string) => win.document.querySelector(sel) as HTMLElement | null;
  const $$ = (sel: string) => [...win.document.querySelectorAll(sel)] as HTMLElement[];
  return { ix, controller, win, toExtension, opened, flush, $, $$ };
}

test('client script: ready handshake, render, expand a caller, jump to a call site', async () => {
  const h = await harness({
    'a.py': `def t(): pass\ndef m():\n    if x:\n        t()\n    t()\ndef top(): m()\n`,
  });
  assert.ok(h.toExtension.some((m) => m.type === 'ready'));
  h.controller.trace(fn(h.ix, 't'));
  await h.flush();
  assert.match(h.$('#header')?.textContent ?? '', /t/);
  const m = h.$$('#tree .node:not(.root)').find((n) => n.querySelector('.fn')?.textContent === 'm');
  assert.ok(m, 'caller m rendered');
  // the FULL trace is shown on open: m is expanded and its caller `top` already rendered
  assert.equal(m.classList.contains('open'), true);
  assert.equal(m.querySelectorAll(':scope > .sites .site').length, 2); // two calls grouped under one caller
  assert.deepEqual(
    [...m.querySelectorAll(':scope > .sites .ln')].map((e) => e.textContent),
    ['L4', 'L5'],
  );
  assert.equal(m.querySelector(':scope > .children .fn')?.textContent, 'top');
  assert.equal(h.toExtension.filter((x) => x.type === 'toggle').length, 0);

  // collapse and re-expand locally; the host only hears about the toggles
  (m.querySelector('.tw') as HTMLElement).click();
  assert.equal(m.classList.contains('open'), false);
  (m.querySelector('.tw') as HTMLElement).click();
  assert.equal(m.classList.contains('open'), true);
  assert.equal(h.toExtension.filter((x) => x.type === 'toggle').length, 2);
  assert.equal(h.controller.session?.get(m.dataset.id as string)?.children.length, 1); // loaded once

  // clicking a call-site row jumps to that exact call
  (m.querySelectorAll(':scope > .sites .site')[1] as HTMLElement).click();
  await h.flush();
  assert.deepEqual(h.opened.at(-1), { file: '/ws/a.py', line: 4, col: 4, endLine: 4, endCol: 5 });
  // clicking a condition chip jumps to the `if`
  (m.querySelector(':scope > .sites .g') as HTMLElement).click();
  await h.flush();
  assert.deepEqual(h.opened.at(-1), {
    file: '/ws/a.py',
    line: 2,
    col: 0,
    endLine: undefined,
    endCol: undefined,
  });
});

test('client script: root-level "show all" works for a hub with more callers than a page', async () => {
  const src = Array.from({ length: 25 }, (_, i) => `def c${i}(): hub()`).join('\n');
  const h = await harness({ 'a.py': `def hub(): pass\n${src}\n` }, 10);
  h.controller.trace(fn(h.ix, 'hub'));
  await h.flush();
  assert.equal(h.$$('#tree .node:not(.root)').length, 10);
  const more = h.$('#tree .more');
  assert.ok(more, 'paging row exists');
  assert.match(more.textContent ?? '', /15 more callers/);
  more.click();
  await h.flush();
  assert.ok(h.toExtension.some((m) => m.type === 'more' && m.id === '0'));
  assert.equal(
    h
      .$$('#tree .node:not(.root)')
      .filter(
        (n) =>
          n.dataset.id !== undefined && n.parentElement?.parentElement?.classList.contains('root'),
      ).length,
    25,
  );
  assert.equal(h.$('#tree .more'), null);
});

test('client script: expand all / collapse all / focus / hide-ambiguous', async () => {
  const h = await harness({
    'a.ts': `export function dup() {}\nexport function inA() { dup(); }\nfunction top() { inA(); }`,
    'b.ts': `export function dup() {}`,
    'c.ts': `export function inC() { dup(); }`,
  });
  h.controller.trace(fn(h.ix, 'dup', 'a.ts'));
  await h.flush();
  (h.$('[data-act="expandAll"]') as HTMLElement).click();
  await h.flush();
  assert.ok(
    h.$$('#tree .fn').some((e) => e.textContent === 'top'),
    'expanded the chain to top',
  );
  (h.$('[data-act="collapseAll"]') as HTMLElement).click();
  await h.flush();
  assert.equal(h.$$('#tree .node.open:not(.root)').length, 0);
  // focus (⌖) re-roots the trace on that caller
  (h.$$('#tree .focus')[0] as HTMLElement).click();
  await h.flush();
  assert.ok(['inA', 'inC'].includes(h.controller.session?.root.fn.name ?? ''));
  // the checkbox posts the preference
  const box = h.$('#hideAmbiguous') as HTMLInputElement;
  box.checked = true;
  box.dispatchEvent(new h.win.Event('change', { bubbles: true }));
  assert.ok(h.toExtension.some((m) => m.type === 'hideAmbiguous' && m.value === true));
});

test('a capped hub is reported as unattributed, not as an entry point', async () => {
  const classes = Array.from({ length: 12 }, (_, i) => `class K${i} { close() {} }`).join('\n');
  const h = await harness({
    'a.ts': `${classes}\nexport function use(x: any) { x.close(); x.close(); }\n`,
  });
  h.controller.trace(fn(h.ix, 'K3.close'));
  await h.flush();
  const text = h.$('#tree')?.textContent ?? '';
  assert.match(text, /No callers could be attributed/);
  assert.match(text, /2 calls to close\(\) not attributed/);
  assert.match(text, /shared by 12 functions/);
  assert.doesNotMatch(text, /entry point/);
});
