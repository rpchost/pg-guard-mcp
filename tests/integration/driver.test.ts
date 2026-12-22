import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { QueryConfig } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  executeQuery,
  loadCatalogOrigins,
  PgMetadataClient,
  originKey,
  PgSession,
  SELF_CHECK_SQL,
  type QueryExecutionOutcome,
  type QueryExecutionSuccess,
} from "../../src/db/index.js";
import { prepareResult } from "../../src/masking/index.js";
import type { CompiledPolicy } from "../../src/policy/index.js";
import { validateSql } from "../../src/sql/validator/index.js";
import { validatorPolicy } from "../support/validator-fixtures.js";
import {
  ADMIN_PASSWORD,
  ADMIN_USER,
  DB_NAME,
  FIXTURE_SCHEMA,
  PG_MAJORS,
  adminRows,
  adminSettings,
  adminSql,
  startPostgres,
  withClient,
  type PgMajor,
} from "./support/database.js";

const basePolicy = validatorPolicy();
const containers = new Map<PgMajor, StartedPostgreSqlContainer>();

function containerFor(major: PgMajor): StartedPostgreSqlContainer {
  const container = containers.get(major);
  if (container === undefined) throw new Error("the container is not started");
  return container;
}

function executorPolicy(
  major: PgMajor,
  limits: Partial<CompiledPolicy["limits"]> = {},
): CompiledPolicy {
  const settings = adminSettings(containerFor(major));
  return {
    ...basePolicy,
    database: {
      host: settings.host,
      port: settings.port,
      database: DB_NAME,
      user: ADMIN_USER,
      ssl: "insecure",
    },
    limits: { ...basePolicy.limits, ...limits },
  };
}

function expectSuccess(outcome: QueryExecutionOutcome): QueryExecutionSuccess {
  if (!outcome.ok) throw new Error(`expected success, got ${outcome.code}`);
  return outcome;
}

