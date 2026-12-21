import { loadModule, parseSync } from "libpg-query";

// The WASM module must be loaded once before parseSync can run.
await loadModule();

/** Parse one SQL string with the pinned PG 18 parser. Throws SqlError on bad syntax. */
export function parseSqlAst(sql: string): unknown {
  return parseSync(sql);
}
