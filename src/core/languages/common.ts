import type { TNode } from '../engine';
import type { Guard, GuardKind } from '../types';

/** Collapse whitespace so multi-line conditions render on one line. */
export function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function guard(kind: GuardKind, text: string, at: TNode): Guard {
  return { kind, text: clip(normalize(text)), line: at.startPosition.row };
}

function clip(s: string, max = 240): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Strip parentheses that wrap the WHOLE expression: `(a) && (b)` is kept. */
export function unwrapParens(text: string): string {
  let s = text.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
        if (depth === 0 && i !== s.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll) {
      break;
    }
    s = s.slice(1, -1).trim();
  }
  return s;
}

/** Source of a condition node, parentheses and layout removed. */
export function condText(node: TNode | null | undefined): string | undefined {
  if (!node) {
    return undefined;
  }
  return normalize(unwrapParens(node.text));
}

/** Replace the contents of brackets and strings with `_` (same length). */
function mask(text: string): string {
  const out: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      out.push('_');
      if (ch === '\\') {
        i++;
        out.push('_');
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out.push('_');
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      out.push(depth === 1 ? ch : '_');
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      out.push(depth === 0 ? ch : '_');
    } else {
      out.push(depth > 0 ? '_' : ch);
    }
  }
  return out.join('');
}

const SYMBOL_FLIP: Record<string, string> = {
  '===': '!==',
  '!==': '===',
  '==': '!=',
  '!=': '==',
  '<=': '>',
  '>=': '<',
  '<': '>=',
  '>': '<=',
};
const SYMBOL_CMP = /===|!==|==|!=|<=|>=|(?<![<>=!-])<(?![<=])|(?<![-=<>])>(?![>=])/g;
const SYMBOL_LOGICAL = /&&|\|\||\?\?|\?|\binstanceof\b|\bin\b|\s=>/;

const WORD_FLIP: Record<string, string> = {
  '==': '!=',
  '!=': '==',
  '<=': '>',
  '>=': '<',
  '<': '>=',
  '>': '<=',
  ' is not ': ' is ',
  ' is ': ' is not ',
  ' not in ': ' in ',
  ' in ': ' not in ',
};
const WORD_CMP =
  / is not | not in | is | in |==|!=|<=|>=|(?<![<>=!-])<(?![<=])|(?<![-=<>])>(?![>=])/g;
const WORD_LOGICAL = /\band\b|\bor\b|\bif\b|\blambda\b/;

/**
 * De Morgan over a flat chain of one operator: `a || b` → `!a && !b`.
 * Returns undefined for mixed operators, ternaries, or a single operand.
 */
function deMorgan(t: string, m: string, word: boolean): string | undefined {
  const AND = word ? /\sand\s/g : /&&/g;
  const OR = word ? /\sor\s/g : /\|\|/g;
  if (word ? /\bif\b|\blambda\b/.test(m) : /\?/.test(m)) {
    return undefined;
  }
  const ands = [...m.matchAll(AND)];
  const ors = [...m.matchAll(OR)];
  if (ands.length > 0 === ors.length > 0) {
    return undefined; // none, or mixed
  }
  const seps = ands.length > 0 ? ands : ors;
  const parts: string[] = [];
  let last = 0;
  for (const sep of seps) {
    parts.push(t.slice(last, sep.index));
    last = (sep.index ?? 0) + sep[0].length;
  }
  parts.push(t.slice(last));
  const joiner = ands.length > 0 ? (word ? ' or ' : ' || ') : word ? ' and ' : ' && ';
  return parts.map((p) => negate(p, word)).join(joiner);
}

/**
 * Logical negation that reads naturally: `err != nil` → `err == nil`,
 * `!ok` → `ok`, anything complex → `!(…)`. `word` selects Python style
 * (`not x`, `is not`) over C style (`!x`).
 */
export function negate(condition: string, word = false): string {
  const t = unwrapParens(normalize(condition));
  const m = mask(t);
  const flipped = deMorgan(t, m, word);
  if (flipped !== undefined) {
    return flipped;
  }
  if (word) {
    if (WORD_LOGICAL.test(m)) {
      return `not (${t})`;
    }
    if (/^not\s/.test(m)) {
      const rest = t.slice(4).trim();
      if (!WORD_LOGICAL.test(mask(rest)) && !/\s(==|!=|<|>|in|is)\s/.test(mask(rest))) {
        return unwrapParens(rest);
      }
      return `not (${t})`;
    }
    const cmps = [...m.matchAll(WORD_CMP)];
    if (cmps.length === 1) {
      const c = cmps[0];
      const flip = WORD_FLIP[c[0]];
      if (flip) {
        return t.slice(0, c.index) + flip + t.slice((c.index ?? 0) + c[0].length);
      }
    }
    return /^\S+$/.test(m) ? `not ${t}` : `not (${t})`;
  }
  if (SYMBOL_LOGICAL.test(m)) {
    return `!(${t})`;
  }
  if (m.startsWith('!') && !m.startsWith('!=') && /^\S+$/.test(m.slice(1))) {
    return unwrapParens(t.slice(1));
  }
  const cmps = [...m.matchAll(SYMBOL_CMP)];
  if (cmps.length === 1) {
    const c = cmps[0];
    return t.slice(0, c.index) + SYMBOL_FLIP[c[0]] + t.slice((c.index ?? 0) + c[0].length);
  }
  return /^[\w$.]+(\(\S*\))?$/.test(m) ? `!${t}` : `!(${t})`;
}

