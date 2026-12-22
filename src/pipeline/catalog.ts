import type { MetadataClient } from "../db/index.js";
import type { CompiledPolicy } from "../policy/index.js";
import {
  toolError,
  type ColumnDescription,
  type DescribeTableResult,
  type ListTablesResult,
  type TableListEntry,
} from "./types.js";

/**
 * Fixed, parameterised metadata query for `describe_table` (never takes user SQL).
 * Only the policy schema names and table names are passed as parameters.
 */
export const TABLE_COLUMNS_SQL = `
SELECT n.nspname AS schema_name,
       c.relname AS table_name,
       a.attname AS column_name,
       pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
       NOT a.attnotnull AS nullable
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
 WHERE a.attnum > 0
   AND NOT a.attisdropped
   AND n.nspname = ANY($1::text[])
   AND c.relname = ANY($2::text[])
 ORDER BY n.nspname, c.relname, a.attnum`;

export interface ColumnMetadata {
  readonly type: string;
  readonly nullable: boolean;
}

/** Key: `schema.table.column`. Readable columns only (allowed or masked). */
export type ColumnMetadataMap = ReadonlyMap<string, ColumnMetadata>;

export function columnKey(schema: string, table: string, column: string): string {
  return `${schema}.${table}.${column}`;
}

/**
 * Read column types and nullability for the readable columns of the policy.
 * The result is loaded once at startup, like the catalog origin snapshot.
 */
export async function loadColumnMetadata(
  client: MetadataClient,
  policy: CompiledPolicy,
): Promise<ColumnMetadataMap> {
  const schemas: string[] = [];
  const tables: string[] = [];
  const readable = new Set<string>();
  for (const schema of policy.policy.schemas) {
    schemas.push(schema.name);
    for (const table of schema.tables) {
      tables.push(table.name);
      for (const column of table.columns) {
        if (column.class !== "denied") {
          readable.add(columnKey(schema.name, table.name, column.name));
        }
      }
    }
  }
  const result = await client.query(TABLE_COLUMNS_SQL, [schemas, tables]);
  const map = new Map<string, ColumnMetadata>();
  for (const row of result.rows) {
    const schema = row.schema_name;
    const table = row.table_name;
    const column = row.column_name;
    const dataType = row.data_type;
    const nullable = row.nullable;
    if (
      typeof schema !== "string" ||
      typeof table !== "string" ||
      typeof column !== "string" ||
      typeof dataType !== "string" ||
      typeof nullable !== "boolean"
    ) {
      throw new Error("column metadata query returned an unexpected row");
    }
    const key = columnKey(schema, table, column);
    if (!readable.has(key)) continue;
    map.set(key, { type: dataType, nullable });
  }
  return map;
}

/** Allowed schemas and relations with the config description. Deterministic order. */
export function listTables(policy: CompiledPolicy, schemaFilter?: string): ListTablesResult {
  const tables: TableListEntry[] = [];
  for (const schema of policy.policy.schemas) {
    if (schemaFilter !== undefined && schema.name !== schemaFilter) continue;
    for (const table of schema.tables) {
      tables.push(
        table.description !== undefined
          ? { schema: schema.name, name: table.name, description: table.description }
          : { schema: schema.name, name: table.name },
      );
    }
  }
  return { tables };
}

/** Allowed columns of one allowed table. Denied columns are never listed. */
export function describeTable(
  policy: CompiledPolicy,
  columns: ColumnMetadataMap,
  schemaName: string,
  tableName: string,
): DescribeTableResult {
  const schema = policy.policy.schemas.find((candidate) => candidate.name === schemaName);
  if (schema === undefined) {
    return toolError("SCHEMA_NOT_ALLOWED", "the schema is not in the policy");
  }
  const table = schema.tables.find((candidate) => candidate.name === tableName);
  if (table === undefined) {
    return toolError("TABLE_NOT_ALLOWED", "the table is not in the policy");
  }
  const described: ColumnDescription[] = [];
  for (const column of table.columns) {
    if (column.class === "denied") continue;
    const metadata = columns.get(columnKey(schemaName, tableName, column.name));
    if (metadata === undefined) {
      return toolError(
        "METADATA_UNAVAILABLE",
        "column metadata is not available; restart the server",
      );
    }
    described.push({
      name: column.name,
      type: metadata.type,
      nullable: metadata.nullable,
      classification: column.class,
    });
  }
  const base = { schema: schemaName, table: tableName, columns: described };
  return table.description !== undefined ? { ...base, description: table.description } : base;
}
