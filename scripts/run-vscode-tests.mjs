/**
 * Run test/host/suite.ts inside a REAL VS Code (downloaded once into
 * .vscode-test/). Needs a display: on headless Linux run under xvfb
 * (`xvfb-run -a node scripts/run-vscode-tests.mjs`; this script does it for you).
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// `--screenshots`: drive demo/ and save the README images instead of running the host tests.
const shots = process.argv.includes('--screenshots');
const suite = shots ? 'screenshots' : 'suite';

if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.TRACE_XVFB) {
    const r = spawnSync('xvfb-run', ['-a', '-s', '-screen 0 1600x1000x24', 'node', fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
        stdio: 'inherit',
        env: { ...process.env, TRACE_XVFB: '1' },
    });
    process.exit(r.status ?? 1);
}

for (const script of ['esbuild.js', 'scripts/copy-wasm.mjs']) {
    const r = spawnSync('node', [join(root, script)], { stdio: ['ignore', 'ignore', 'inherit'] });
    if (r.status !== 0) process.exit(r.status ?? 1);
}

// The runner module that the extension host loads.
const runner = join(root, 'out', 'host', 'index.cjs');
await build({
    stdin: {
        contents: `exports.run = () => require('./${suite}.cjs').run();`,
        resolveDir: join(root, 'out', 'host'),
    },
    outfile: runner, bundle: false, platform: 'node', format: 'cjs', logLevel: 'warning',
}).catch(() => undefined);
await build({
    entryPoints: [join(root, `test/host/${suite}.ts`)], outfile: join(root, `out/host/${suite}.cjs`),
    bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], logLevel: 'warning',
});
(await import('node:fs')).writeFileSync(runner, `exports.run = () => require('./${suite}.cjs').run();\n`);

const vscodeExecutablePath = await downloadAndUnzipVSCode({
    cachePath: join(root, '.vscode-test'),
    version: process.env.VSCODE_VERSION ?? 'stable',
});
try {
    await runTests({
        vscodeExecutablePath,
        extensionDevelopmentPath: root,
        extensionTestsPath: runner,
        extensionTestsEnv: shots ? { TRACE_SHOT_DIR: join(root, 'docs', 'images') } : undefined,
        launchArgs: [
            join(root, shots ? 'demo' : 'test_code'),
            '--disable-extensions',
            '--disable-workspace-trust',
            '--no-sandbox',
            '--disable-gpu',
            `--user-data-dir=${join(root, '.vscode-test', 'user-data')}`,
        ],
    });
} catch (e) {
    console.error('Host tests failed:', e instanceof Error ? e.message : e);
    process.exit(1);
}
