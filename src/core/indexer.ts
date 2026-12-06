import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { analyzeFile, guardsAt } from './analyze';
import { CallIndex } from './callIndex';
import { Engine } from './engine';
import { languageForPath } from './languages';
import type { FileIndex, Guard } from './types';

export interface IndexerOptions {
  /** Directory with `web-tree-sitter.wasm` and grammar wasm files. */
  wasmDir: string;
  /** Files larger than this are skipped (generated / vendored bundles). */
  maxFileBytes?: number;
}

export interface IndexProgress {
  done: number;
  total: number;
}

export interface IndexSummary {
  indexed: number;
  skipped: number;
  failed: number;
}

/** Directories never worth indexing when discovering files without an IDE. */
export const DEFAULT_SKIP_DIRS = [
  'node_modules',
  'dist',
  'out',
  'build',
  'target',
  'vendor',
  '__pycache__',
  'venv',
  'site-packages',
];

const YIELD_EVERY_MS = 12;
const READ_BATCH = 32;

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Heuristic for minified / generated one-line bundles. */
function looksMinified(text: string): boolean {
  if (text.length < 20_000) {
    return false;
  }
  let lines = 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    lines++;
  }
  return text.length / lines > 400;
}

/**
 * Parses files and keeps a {@link CallIndex} current. Knows nothing about
 * VS Code, so it is usable from tests, scripts and benchmarks.
 */
export class Indexer {
  readonly index = new CallIndex();
  private engine: Promise<Engine>;
  /** Files larger than this are skipped; adjustable between indexing runs. */
  maxFileBytes: number;
  // Per-file counter bumped by every in-memory update, so a slow disk read
  // can never overwrite newer editor text.
  private generation = new Map<string, number>();
  private clock = 0;

  constructor(opts: IndexerOptions) {
    this.maxFileBytes = opts.maxFileBytes ?? 1_048_576;
    this.engine = Engine.create({ wasmDir: opts.wasmDir });
    // Surface init failures on first use instead of as an unhandled rejection.
    this.engine.catch(() => undefined);
  }

  /** Resolves once the WASM runtime is up; rejects with the real reason if not. */
  async ready(): Promise<void> {
    await this.engine;
  }

  /**
   * Parse in-memory text (editors with unsaved changes) and index it.
   * Returns undefined for unsupported / unparseable input.
   */
  async indexText(file: string, text: string): Promise<FileIndex | undefined> {
    const stamp = ++this.clock;
    this.generation.set(file, stamp);
    return this.analyze(file, text);
  }

  /** Read from disk and index, unless the file is unsuitable or went stale. */
  async indexFile(file: string): Promise<'indexed' | 'skipped' | 'failed'> {
    const lang = languageForPath(file);
    if (!lang) {
      return 'skipped';
    }
    const started = this.generation.get(file) ?? 0;
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > this.maxFileBytes) {
        return 'skipped';
      }
      const text = await readFile(file, 'utf8');
      return await this.indexLoaded(file, text, started);
    } catch {
      return 'failed';
    }
  }

  private async indexLoaded(
    file: string,
    text: string,
    startedGeneration: number,
  ): Promise<'indexed' | 'skipped' | 'failed'> {
    if (text.length > this.maxFileBytes || looksMinified(text)) {
      return 'skipped';
    }
    if ((this.generation.get(file) ?? 0) !== startedGeneration) {
      return 'skipped'; // editor text arrived meanwhile and is newer
    }
    try {
      return (await this.analyze(file, text)) ? 'indexed' : 'skipped';
    } catch {
      return 'failed';
    }
  }

  private async analyze(file: string, text: string): Promise<FileIndex | undefined> {
    const lang = languageForPath(file);
    if (!lang) {
      return undefined;
    }
    const engine = await this.engine;
    const { root, free } = await engine.parse(text, lang.grammar);
    try {
      const result = analyzeFile(root, text, file, lang.spec);
      this.index.set(result);
      return result;
    } finally {
      free();
    }
  }

  /**
   * Index many files. Reads are batched; parsing is sequential (WASM is
   * single-threaded) and yields to the event loop regularly so the editor
   * stays responsive during the initial scan.
   */
  async indexFiles(
    files: readonly string[],
    onProgress?: (p: IndexProgress) => void,
    isCancelled: () => boolean = () => false,
  ): Promise<IndexSummary> {
    const summary: IndexSummary = { indexed: 0, skipped: 0, failed: 0 };
    let sliceStart = Date.now();
    let done = 0;

    for (let i = 0; i < files.length; i += READ_BATCH) {
      if (isCancelled()) {
        break;
      }
      const batch = files.slice(i, i + READ_BATCH);
      const loaded = await Promise.all(
        batch.map(async (file) => {
          const started = this.generation.get(file) ?? 0;
          try {
            const info = await stat(file);
            if (!info.isFile() || info.size > this.maxFileBytes) {
              return { file, started, text: undefined };
            }
            return { file, started, text: await readFile(file, 'utf8') };
          } catch {
            return { file, started, text: null };
          }
        }),
      );
      for (const item of loaded) {
        if (item.text === null) {
          summary.failed++;
        } else if (item.text === undefined) {
          summary.skipped++;
        } else {
          summary[await this.indexLoaded(item.file, item.text, item.started)]++;
        }
        done++;
        if (Date.now() - sliceStart > YIELD_EVERY_MS) {
          onProgress?.({ done, total: files.length });
          await tick();
          sliceStart = Date.now();
        }
      }
    }
    onProgress?.({ done, total: files.length });
    if (files.length > 50) {
      this.index.pruneRefs();
    }
    return summary;
  }

  remove(file: string): void {
    this.generation.delete(file);
    this.index.delete(file);
  }

  /** Conditions that must hold to reach (line, col) of `text`. */
  async guardsAt(file: string, text: string, line: number, col: number): Promise<Guard[]> {
    const lang = languageForPath(file);
    if (!lang) {
      return [];
    }
    const engine = await this.engine;
    const { root, free } = await engine.parse(text, lang.grammar);
    try {
      return guardsAt(root, text, lang.spec, line, col);
    } finally {
      free();
    }
  }
}

/**
 * Breadth-first source discovery for use outside an IDE (tests, benchmarks,
 * CLI). Hidden directories and `skipDirs` are not entered; symlinked
 * directories are never followed.
 */
export async function discoverFiles(
  root: string,
  skipDirs: readonly string[] = DEFAULT_SKIP_DIRS,
): Promise<string[]> {
  const skip = new Set(skipDirs);
  const out: string[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const dir = queue.shift() as string;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name) && !e.name.startsWith('.')) {
          queue.push(full);
        }
      } else if (e.isFile() && languageForPath(full)) {
        out.push(full);
      }
    }
  }
  return out;
}
