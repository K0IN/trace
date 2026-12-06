// @ts-check
const esbuild = require('esbuild');
const path = require('node:path');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').Plugin} */
const problemMatcher = {
    name: 'esbuild-problem-matcher',
    setup(build) {
        build.onStart(() => console.log('[watch] build started'));
        build.onEnd((result) => {
            for (const { text, location } of result.errors) {
                console.error(`✘ [ERROR] ${text}`);
                if (location) console.error(`    ${location.file}:${location.line}:${location.column}:`);
            }
            console.log('[watch] build finished');
        });
    },
};

async function main() {
    const ctx = await esbuild.context({
        entryPoints: ['src/extension.ts'],
        bundle: true,
        // CommonJS runs in every VS Code-compatible host (VS Code, Cursor,
        // VSCodium, Theia); ESM extension hosts are a recent addition.
        format: 'cjs',
        platform: 'node',
        target: 'node18',
        minify: production,
        sourcemap: !production,
        sourcesContent: false,
        outfile: 'dist/extension.js',
        external: ['vscode'],
        // Force the CJS build of web-tree-sitter: its ESM build reads
        // import.meta.url, which is undefined in a CJS bundle (crash on load).
        alias: {
            'web-tree-sitter': path.join(__dirname, 'node_modules/web-tree-sitter/web-tree-sitter.cjs'),
        },
        logLevel: 'silent',
        plugins: [problemMatcher],
    });
    if (watch) {
        await ctx.watch();
    } else {
        const result = await ctx.rebuild();
        await ctx.dispose();
        if (result.errors.length) process.exit(1);
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
