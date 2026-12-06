import { join, resolve } from 'node:path';
import { Indexer } from '../src/core/indexer';
import type { CallerGroup, FunctionDef } from '../src/core/types';

export const WASM_DIR = resolve(__dirname, '..', 'dist', 'wasm');

/** Build an in-memory workspace: `{ 'a.py': '…' }` → indexed Indexer. */
export async function workspace(files: Record<string, string>): Promise<Indexer> {
  const ix = new Indexer({ wasmDir: process.env.TRACE_WASM_DIR ?? WASM_DIR });
  await ix.ready();
  for (const [name, text] of Object.entries(files)) {
    await ix.indexText(join('/ws', name), text);
  }
  return ix;
}

export function fn(ix: Indexer, qualified: string, file?: string): FunctionDef {
  const hits = [
    ...(ix.index as unknown as { fnByKey: Map<string, FunctionDef> }).fnByKey.values(),
  ].filter((f) => f.qualified === qualified && (!file || f.file.endsWith(file)));
  if (hits.length !== 1) {
    throw new Error(`expected exactly one function ${qualified}, found ${hits.length}`);
  }
  return hits[0];
}

export function callers(ix: Indexer, qualified: string, file?: string): CallerGroup[] {
  return ix.index.callersOf(fn(ix, qualified, file));
}

/** Compact, assertion-friendly view: `caller:line1,line2 [guards…]`. */
export function show(groups: CallerGroup[]): string[] {
  return groups.map(
    (g) =>
      `${g.caller.qualified}: ` +
      g.edges
        .map(
          (e) =>
            `L${e.site.line + 1}${e.site.guards.length ? ` {${e.site.guards.map((x) => x.text).join(' ∧ ')}}` : ''}`,
        )
        .join(' | '),
  );
}