describe("driver pins and executor on real PostgreSQL", () => {
  beforeAll(async () => {
    for (const major of PG_MAJORS) {
      const container = await startPostgres(major);
      containers.set(major, container);
      await adminSql(container, FIXTURE_SCHEMA);
    }
  });

  afterAll(async () => {
    for (const container of containers.values()) {
      await container.stop();
    }
  });

  it.each(PG_MAJORS)(
    "PG %i (V4): only queryMode extended rejects a stacked statement",
    async (major) => {
      const settings = adminSettings(containerFor(major));
      await withClient(settings, ADMIN_PASSWORD, async (client) => {
        const simple: unknown = await client.query("SELECT 1 AS a; SELECT 2 AS b");
        expect(Array.isArray(simple)).toBe(true);
        if (Array.isArray(simple)) expect(simple).toHaveLength(2);

        // An empty parameter list does NOT force the extended protocol in pg.
        const emptyParams: unknown = await client.query("SELECT 1 AS a; SELECT 2 AS b", []);
        expect(Array.isArray(emptyParams)).toBe(true);

        const extended = {
          text: "SELECT 1; SELECT 2",
          queryMode: "extended",
        } as unknown as QueryConfig;
        await expect(client.query(extended)).rejects.toMatchObject({ code: "42601" });
      });
    },
  );

  it.each(PG_MAJORS)("PG %i: pg session rejects a stacked statement", async (major) => {
    const settings = adminSettings(containerFor(major));
    const session = new PgSession(settings, ADMIN_PASSWORD);
    await session.connect();
    try {
      await expect(session.execute("SELECT 1; SELECT 2")).rejects.toMatchObject({
        code: "42601",
      });
      await session.execute("SELECT 1");
      await expect(session.fetchRows("SELECT 1; SELECT 2", 5)).rejects.toMatchObject({
        code: "42601",
      });
    } finally {
      await session.close();
    }
  });

  it.each(PG_MAJORS)("PG %i: fetched values are raw text, never JS objects", async (major) => {
    const settings = adminSettings(containerFor(major));
    const session = new PgSession(settings, ADMIN_PASSWORD);
    await session.connect();
    try {
      const batch = await session.fetchRows(
        `SELECT now() AS t, '{"a":1}'::jsonb AS j, ARRAY[1,2] AS a, 42 AS n`,
        1,
      );
      expect(batch.columns).toEqual(["t", "j", "a", "n"]);
      const row = batch.rows[0];
      expect(row).toBeDefined();
      expect(typeof row?.[0]).toBe("string");
      expect(typeof row?.[1]).toBe("string");
      expect(row?.[1]).toContain('"a"');
      expect(row?.[2]).toBe("{1,2}");
      expect(row?.[3]).toBe("42");
    } finally {
      await session.close();
    }
  });

  it.each(PG_MAJORS)("PG %i (V8): result fields report table and column ids", async (major) => {
    const container = containerFor(major);
    await adminSql(
      container,
      "CREATE OR REPLACE VIEW public.v_customers AS SELECT id, email FROM public.customers",
    );
    const oids = await adminRows(
      container,
      "SELECT 'public.customers'::regclass::oid AS t, 'public.v_customers'::regclass::oid AS v",
    );
    const tableOid = Number(oids[0]?.t);
    const viewOid = Number(oids[0]?.v);

    const settings = adminSettings(container);
    const session = new PgSession(settings, ADMIN_PASSWORD);
    await session.connect();
    try {
      const table = await session.fetchRows("SELECT id, email FROM public.customers", 1);
      expect(table.fields[0]).toMatchObject({ name: "id", tableId: tableOid });
      expect(table.fields[1]).toMatchObject({ name: "email", tableId: tableOid });
      expect(table.fields[0]?.columnId).toBeGreaterThan(0);
      expect(table.fields[1]?.columnId).toBeGreaterThan(0);

      const view = await session.fetchRows("SELECT id, email FROM public.v_customers", 1);
      expect(view.fields[0]).toMatchObject({ name: "id", tableId: viewOid });
      expect(view.fields[0]?.columnId).toBeGreaterThan(0);

      const expression = await session.fetchRows(
        "SELECT upper(email) AS up, 1 AS one FROM public.customers",
        1,
      );
      expect(expression.fields[0]).toMatchObject({ name: "up", tableId: 0, columnId: 0 });
      expect(expression.fields[1]).toMatchObject({ name: "one", tableId: 0, columnId: 0 });

      const metadata = new PgMetadataClient(settings, ADMIN_PASSWORD);
      await metadata.connect();
      try {
        const origins = await loadCatalogOrigins(metadata, ["public", "sales"]);
        const idField = table.fields[0];
        const emailField = table.fields[1];
        expect(origins.get(originKey(idField?.tableId ?? 0, idField?.columnId ?? 0))).toEqual({
          schema: "public",
          table: "customers",
          column: "id",
        });
        expect(origins.get(originKey(emailField?.tableId ?? 0, emailField?.columnId ?? 0))).toEqual(
          { schema: "public", table: "customers", column: "email" },
        );
        const viewField = view.fields[0];
        expect(origins.get(originKey(viewField?.tableId ?? 0, viewField?.columnId ?? 0))).toEqual({
          schema: "public",
          table: "v_customers",
          column: "id",
        });
      } finally {
        await metadata.close();
      }
    } finally {
      await session.close();
    }
  });

  it.each(PG_MAJORS)("PG %i (L3): masks a real result by origin", async (major) => {
    const sql = "SELECT c.id, c.email AS contact FROM public.customers c ORDER BY c.id";
    const validation = validateSql(sql, basePolicy);
    if (!validation.ok) throw new Error(`fixture SQL rejected: ${validation.code}`);
    const outcome = await executeQuery(sql, executorPolicy(major), ADMIN_PASSWORD);
    const success = expectSuccess(outcome);

    const metadata = new PgMetadataClient(adminSettings(containerFor(major)), ADMIN_PASSWORD);
    await metadata.connect();
    try {
      const origins = await loadCatalogOrigins(metadata, ["public", "sales"]);
      const prepared = prepareResult(
        success,
        validation.outputColumns,
        basePolicy,
        (tableId, columnId) => origins.get(originKey(tableId, columnId)),
      );
      expect(prepared.ok, prepared.ok ? "" : prepared.message).toBe(true);
      if (!prepared.ok) return;
      expect(prepared.result.columns).toEqual(["id", "contact"]);
      expect(prepared.result.rows[0]).toEqual(["1", "***@example.com"]);
      expect(prepared.result.rows.map((row) => row[1])).toEqual(
        Array.from({ length: 5 }, () => "***@example.com"),
      );
    } finally {
      await metadata.close();
    }
  });

  it.each(PG_MAJORS)(
    "PG %i: executor caps rows, counts bytes and stops an oversized cell (V5)",
    async (major) => {
      const small = await executeQuery(
        "SELECT id FROM customers ORDER BY id",
        executorPolicy(major, { maxRows: 2 }),
        ADMIN_PASSWORD,
      );
      const success = expectSuccess(small);
      expect(success.rows).toEqual([["1"], ["2"]]);
      expect(success.truncated).toBe(true);
      expect(success.bytesReceived).toBeGreaterThan(0);

      const big = await executeQuery(
        "SELECT repeat('x', 400000) AS big",
        executorPolicy(major, { maxBytes: 4096 }),
        ADMIN_PASSWORD,
      );
      expect(big.ok).toBe(false);
      if (!big.ok) expect(big.code).toBe("RESULT_TOO_LARGE");
    },
  );

  it.each(PG_MAJORS)("PG %i: the Node deadline fires on a slow query", async (major) => {
    const outcome = await executeQuery(
      "SELECT pg_sleep(5)",
      executorPolicy(major, { requestDeadlineMs: 500, statementTimeoutMs: 4000 }),
      ADMIN_PASSWORD,
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe("QUERY_TIMEOUT");
  });

  it.each(PG_MAJORS)("PG %i: every allowlisted function passes the pg_proc rule", async (major) => {
    const names = basePolicy.policy.allowedFunctions;
    const rows = await withClient(
      adminSettings(containerFor(major)),
      ADMIN_PASSWORD,
      async (client) => {
        const result = await client.query(SELF_CHECK_SQL.functions, [names]);
        return result.rows as Record<string, unknown>[];
      },
    );
    const found = new Set(rows.map((row) => String(row.function_name)));
    expect(names.filter((name) => !found.has(name))).toEqual([]);
    expect(
      rows.filter(
        (row) =>
          row.volatility === "v" || row.security_definer === true || row.returns_set === true,
      ),
    ).toEqual([]);
  });

  it.each(PG_MAJORS)("PG %i (V7): transaction_timeout support", async (major) => {
    const probe = (): Promise<Record<string, unknown>[]> =>
      adminRows(containerFor(major), "SHOW transaction_timeout");
    if (major === 16) {
      await expect(probe()).rejects.toMatchObject({ code: "42704" });
    } else {
      const rows = await probe();
      expect(rows[0]?.transaction_timeout).toBe("0");
    }
  });

  it("PG 18 (V6, partial): verify-full does not connect to a server without TLS", async () => {
    const settings = adminSettings(containerFor(18));
    const verifyPolicy: CompiledPolicy = {
      ...basePolicy,
      database: {
        host: settings.host,
        port: settings.port,
        database: DB_NAME,
        user: ADMIN_USER,
        ssl: "verify-full",
      },
    };
    const refused = await executeQuery("SELECT 1 AS one", verifyPolicy, ADMIN_PASSWORD);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.message).not.toContain("SSL");

    const insecure = expectSuccess(
      await executeQuery("SELECT 1 AS one", executorPolicy(18), ADMIN_PASSWORD),
    );
    expect(insecure.rows).toEqual([["1"]]);
  });
});
