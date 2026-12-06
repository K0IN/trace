import { go } from './go';
import { makeJsFamilySpec } from './jsFamily';
import { python } from './python';
import { registerLanguage } from './spec';

export * from './spec';

export const typescript = makeJsFamilySpec('typescript', {
  ts: 'tree-sitter-typescript',
  mts: 'tree-sitter-typescript',
  cts: 'tree-sitter-typescript',
  tsx: 'tree-sitter-tsx',
});

export const javascript = makeJsFamilySpec('javascript', {
  js: 'tree-sitter-javascript',
  jsx: 'tree-sitter-javascript',
  mjs: 'tree-sitter-javascript',
  cjs: 'tree-sitter-javascript',
});

let registered = false;

/** Register the built-in languages (idempotent). */
export function registerBuiltinLanguages(): void {
  if (registered) {
    return;
  }
  registered = true;
  for (const spec of [python, go, typescript, javascript]) {
    registerLanguage(spec);
  }
}

registerBuiltinLanguages();
