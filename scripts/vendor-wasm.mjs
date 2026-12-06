/**
 * Fetch the prebuilt tree-sitter wasm grammars from the GitHub releases of the
 * vendored submodule repos, so the wasm lives next to the grammar source
 * (vendor/<pkg>/<pkg>.wasm) and is version-consistent with the pinned tag.
 *
 * The submodule repos do not commit .wasm files (they are build artifacts);
 * their release assets are built from the same grammar.js at the same tag,
 * verified byte-identical to the npm-package wasm. This script downloads them
 * into the submodule working tree (gitignored) so `copy-wasm.mjs` can source
 * the wasm from the submodule instead of node_modules.
 *
 * Usage: npm run vendor:wasm
 */
import { existsSync, mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = join(dirname(new URL(import.meta.url).pathname), '..');
const vendor = join(root, 'vendor');

// pkg -> [tag, wasm asset names]
const GRAMMARS = {
    'tree-sitter-python': ['v0.25.0', ['tree-sitter-python.wasm']],
    'tree-sitter-go': ['v0.25.0', ['tree-sitter-go.wasm']],
    'tree-sitter-javascript': ['v0.25.0', ['tree-sitter-javascript.wasm']],
    'tree-sitter-typescript': ['v0.23.2', ['tree-sitter-typescript.wasm', 'tree-sitter-tsx.wasm']],
};

/**
 * True when the submodule's HEAD is the commit `tag` points at. CI checks
 * submodules out shallow and without tags (so `git describe` cannot work);
 * fetch just that tag when it is not already there.
 */
function atTag(dir, tag) {
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const tagCommit = () => git('rev-parse', `refs/tags/${tag}^{commit}`);
    try {
        const head = git('rev-parse', 'HEAD');
        try {
            return tagCommit() === head;
        } catch {
            git('fetch', '--depth=1', '--no-tags', 'origin', `refs/tags/${tag}:refs/tags/${tag}`);
            return tagCommit() === head;
        }
    } catch {
        return false;
    }
}

function fetchAsset(repo, tag, asset, dest) {
    const url = `https://github.com/tree-sitter/${repo}/releases/download/${tag}/${asset}`;
    const tmp = dest + '.tmp';
    execFileSync('curl', ['-sL', '--fail', url, '-o', tmp], { stdio: 'inherit' });
    writeFileSync(dest, readFileSync(tmp));
    unlinkSync(tmp);
}

for (const [pkg, [tag, assets]] of Object.entries(GRAMMARS)) {
    const dir = join(vendor, pkg);
    if (!existsSync(dir)) {
        console.error(`submodule missing: ${dir} (run: git submodule update --init --recursive)`);
        process.exit(1);
    }
    // verify the submodule is at the expected tag
    if (!atTag(dir, tag)) {
        console.error(`${pkg}: submodule is not at the expected tag ${tag}`);
        process.exit(1);
    }
    mkdirSync(dir, { recursive: true });
    for (const asset of assets) {
        const dest = join(dir, asset);
        if (existsSync(dest)) {
            console.log(`${pkg}/${asset}: already present`);
            continue;
        }
        console.log(`${pkg}/${asset}: downloading ${tag}…`);
        fetchAsset(pkg, tag, asset, dest);
    }
}
console.log('vendor wasm ready');