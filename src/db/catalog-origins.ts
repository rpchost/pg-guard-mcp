import type { MetadataClient } from "./types.js";

/** One column of an allowed relation, keyed by the ids PostgreSQL puts in result fields. */
export interface CatalogOrigin {
  readonly schema: string;
  readonly table: string;
  readonly column: string;
}

/** Map key: `${tableId}:${columnId}`. */
export type CatalogOriginMap = ReadonlyMap<string, CatalogOrigin>;

/** Fixed metadata query (never takes user SQL). Covers tables, views and partitioned tables. */
export const CATALOG_ORIGINS_SQL = `
SELECT c.oid AS table_oid,
       a.attnum AS column_id,
       n.nspname AS schema_name,
       c.relname AS table_name,
       a.attname AS column_name
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
 WHERE a.attnum > 0
   AND NOT a.attisdropped
   AND n.nspname = ANY($1::text[])
 ORDER BY c.oid, a.attnum`;

export function originKey(tableId: number, columnId: number): string {
  return `${String(tableId)}:${String(columnId)}`;
}

/**
 * Read the ids of every column in the allowed schemas (source plan L3 second check).
 * The caller passes the result to the masking origin check, so a result column can be
 * compared with the policy by id, not only by name.
 */
export async function loadCatalogOrigins(
  client: MetadataClient,
  schemas: readonly string[],
): Promise<CatalogOriginMap> {
  const result = await client.query(CATALOG_ORIGINS_SQL, [[...schemas]]);
  const map = new Map<string, CatalogOrigin>();
  for (const row of result.rows) {
    const tableId = Number(row.table_oid);
    const columnId = Number(row.column_id);
    const schema = row.schema_name;
    const table = row.table_name;
    const column = row.column_name;
    if (
      !Number.isInteger(tableId) ||
      !Number.isInteger(columnId) ||
      typeof schema !== "string" ||
      typeof table !== "string" ||
      typeof column !== "string"
    ) {
      throw new Error("catalog origin query returned an unexpected row");
    }
    map.set(originKey(tableId, columnId), { schema, table, column });
  }
  return map;
}
