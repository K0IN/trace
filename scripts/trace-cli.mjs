/**
 * Print the caller tree for a function without VS Code (real WASM grammars).
 *   node scripts/trace-cli.mjs <dir> <function> [file-suffix] [depth=2]
 * `<function>` is `name` or `Class.name`.
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
await build({
    entryPoints: [join(root, 'src/core/indexer.ts')], outfile: join(root, 'out/bench/indexer.cjs'),
    bundle: true, platform: 'node', format: 'cjs', logLevel: 'warning',
    alias: { 'web-tree-sitter': join(root, 'node_modules/web-tree-sitter/web-tree-sitter.cjs') },
});
const { Indexer, discoverFiles } = createRequire(import.meta.url)(join(root, 'out/bench/indexer.cjs'));

const [dir, name, suffix = '', depthArg = '2'] = process.argv.slice(2);
if (!dir || !name) { console.error('usage: node scripts/trace-cli.mjs <dir> <function> [file-suffix] [depth]'); process.exit(2); }
const ix = new Indexer({ wasmDir: join(root, 'dist/wasm') });
await ix.ready();
const files = await discoverFiles(dir, ['node_modules', '.git', 'testdata']);
const t = performance.now();
await ix.indexFiles(files);
console.error(`indexed ${files.length} files in ${(performance.now() - t).toFixed(0)} ms`);

const short = name.split('.').pop();
const matches = (ix.index.fnsByCallName.get(short) ?? []).filter((f) => f.qualified === name && f.file.endsWith(suffix));
if (!matches.length) { console.error(`no function ${name} ${suffix}`); process.exit(1); }
const maxDepth = +depthArg;
const fmt = (e) => `L${e.site.line + 1}${e.site.guards.length ? ' [' + e.site.guards.map((g) => g.text).join(' ∧ ') + ']' : ''}`;
function print(fn, depth, chain) {
    const groups = ix.index.callersOf(fn);
    for (const g of groups) {
        const pad = '  '.repeat(depth);
        const rec = chain.has(g.caller.key) ? ' ↺' : '';
        const conf = g.confidence === 'exact' ? '' : ` (${g.confidence})`;
        console.log(`${pad}${g.caller.qualified}  ${relative(dir, g.caller.file)}  ${g.edges.map(fmt).join(' | ')}${conf}${rec}`);
        if (depth + 1 < maxDepth && !rec) print(g.caller, depth + 1, new Set([...chain, g.caller.key]));
    }
}
for (const fn of matches) {
    console.log(`== ${fn.qualified} ${relative(dir, fn.file)}:${fn.startLine + 1} — ${ix.index.callersOf(fn).length} callers`);
    print(fn, 1, new Set([fn.key]));
}