/** Source text between the start of `parent` and the start of `child`. */
export function headerBefore(source: string, parent: TNode, child: TNode): string {
  return normalize(source.slice(parent.startIndex, child.startIndex))
    .replace(/[:{]\s*$/, '')
    .trim();
}

/** Real statements of a block, comments dropped. */
export function statementsOf(block: TNode): TNode[] {
  let list: readonly TNode[] = block.namedChildren;
  // Go wraps a block's statements in a `statement_list`.
  if (list.length === 1 && list[0].type === 'statement_list') {
    list = list[0].namedChildren;
  }
  return list.filter((n) => n.type !== 'comment');
}

/** Containers whose LAST statement decides whether control can fall out. */
const BLOCK_TYPES = new Set(['block', 'statement_block', 'statement_list']);

/**
 * Does control always leave through `node`? True for a terminator statement
 * or a block whose last statement is one. Deliberately conservative: it never
 * looks inside try/loops/switch/nested defs — a `return` in there says nothing
 * about the enclosing branch, and a false "always exits" invents guards.
 */
export function terminates(
  node: TNode | null | undefined,
  terminators: ReadonlySet<string>,
): boolean {
  if (!node) {
    return false;
  }
  if (terminators.has(node.type)) {
    return true;
  }
  if (node.type === 'expression_statement') {
    const call = node.namedChildren[0];
    return (
      call !== undefined && terminators.has(`call:${call.childForFieldName('function')?.text}`)
    );
  }
  if (!BLOCK_TYPES.has(node.type)) {
    return false;
  }
  const stmts = statementsOf(node);
  return stmts.length > 0 && terminates(stmts[stmts.length - 1], terminators);
}

export interface Arm {
  /** Undefined for the final `else`. */
  condition: string | undefined;
  body: TNode | null;
  at: TNode;
}

/**
 * Early-exit guards after an if/elif/else chain: for each leading arm that
 * always terminates, execution continues only when its condition was false.
 * Stops at the first arm that can fall through (later arms then say nothing
 * simple about the code after the chain).
 */
export function exitGuardsFromArms(
  arms: Arm[],
  terminators: ReadonlySet<string>,
  word: boolean,
): Guard[] | undefined {
  const out: Guard[] = [];
  for (const arm of arms) {
    if (arm.condition === undefined || !terminates(arm.body, terminators)) {
      break;
    }
    out.push({
      kind: 'exit',
      text: clip(negate(arm.condition, word)),
      line: arm.at.startPosition.row,
    });
  }
  return out.length ? out : undefined;
}

/** `a.b.c` → `c`; `pkg` → `pkg`. */
export function lastSegment(text: string): string {
  const i = Math.max(text.lastIndexOf('.'), text.lastIndexOf('/'));
  return i < 0 ? text : text.slice(i + 1);
}

/**
 * Text of a parameter/argument list node for display: no outer parentheses,
 * whitespace collapsed, clipped. Slices the source instead of `node.text` so a
 * huge literal argument never becomes a huge string.
 */
export function listText(
  source: string,
  node: TNode | null | undefined,
  max = 90,
): string | undefined {
  if (!node) {
    return undefined;
  }
  const raw = source.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + max * 4));
  let t = normalize(raw);
  if (t.startsWith('(') && node.endIndex - node.startIndex <= max * 4 && t.endsWith(')')) {
    t = t.slice(1, -1).trim();
  } else if (t.startsWith('(')) {
    t = t.slice(1);
  }
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Directory part of a forward-slash path. */
export function dirname(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/** Resolve `.` / `..` segments of a forward-slash path. */
export function normalizePath(path: string): string {
  const out: string[] = [];
  for (const seg of path.split('/')) {
    if (seg === '..') {
      out.pop();
    } else if (seg !== '.' && seg !== '') {
      out.push(seg);
    }
  }
  return (path.startsWith('/') ? '/' : '') + out.join('/');
}

/**
 * Of several same-named candidates keep those sharing the longest directory
 * prefix with `importer` — the project's own module beats an unrelated one.
 */
export function closest(importer: string, candidates: readonly string[]): string[] {
  if (candidates.length <= 1) {
    return [...candidates];
  }
  const common = (a: string, b: string) => {
    const x = a.split('/');
    const y = b.split('/');
    let n = 0;
    while (n < x.length && n < y.length && x[n] === y[n]) {
      n++;
    }
    return n;
  };
  let best = -1;
  let out: string[] = [];
  for (const c of candidates) {
    const score = common(importer, c);
    if (score > best) {
      best = score;
      out = [c];
    } else if (score === best) {
      out.push(c);
    }
  }
  return out;
}
