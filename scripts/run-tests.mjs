/**
 * Bundle test/*.test.ts with esbuild (node cannot resolve extension-less TS
 * imports) and run them with node's built-in test runner against the real
 * tree-sitter WASM grammars. No VS Code needed.
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// The extension tests load the shipped bundle, so always build it first.
for (const script of ['esbuild.js', 'scripts/copy-wasm.mjs']) {
    const r = spawnSync('node', [join(root, script)], { stdio: ['ignore', 'ignore', 'inherit'] });
    if (r.status !== 0) process.exit(r.status ?? 1);
}

const entries = readdirSync(join(root, 'test'))
    .filter((f) => f.endsWith('.test.ts'))
    .filter((f) => !process.argv[2] || f.includes(process.argv[2]))
    .map((f) => join(root, 'test', f));

await build({
    entryPoints: entries,
    outdir: join(root, 'out', 'test'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outExtension: { '.js': '.cjs' },
    sourcemap: 'inline',
    external: ['jsdom'],
    // esbuild picks the ESM build of web-tree-sitter (import.meta.url) whenever
    // the source uses `import`; in a CJS bundle that is undefined and crashes.
    alias: { 'web-tree-sitter': join(root, 'node_modules', 'web-tree-sitter', 'web-tree-sitter.cjs') },
    logLevel: 'warning',
});

const files = entries.map((e) => join(root, 'out', 'test', e.split('/').pop().replace(/\.ts$/, '.cjs')));
const r = spawnSync('node', ['--enable-source-maps', '--test', ...files], {
    stdio: 'inherit',
    env: { ...process.env, TRACE_WASM_DIR: join(root, 'dist', 'wasm') },
});
process.exit(r.status ?? 1);
