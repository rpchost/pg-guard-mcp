import type { MetadataClient, MetadataQueryResult } from "../../src/db/index.js";
import { SELF_CHECK_SQL } from "../../src/db/self-check.js";
import type { CompiledPolicy } from "../../src/policy/index.js";

export type MetadataRow = Record<string, unknown>;
export type MetadataRows = MetadataRow[];

export interface MetadataCall {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** In-memory MetadataClient for startup self-check tests. No network is used. */
export class FakeMetadataClient implements MetadataClient {
  readonly calls: MetadataCall[] = [];
  errorFor: string | undefined;
  errorText = "server error: secret value leaked";

  private readonly rows: Map<string, MetadataRows>;

  constructor(rows: Map<string, MetadataRows>) {
    this.rows = rows;
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<MetadataQueryResult> {
    await Promise.resolve();
    this.calls.push({ sql, params });
    if (this.errorFor === sql) {
      throw Object.assign(new Error(this.errorText), { code: "42501" });
    }
    return { rows: this.rows.get(sql) ?? [] };
  }

  set(sql: string, rows: MetadataRows): void {
    this.rows.set(sql, rows);
  }
}

/** First row of a named query, for a test to change one value. */
export function rowAt(rows: Map<string, MetadataRows>, sql: string, index = 0): MetadataRow {
  const row = (rows.get(sql) ?? [])[index];
  if (row === undefined) throw new Error("the fake metadata client has no row for this query");
  return row;
}

/**
 * A database that matches the policy: safe role, safe settings, policy relations of kind table,
 * grants equal to the policy and safe pg_catalog functions.
 */
export function healthyMetadata(policy: CompiledPolicy): Map<string, MetadataRows> {
  const rows = new Map<string, MetadataRows>();
  rows.set(SELF_CHECK_SQL.role, [
    {
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      rolbypassrls: false,
      rolinherit: false,
    },
  ]);
  rows.set(SELF_CHECK_SQL.memberships, []);
  rows.set(SELF_CHECK_SQL.settings, [
    {
      read_only: "on",
      server_encoding: "UTF8",
      standard_conforming_strings: "on",
    },
  ]);
  rows.set(SELF_CHECK_SQL.version, [{ server_version_num: "180000" }]);
  rows.set(SELF_CHECK_SQL.tls, [{ ssl: true }]);

  const relations: MetadataRows = [];
  const grants: MetadataRows = [];
  for (const schema of policy.policy.schemas) {
    for (const table of schema.tables) {
      relations.push({
        schema_name: schema.name,
        table_name: table.name,
        relkind: "r",
        reloptions: [],
        owner_name: policy.database.user,
      });
      for (const column of table.columns) {
        grants.push({
          schema_name: schema.name,
          table_name: table.name,
          column_name: column.name,
          can_select: column.class !== "denied",
          can_insert: false,
          can_update: false,
          can_delete: false,
          can_truncate: false,
          can_reference: false,
          can_trigger: false,
        });
      }
    }
  }
  rows.set(SELF_CHECK_SQL.relations, relations);
  rows.set(SELF_CHECK_SQL.ownerRights, []);
  rows.set(SELF_CHECK_SQL.grants, grants);
  rows.set(
    SELF_CHECK_SQL.schemaCreate,
    policy.policy.schemas.map((schema) => ({ schema_name: schema.name, can_create: false })),
  );
  rows.set(
    SELF_CHECK_SQL.functions,
    policy.policy.allowedFunctions.map((name) => ({
      function_name: name,
      volatility: "i",
      security_definer: false,
      returns_set: false,
      kind: "f",
    })),
  );
  return rows;
}
