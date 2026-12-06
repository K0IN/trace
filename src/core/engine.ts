import { Parser, Language } from 'web-tree-sitter';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The subset of a tree-sitter node the analyzer relies on. */
export interface TNode {
  readonly id: number;
  readonly type: string;
  readonly text: string;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startPosition: { readonly row: number; readonly column: number };
  readonly endPosition: { readonly row: number; readonly column: number };
  readonly parent: TNode | null;
  readonly children: readonly TNode[];
  readonly namedChildren: readonly TNode[];
  readonly childCount: number;
  readonly isNamed: boolean;
  child(index: number): TNode | null;
  fieldNameForChild(index: number): string | null;
  childForFieldName(name: string): TNode | null;
  childrenForFieldName(name: string): readonly TNode[];
}

export interface ParseResult {
  root: TNode;
  /**
   * Free the WASM syntax tree. MUST be called once `root` is no longer
   * needed: nodes hold a back-reference to the tree, so the garbage collector
   * alone never reclaims it and every leaked parse grows the WASM heap.
   */
  free(): void;
}

export interface EngineOptions {
  /** Directory holding `web-tree-sitter.wasm` and the grammar `.wasm` files. */
  wasmDir: string;
}

/**
 * Loads the tree-sitter runtime and grammars from `wasmDir` and parses text.
 * Pure WASM: no native modules, works in any VS Code-compatible host.
 *
 * Grammars are loaded lazily and cached, so a workspace that only contains
 * Go never pays for the Python grammar.
 */
export class Engine {
  private languages = new Map<string, Promise<Language>>();
  private parsers = new Map<string, Parser>();

  private constructor(private readonly opts: EngineOptions) {}

  static async create(opts: EngineOptions): Promise<Engine> {
    await Parser.init({
      locateFile: (name: string) => join(opts.wasmDir, name),
    });
    return new Engine(opts);
  }

  /** Parse `text` with the grammar stored in `<wasmDir>/<grammar>.wasm`. */
  async parse(text: string, grammar: string): Promise<ParseResult> {
    const parser = await this.parserFor(grammar);
    const tree = parser.parse(text);
    if (!tree) {
      throw new Error(`tree-sitter failed to parse with grammar ${grammar}`);
    }
    return { root: tree.rootNode as unknown as TNode, free: () => tree.delete() };
  }

  private async parserFor(grammar: string): Promise<Parser> {
    const cached = this.parsers.get(grammar);
    if (cached) {
      return cached;
    }
    const language = await this.loadLanguage(grammar);
    // Re-check: another caller may have created it while we awaited.
    let parser = this.parsers.get(grammar);
    if (!parser) {
      parser = new Parser();
      parser.setLanguage(language);
      this.parsers.set(grammar, parser);
    }
    return parser;
  }

  private loadLanguage(grammar: string): Promise<Language> {
    let p = this.languages.get(grammar);
    if (!p) {
      p = readFile(join(this.opts.wasmDir, `${grammar}.wasm`)).then((bytes) =>
        Language.load(bytes),
      );
      // A failed load must not poison the cache forever.
      p.catch(() => this.languages.delete(grammar));
      this.languages.set(grammar, p);
    }
    return p;
  }
}
