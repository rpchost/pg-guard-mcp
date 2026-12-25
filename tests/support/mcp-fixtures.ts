import type { AuditWriter } from "../../src/audit/index.js";
import type { QueryExecutionOutcome } from "../../src/db/index.js";
import { createLogger } from "../../src/logging/index.js";
import type { CatalogOriginLike } from "../../src/masking/index.js";
import { columnKey, Semaphore, type Runtime } from "../../src/pipeline/index.js";
import type { CompiledPolicy } from "../../src/policy/index.js";
import { AUDIT_KEY, MemorySink, openTestWriter } from "./audit-catalogue.js";
import { MemoryLogStream } from "./log-capture.js";
import { validatorPolicy } from "./validator-fixtures.js";

/** Fixture for pipeline and MCP tests. No network and no filesystem. */

export const CUSTOMERS_TABLE_ID = 10;

/** Catalog snapshot that matches the validator fixture policy: customers 10, orders 11. */
const catalog = new Map<string, CatalogOriginLike>([
  ["10:1", { schema: "public", table: "customers", column: "id" }],
  ["10:2", { schema: "public", table: "customers", column: "country" }],
  ["10:3", { schema: "public", table: "customers", column: "created_at" }],
  ["10:4", { schema: "public", table: "customers", column: "email" }],
  ["10:5", { schema: "public", table: "customers", column: "ssn" }],
  ["10:6", { schema: "public", table: "customers", column: "meta" }],
  ["11:1", { schema: "public", table: "orders", column: "id" }],
  ["11:2", { schema: "public", table: "orders", column: "customer_id" }],
  ["11:3", { schema: "public", table: "orders", column: "total" }],
]);

export function catalogLookup(tableId: number, columnId: number): CatalogOriginLike | undefined {
  return catalog.get(`${String(tableId)}:${String(columnId)}`);
}

export function fixtureColumns(): Runtime["columns"] {
  const map = new Map<string, { type: string; nullable: boolean }>([
    [columnKey("public", "customers", "id"), { type: "integer", nullable: false }],
    [columnKey("public", "customers", "country"), { type: "text", nullable: true }],
    [
      columnKey("public", "customers", "created_at"),
      { type: "timestamp with time zone", nullable: true },
    ],
    [columnKey("public", "customers", "email"), { type: "text", nullable: true }],
    [columnKey("public", "customers", "meta"), { type: "jsonb", nullable: true }],
    [columnKey("public", "orders", "id"), { type: "integer", nullable: false }],
    [columnKey("public", "orders", "customer_id"), { type: "integer", nullable: true }],
    [columnKey("public", "orders", "total"), { type: "numeric", nullable: true }],
  ]);
  return map;
}

export function successOutcome(
  columns: readonly string[],
  origins: readonly (readonly [number, number])[],
  rows: (string | null)[][],
): QueryExecutionOutcome {
  return {
    ok: true,
    columns: [...columns],
    fields: columns.map((name, index) => ({
      name,
      tableId: origins[index]?.[0] ?? 0,
      columnId: origins[index]?.[1] ?? 0,
    })),
    rows,
    rowCount: rows.length,
    truncated: false,
    bytesReceived: 120,
    durationMs: 4,
  };
}

export interface FixtureOptions {
  readonly policy?: CompiledPolicy;
  readonly sink?: MemorySink;
  readonly slots?: Semaphore;
  readonly outcomes?: ReadonlyMap<string, QueryExecutionOutcome>;
}

export interface McpFixture {
  readonly deps: Runtime;
  readonly sink: MemorySink;
  readonly logs: MemoryLogStream;
  readonly audit: AuditWriter;
  readonly policy: CompiledPolicy;
  readonly executed: { sql: string; maxRows: number }[];
}

/** Build runtime dependencies for tests, with a fake executor keyed by exact SQL. */
export async function createMcpFixture(options: FixtureOptions = {}): Promise<McpFixture> {
  const policy = options.policy ?? validatorPolicy();
  const sink = options.sink ?? new MemorySink();
  const audit = await openTestWriter({ sink, key: AUDIT_KEY, instanceId: "inst-test" });
  const executed: { sql: string; maxRows: number }[] = [];
  const outcomes = options.outcomes ?? new Map<string, QueryExecutionOutcome>();
  const logs = new MemoryLogStream();
  const logger = createLogger({ stream: logs, now: () => 1_700_000_000_000 });
  const deps: Runtime = {
    policy,
    audit,
    lookup: catalogLookup,
    columns: fixtureColumns(),
    slots: options.slots ?? new Semaphore(policy.limits.maxConcurrent),
    execute: (sql, currentPolicy) => {
      executed.push({ sql, maxRows: currentPolicy.limits.maxRows });
      const outcome = outcomes.get(sql);
      return Promise.resolve(
        outcome ?? {
          ok: false,
          code: "INVALID_QUERY",
          message: "the query is not valid",
        },
      );
    },
    logger,
    newTraceId: (() => {
      let n = 0;
      return () => {
        n += 1;
        return `trace-${String(n)}`;
      };
    })(),
    close: () => audit.close(),
  };
  return { deps, sink, logs, audit, policy, executed };
}
