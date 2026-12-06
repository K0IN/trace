/**
 * Index a real source tree and report speed, memory and caller-lookup latency.
 *   node scripts/bench.mjs <dir> [<dir>…]
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
await build({
    entryPoints: [join(root, 'src/core/indexer.ts')],
    outfile: join(root, 'out/bench/indexer.cjs'),
    bundle: true, platform: 'node', format: 'cjs', logLevel: 'warning',
    alias: { 'web-tree-sitter': join(root, 'node_modules/web-tree-sitter/web-tree-sitter.cjs') },
});
const { Indexer, discoverFiles } = createRequire(import.meta.url)(join(root, 'out/bench/indexer.cjs'));
const { TraceSession } = await (async () => {
    await build({
        entryPoints: [join(root, 'src/view/session.ts')], outfile: join(root, 'out/bench/session.cjs'),
        bundle: true, platform: 'node', format: 'cjs', logLevel: 'warning',
    });
    return createRequire(import.meta.url)(join(root, 'out/bench/session.cjs'));
})();

const dirs = process.argv.slice(2);
if (!dirs.length) { console.error('usage: node scripts/bench.mjs <dir>…'); process.exit(2); }

const ix = new Indexer({ wasmDir: join(root, 'dist/wasm') });
await ix.ready();
let t = performance.now();
const files = (await Promise.all(dirs.map((d) => discoverFiles(d, ['node_modules', '.git', 'testdata'])))).flat();
console.log(`discovered ${files.length} files in ${(performance.now() - t).toFixed(0)} ms`);
t = performance.now();
const maxLag = { v: 0 };
let last = performance.now();
const lagTimer = setInterval(() => { const n = performance.now(); maxLag.v = Math.max(maxLag.v, n - last - 10); last = n; }, 10);
const summary = await ix.indexFiles(files);
clearInterval(lagTimer);
const ms = performance.now() - t;
const st = ix.index.stats();
console.log(`indexed ${summary.indexed} (skipped ${summary.skipped}, failed ${summary.failed}) in ${(ms / 1000).toFixed(2)} s = ${(summary.indexed / (ms / 1000)).toFixed(0)} files/s`);
console.log(`${st.functions} functions, ${st.calls} calls; heap ${(process.memoryUsage().heapUsed / 1048576).toFixed(0)} MB, rss ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB; max event-loop stall ${maxLag.v.toFixed(0)} ms`);

// Caller lookup latency over the most-called names.
const byName = new Map();
for (const fi of [...ix.index.files.values()]) for (const c of fi.calls) byName.set(c.name, (byName.get(c.name) ?? 0) + 1);
const hubs = [...byName].sort((a, b) => b[1] - a[1]).slice(0, 2000);
let worst = { ms: 0 };
const times = [];
for (const [name, n] of hubs) {
    const fns = ix.index.fnsByCallName.get(name) ?? [];
    for (const f of fns.slice(0, 3)) {
        const s = performance.now();
        const g = ix.index.callersOf(f);
        const d = performance.now() - s;
        times.push(d);
        if (d > worst.ms) worst = { ms: d, name: f.qualified, file: f.file, callers: g.length, sites: n };
    }
}
times.sort((a, b) => a - b);
console.log(`callersOf over ${times.length} hub functions: p50 ${times[times.length >> 1]?.toFixed(2)} ms, p99 ${times[Math.floor(times.length * 0.99)]?.toFixed(2)} ms, worst ${worst.ms.toFixed(1)} ms (${worst.name}: ${worst.callers} callers, ${worst.sites} sites named so)`);
if (worst.name) {
    const f = ix.index.fnsByCallName.get(worst.name.split('.').pop())?.find((x) => x.qualified === worst.name);
    const s = performance.now();
    const sess = new TraceSession(ix.index, f, { hideAmbiguous: false, pageSize: 200 });
    const first = performance.now() - s;
    const s2 = performance.now();
    sess.expandAll(600);
    console.log(`TraceSession(${worst.name}): first level ${first.toFixed(1)} ms; expandAll(600 nodes) ${(performance.now() - s2).toFixed(0)} ms, ${sess.size} nodes`);
}
