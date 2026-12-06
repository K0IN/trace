import { cpSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const nm = join(root, 'node_modules');

// The packaged extension is self-contained: the web-tree-sitter runtime and
// every grammar live in dist/wasm next to the bundle.
mkdirSync(join(dist, 'wasm'), { recursive: true });

const runtimeSrc = join(nm, 'web-tree-sitter', 'web-tree-sitter.wasm');
if (!existsSync(runtimeSrc)) throw new Error(`missing ${runtimeSrc}`);
cpSync(runtimeSrc, join(dist, 'wasm', 'web-tree-sitter.wasm'));

// Grammars: prefer the pinned vendored submodule wasm, fall back to npm.
const grammars = [
    ['tree-sitter-python', 'tree-sitter-python.wasm'],
    ['tree-sitter-go', 'tree-sitter-go.wasm'],
    ['tree-sitter-javascript', 'tree-sitter-javascript.wasm'],
    ['tree-sitter-typescript', 'tree-sitter-typescript.wasm'],
    ['tree-sitter-typescript', 'tree-sitter-tsx.wasm'],
];
for (const [pkg, file] of grammars) {
    const vendored = join(root, 'vendor', pkg, file);
    const fromNpm = join(nm, pkg, file);
    const src = existsSync(vendored) ? vendored : fromNpm;
    if (!existsSync(src)) throw new Error(`missing grammar ${src} (run: npm run vendor:wasm)`);
    cpSync(src, join(dist, 'wasm', file));
}
console.log('wasm assets copied to dist/wasm');
