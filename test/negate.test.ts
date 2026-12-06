import assert from 'node:assert/strict';
import { test } from 'node:test';
import { negate } from '../src/core/languages/common';

test('C-style negation reads naturally', () => {
  const cases: [string, string][] = [
    ['err != nil', 'err == nil'],
    ['n > 3', 'n <= 3'],
    ['a === b', 'a !== b'],
    ['ok', '!ok'],
    ['!ok', 'ok'],
    ['!isValid(x)', 'isValid(x)'],
    ['f(a, b)', '!f(a, b)'],
    ['!a || !b', 'a && b'],
    ['a && b', '!a || !b'],
    ['a && b || c', '!(a && b || c)'], // mixed operators: do not guess
    ['(x > 1)', 'x <= 1'],
    ['x instanceof Y', '!(x instanceof Y)'],
    ["s == 'a && b'", "s != 'a && b'"], // operators inside strings are ignored
  ];
  for (const [input, expected] of cases) {
    assert.equal(negate(input), expected, input);
  }
});

test('Python-style negation', () => {
  const cases: [string, string][] = [
    ['x', 'not x'],
    ['not x', 'x'],
    ['x is None', 'x is not None'],
    ['x is not None', 'x is None'],
    ['k in d', 'k not in d'],
    ['k not in d', 'k in d'],
    ['a == b', 'a != b'],
    ["not value or '\\n' not in value", "value and '\\n' in value"],
    ['a and b', 'not a or not b'],
    ['x if y else z', 'not (x if y else z)'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(negate(input, true), expected, input);
  }
});
