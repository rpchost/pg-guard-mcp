import { readFile } from "node:fs/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { verifyAudit } from "../../src/audit/index.js";
import {
  createMcpServer,
  READ_ONLY_ANNOTATIONS,
  SERVER_INFO,
  TOOL_DESCRIPTIONS,
  TOOL_NAMES,
} from "../../src/mcp/index.js";
import { UNTRUSTED_NOTICE } from "../../src/pipeline/index.js";
import { AUDIT_KEY, MemorySink } from "../support/audit-catalogue.js";
import { createMcpFixture, successOutcome, type McpFixture } from "../support/mcp-fixtures.js";

const VALID_SQL = "SELECT id, email AS contact FROM customers WHERE id > 0";

function validOutcomes(): Map<string, ReturnType<typeof successOutcome>> {
  return new Map([
    [
      VALID_SQL,
      successOutcome(
        ["id", "contact"],
        [
          [10, 1],
          [10, 4],
        ],
        [
          ["1", "alice@example.com"],
          ["2", "bob@example.com"],
        ],
      ),
    ],
  ]);
}

interface Connected {
  readonly client: Client;
  readonly close: () => Promise<void>;
}

async function connect(fixture: McpFixture, era: "modern" | "legacy"): Promise<Connected> {
  const handler = createMcpHandler(() => createMcpServer(fixture.deps));
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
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

describe("MCP server (in-process client)", () => {
  it("has a static server identity that matches package.json", async () => {
    const text = await readFile(new URL("../../package.json", import.meta.url), "utf8");
    const pkg = JSON.parse(text) as { name: string; version: string };
    expect(SERVER_INFO.name).toBe(pkg.name);
    expect(SERVER_INFO.version).toBe(pkg.version);
  });

  it("connects with a 2026-07-28 client through server/discover and lists the three tools in a fixed order", async () => {
    const fixture = await createMcpFixture();
    const connection = await connect(fixture, "modern");
    try {
      expect(connection.client.getProtocolEra()).toBe("modern");
      const listed = await connection.client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
      for (const tool of listed.tools) {
        expect(tool.annotations).toEqual(READ_ONLY_ANNOTATIONS);
        expect(tool.outputSchema).toBeDefined();
        expect((tool.inputSchema as { additionalProperties?: unknown }).additionalProperties).toBe(
          false,
        );
      }
      const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
      expect(byName.get("list_tables")?.description).toBe(TOOL_DESCRIPTIONS.list_tables);
      expect(byName.get("describe_table")?.description).toBe(TOOL_DESCRIPTIONS.describe_table);
      expect(byName.get("query")?.description).toBe(TOOL_DESCRIPTIONS.query);

      const again = await connection.client.listTools();
      expect(again.tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
      // Cache hint from ServerOptions.cacheHints (SEP-2549), private because the tool list follows the policy.
      const hint = listed as unknown as { ttlMs?: number; cacheScope?: string };
      expect(hint.ttlMs).toBe(60_000);
      expect(hint.cacheScope).toBe("private");
    } finally {
      await connection.close();
    }
  });

  it("serves a 2025-era client from the same factory", async () => {
    const fixture = await createMcpFixture({ outcomes: validOutcomes() });
    const connection = await connect(fixture, "legacy");
    try {
      expect(connection.client.getProtocolEra()).toBe("legacy");
      const result = await connection.client.callTool({
        name: "query",
        arguments: { sql: VALID_SQL },
      });
      expect(structured(result).rows).toEqual([
        ["1", "***@example.com"],
        ["2", "***@example.com"],
      ]);
    } finally {
      await connection.close();
    }
  });

  it("runs an allowed query, masks the value and audits started plus completed", async () => {
    const fixture = await createMcpFixture({ outcomes: validOutcomes() });
    const connection = await connect(fixture, "modern");
    try {
      const result = await connection.client.callTool({
        name: "query",
        arguments: { sql: VALID_SQL },
      });
      const body = structured(result);
      expect(body.columns).toEqual(["id", "contact"]);
      expect(body.rows).toEqual([
        ["1", "***@example.com"],
        ["2", "***@example.com"],
      ]);
      expect(body.rowCount).toBe(2);
      expect(body.truncated).toBe(false);
      expect(body.notice).toBe(UNTRUSTED_NOTICE);
      expect(JSON.stringify(result)).not.toContain("alice@example.com");

      const verified = verifyAudit(fixture.sink.lines.join(""), { key: AUDIT_KEY });
      expect(verified.ok).toBe(true);
      if (!verified.ok) return;
      expect(verified.records.map((record) => record.phase)).toEqual(["started", "completed"]);
    } finally {
      await connection.close();
    }
  });

  it("refuses attacks through the MCP interface and records the reason codes", async () => {
    const fixture = await createMcpFixture({ outcomes: validOutcomes() });
    const connection = await connect(fixture, "modern");
    try {
      const star = await connection.client.callTool({
        name: "query",
        arguments: { sql: "SELECT * FROM customers" },
      });
      expect(structured(star)).toMatchObject({ error: { code: "STAR_NOT_ALLOWED" } });

      const drop = await connection.client.callTool({
        name: "query",
        arguments: { sql: "DROP TABLE customers" },
      });
      expect(structured(drop)).toMatchObject({ error: { code: "NOT_SELECT" } });

      const secret = await connection.client.callTool({
        name: "query",
        arguments: { sql: "SELECT ssn FROM customers" },
      });
      expect(structured(secret)).toMatchObject({ error: { code: "COLUMN_DENIED" } });
      expect(JSON.stringify([star, drop, secret])).not.toContain("customers ssn");

      const verified = verifyAudit(fixture.sink.lines.join(""), { key: AUDIT_KEY });
      expect(verified.ok).toBe(true);
      if (!verified.ok) return;
      expect(verified.records).toHaveLength(3);
      expect(verified.records.map((record) => record.reasonCode)).toEqual([
        "STAR_NOT_ALLOWED",
        "NOT_SELECT",
        "COLUMN_DENIED",
      ]);
      expect(verified.records.every((record) => record.phase === "rejected")).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("refuses the query when the audit log cannot be written", async () => {
    const fixture = await createMcpFixture({ outcomes: validOutcomes() });
    fixture.sink.failNext = true;
    const connection = await connect(fixture, "modern");
    try {
      const result = await connection.client.callTool({
        name: "query",
        arguments: { sql: VALID_SQL },
      });
      expect(structured(result)).toMatchObject({ error: { code: "AUDIT_UNAVAILABLE" } });
      expect(fixture.executed).toEqual([]);
    } finally {
      await connection.close();
    }
  });

  it("drops a result that does not match the policy and audits INTERNAL_POLICY_MISMATCH", async () => {
    const fixture = await createMcpFixture({
      outcomes: new Map([
        [
          VALID_SQL,
          successOutcome(
            ["id", "contact"],
            [
              [10, 1],
              [0, 0],
            ],
            [["1", "alice@example.com"]],
          ),
        ],
      ]),
    });
    const connection = await connect(fixture, "modern");
    try {
      const result = await connection.client.callTool({
        name: "query",
        arguments: { sql: VALID_SQL },
      });
      expect(structured(result)).toMatchObject({ error: { code: "INTERNAL_POLICY_MISMATCH" } });
      expect(JSON.stringify(result)).not.toContain("alice");
      const verified = verifyAudit(fixture.sink.lines.join(""), { key: AUDIT_KEY });
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.records[1]).toMatchObject({
          phase: "error",
          reasonCode: "INTERNAL_POLICY_MISMATCH",
        });
      }
    } finally {
      await connection.close();
    }
  });

  it("rejects bad tool input before the handler and does not audit it", async () => {
    const fixture = await createMcpFixture({ outcomes: validOutcomes() });
    const connection = await connect(fixture, "modern");
    try {
      const extra = await connection.client.callTool({
        name: "query",
        arguments: { sql: VALID_SQL, extra: true },
      });
      expect(extra.isError).toBe(true);

      const tooMany = await connection.client.callTool({
        name: "query",
        arguments: { sql: VALID_SQL, maxRows: fixture.policy.limits.maxRows + 1 },
      });
      expect(tooMany.isError).toBe(true);

      const tooLong = await connection.client.callTool({
        name: "query",
        arguments: { sql: "x".repeat(fixture.policy.limits.maxQueryChars + 1) },
      });
      expect(tooLong.isError).toBe(true);

      expect(fixture.executed).toEqual([]);
      expect(fixture.sink.lines).toEqual([]);
    } finally {
      await connection.close();
    }
  });

  it("lists policy tables and describes only allowed columns", async () => {
    const fixture = await createMcpFixture();
    const connection = await connect(fixture, "modern");
    try {
      const list = await connection.client.callTool({ name: "list_tables", arguments: {} });
      const tables = structured(list).tables as {
        schema: string;
        name: string;
        description?: string;
      }[];
      expect(tables[0]).toEqual({
        schema: "public",
        name: "customers",
        description: "Customer accounts",
      });
      expect(tables.map((table) => `${table.schema}.${table.name}`)).toEqual([
        "public.customers",
        "public.line_items",
        "public.orders",
        "public.products",
        "sales.regions",
      ]);

      const sales = await connection.client.callTool({
        name: "list_tables",
        arguments: { schema: "sales" },
      });
      expect(structured(sales).tables).toEqual([{ schema: "sales", name: "regions" }]);

      const described = await connection.client.callTool({
        name: "describe_table",
        arguments: { schema: "public", table: "customers" },
      });
      const body = structured(described);
      expect(body.columns).toContainEqual({
        name: "email",
        type: "text",
        nullable: true,
        classification: "masked",
      });
      expect(body.columns.map((column: { name: string }) => column.name)).not.toContain("ssn");

      const denied = await connection.client.callTool({
        name: "describe_table",
        arguments: { schema: "public", table: "secrets" },
      });
      expect(structured(denied)).toMatchObject({ error: { code: "TABLE_NOT_ALLOWED" } });
      expect(fixture.sink.lines).toEqual([]);
    } finally {
      await connection.close();
    }
  });

  it("passes a lower maxRows to the executor", async () => {
    const fixture = await createMcpFixture({ outcomes: validOutcomes() });
    const connection = await connect(fixture, "modern");
    try {
      await connection.client.callTool({
        name: "query",
        arguments: { sql: VALID_SQL, maxRows: 2 },
      });
      expect(fixture.executed).toEqual([{ sql: VALID_SQL, maxRows: 2 }]);
    } finally {
      await connection.close();
    }
  });

  it("never leaks an internal error through the tool result when the terminal record fails", async () => {
    const fixture = await createMcpFixture({ outcomes: validOutcomes() });
    const original = fixture.sink.append.bind(fixture.sink);
    let appends = 0;
    fixture.sink.append = (line: string) => {
      appends += 1;
      if (appends === 2) return Promise.reject(new Error("secret stack detail"));
      return original(line);
    };
    const connection = await connect(fixture, "modern");
    try {
      const result = await connection.client.callTool({
        name: "query",
        arguments: { sql: VALID_SQL },
      });
      expect(structured(result)).toMatchObject({ error: { code: "AUDIT_UNAVAILABLE" } });
      expect(JSON.stringify(result)).not.toContain("secret stack detail");
      expect(JSON.stringify(result)).not.toContain("alice");
    } finally {
      await connection.close();
    }
  });

  it("keeps a MemorySink fixture private per test", () => {
    const first = new MemorySink();
    const second = new MemorySink();
    first.lines.push("a");
    expect(second.lines).toEqual([]);
  });
});
