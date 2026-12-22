import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { verifyAudit } from "../../src/audit/index.js";
import { configSchema, type Config } from "../../src/config/index.js";
import { compilePolicy, generateGrantsSql } from "../../src/policy/index.js";
import { createMcpServer } from "../../src/mcp/index.js";
import { startRuntime, type Runtime } from "../../src/pipeline/index.js";
import { validatorConfigObject } from "../support/validator-fixtures.js";
import {
  adminRows,
  adminSettings,
  adminSql,
  DB_NAME,
  FIXTURE_SCHEMA,
  READER_PASSWORD,
  READER_ROLE,
  startPostgres,
} from "./support/database.js";

const AUDIT_KEY = "integration-mcp-audit-key";

let container: StartedPostgreSqlContainer;
let runtime: Runtime;
let config: Config;
let tempDir: string;
let auditPath: string;

async function connectModern(): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const handler = createMcpHandler(() => createMcpServer(runtime));
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client(
    { name: "integration-client", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
      await handler.close();
    },
  };
}

function structured(result: unknown): Record<string, any> {
  return (result as { structuredContent?: Record<string, any> }).structuredContent ?? {};
}

describe("MCP server end to end on real PostgreSQL 18", () => {
  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "pg-guard-mcp-it-"));
    auditPath = join(tempDir, "audit.jsonl");
    container = await startPostgres(18);
    await adminSql(container, FIXTURE_SCHEMA);

    const settings = adminSettings(container);
    const raw = validatorConfigObject();
    raw.database = {
      host: settings.host,
      port: settings.port,
      database: DB_NAME,
      user: READER_ROLE,
      ssl: "insecure",
    };
    raw.audit = { path: auditPath, keyEnv: "PG_GUARD_AUDIT_KEY" };
    const parsed = configSchema.safeParse(raw);
    if (!parsed.success) throw new Error("integration config is invalid");
    config = parsed.data;

    // Apply the generated grants for the compiled policy exactly as an operator would,
    // before the server starts (the startup self-checks compare the role with the policy).
    const policy = compilePolicy(config);
    await adminSql(container, generateGrantsSql(policy));
    await adminSql(container, `ALTER ROLE ${READER_ROLE} PASSWORD '${READER_PASSWORD}'`);

    const started = await startRuntime(config, {
      password: READER_PASSWORD,
      auditKey: AUDIT_KEY,
    });
    if (!started.ok) {
      throw new Error(`startup refused: ${started.error}\n${started.report}`);
    }
    runtime = started.runtime;
  });

  afterAll(async () => {
    // Use typed optionals: when beforeAll fails, the setup variables are still undefined.
    await (runtime as Runtime | undefined)?.close();
    await (container as StartedPostgreSqlContainer | undefined)?.stop();
    const dir = tempDir as string | undefined;
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  it("answers list_tables and describe_table from the policy and catalog metadata", async () => {
    const connection = await connectModern();
    try {
      expect(connection.client.getProtocolEra()).toBe("modern");
      const list = structured(
        await connection.client.callTool({ name: "list_tables", arguments: {} }),
      );
      const names = (list.tables as { schema: string; name: string }[]).map(
        (table) => `${table.schema}.${table.name}`,
      );
      expect(names).toContain("public.customers");
      expect(names).toContain("sales.regions");

      const described = structured(
        await connection.client.callTool({
          name: "describe_table",
          arguments: { schema: "public", table: "customers" },
        }),
      );
      const columns = described.columns as {
        name: string;
        type: string;
        nullable: boolean;
        classification: string;
      }[];
      expect(columns).toContainEqual({
        name: "email",
        type: "text",
        nullable: true,
        classification: "masked",
      });
      expect(columns).toContainEqual({
        name: "id",
        type: "integer",
        nullable: false,
        classification: "allowed",
      });
      expect(columns.map((column) => column.name)).not.toContain("ssn");
    } finally {
      await connection.close();
    }

    const text = await readFile(auditPath, "utf8");
    const verified = verifyAudit(text, { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.records.map((record) => record.phase)).toEqual([
      "started",
      "completed",
      "started",
      "completed",
    ]);
    expect(verified.records[0]).toMatchObject({ tool: "list_tables" });
    expect(verified.records[2]).toMatchObject({ tool: "describe_table" });
  });

  it("masks an allowed query and audits started plus completed records", async () => {
    const connection = await connectModern();
    try {
      const result = await connection.client.callTool({
        name: "query",
        arguments: { sql: "SELECT id, email AS contact FROM customers WHERE id < 3 ORDER BY id" },
      });
      const body = structured(result);
      expect(body.columns).toEqual(["id", "contact"]);
      expect(body.rows).toEqual([
        ["1", "***@example.com"],
        ["2", "***@example.com"],
      ]);
      expect(body.rowCount).toBe(2);
      expect(JSON.stringify(result)).not.toContain("a@example.com");
    } finally {
      await connection.close();
    }

    const text = await readFile(auditPath, "utf8");
    const verified = verifyAudit(text, { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    // Records 1 to 4 belong to the metadata test before this one.
    expect(verified.records.map((record) => record.phase).slice(4)).toEqual([
      "started",
      "completed",
    ]);
    expect(verified.records[5]).toMatchObject({ rowCount: 2, truncated: false });
  });

  it("refuses an attack through the MCP interface and records the reason code", async () => {
    const connection = await connectModern();
    try {
      const denied = await connection.client.callTool({
        name: "query",
        arguments: { sql: "SELECT ssn FROM customers" },
      });
      expect(structured(denied)).toMatchObject({ error: { code: "COLUMN_DENIED" } });

      const drop = await connection.client.callTool({
        name: "query",
        arguments: { sql: "DROP TABLE customers" },
      });
      expect(structured(drop)).toMatchObject({ error: { code: "NOT_SELECT" } });

      // Rejected by the SDK input schema before the handler: still audited.
      const badInput = await connection.client.callTool({
        name: "query",
        arguments: { sql: "SELECT id FROM customers", extra: true },
      });
      expect(badInput.isError).toBe(true);

      // PostgreSQL resolves GROUP BY email to the masked input column, not the output alias.
      const groupAlias = await connection.client.callTool({
        name: "query",
        arguments: { sql: "SELECT id AS email FROM customers GROUP BY email" },
      });
      expect(structured(groupAlias)).toMatchObject({ error: { code: "MASKED_COLUMN_MISUSE" } });
    } finally {
      await connection.close();
    }

    const text = await readFile(auditPath, "utf8");
    const verified = verifyAudit(text, { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    const rejected = verified.records.filter((record) => record.phase === "rejected");
    expect(rejected.map((record) => record.reasonCode)).toEqual([
      "COLUMN_DENIED",
      "NOT_SELECT",
      "INVALID_INPUT",
      "MASKED_COLUMN_MISUSE",
    ]);
    // The refused statements did not change the data.
    const rows = await adminRows(container, "SELECT count(*)::int AS n FROM public.customers");
    expect(rows[0]?.n).toBe(5);
  });

  it("refuses to start when the policy does not match the database role", async () => {
    const strict = validatorConfigObject({
      extra_table: { columns: { id: { class: "allowed" } } },
    });
    const settings = adminSettings(container);
    strict.database = {
      host: settings.host,
      port: settings.port,
      database: DB_NAME,
      user: READER_ROLE,
      ssl: "insecure",
    };
    strict.audit = { path: join(tempDir, "refused.jsonl"), keyEnv: "PG_GUARD_AUDIT_KEY" };
    const parsed = configSchema.safeParse(strict);
    if (!parsed.success) throw new Error("strict config is invalid");
    const started = await startRuntime(parsed.data, {
      password: READER_PASSWORD,
      auditKey: AUDIT_KEY,
    });
    expect(started.ok).toBe(false);
    expect(started.report).toContain("startup self-checks: refused");
  });

  it("runs allowed expression, derived-table and CTE queries without a policy mismatch", async () => {
    const connection = await connectModern();
    const queries: { sql: string; columns: string[] }[] = [
      {
        sql: "SELECT lower(country), length(country), concat(country, 'x') FROM customers ORDER BY id",
        columns: ["lower", "length", "concat"],
      },
      {
        sql: "SELECT abs(id), id + 1, id % 2 FROM customers ORDER BY id LIMIT 1",
        columns: ["abs", "?column?", "?column?"],
      },
      {
        sql: "SELECT CASE WHEN id > 1 THEN country ELSE 'x' END, coalesce(country, 'x'), NULLIF(id, 1), GREATEST(id, 1), LEAST(id, 2) FROM customers ORDER BY id LIMIT 1",
        columns: ["case", "coalesce", "nullif", "greatest", "least"],
      },
      {
        sql: "SELECT id::text, CAST(id AS bigint), CURRENT_DATE FROM customers ORDER BY customers.id LIMIT 1",
        columns: ["id", "id", "current_date"],
      },
      {
        sql: "SELECT s.id FROM (SELECT id FROM customers) AS s WHERE s.id = 1",
        columns: ["id"],
      },
      {
        sql: "WITH c AS (SELECT id FROM customers) SELECT id FROM c ORDER BY id LIMIT 2",
        columns: ["id"],
      },
      {
        sql: "SELECT count(id) FILTER (WHERE country = 'x'), string_agg(country, ',' ORDER BY country) FROM customers",
        columns: ["count", "string_agg"],
      },
      {
        sql: "SELECT c.id, x.total FROM customers c, LATERAL (SELECT o.total FROM orders o WHERE o.customer_id = c.id LIMIT 1) AS x ORDER BY c.id",
        columns: ["id", "total"],
      },
    ];
    try {
      for (const item of queries) {
        const result = await connection.client.callTool({
          name: "query",
          arguments: { sql: item.sql },
        });
        const body = structured(result);
        expect(body.error, `${item.sql}: ${JSON.stringify(body)}`).toBeUndefined();
        expect(body.columns, item.sql).toEqual(item.columns);
        expect(body.rowCount, item.sql).toBeGreaterThan(0);
      }
    } finally {
      await connection.close();
    }
  });
});
