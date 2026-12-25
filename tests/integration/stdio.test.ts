import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { verifyAudit } from "../../src/audit/index.js";
import { configSchema, type Config } from "../../src/config/index.js";
import { compilePolicy, generateGrantsSql } from "../../src/policy/index.js";
import { validatorConfigObject } from "../support/validator-fixtures.js";
import {
  adminSettings,
  adminSql,
  DB_NAME,
  FIXTURE_SCHEMA,
  READER_PASSWORD,
  READER_ROLE,
  startPostgres,
} from "./support/database.js";

/**
 * Real stdio client test: spawns the built CLI (`node dist/index.js start <config>`)
 * as a child process and talks MCP to it over stdin and stdout.
 * Needs a built dist folder: run `pnpm build` before `pnpm test:integration`.
 */

const DIST_ENTRY = resolve(import.meta.dirname, "../../dist/index.js");
const AUDIT_KEY = "stdio-audit-key";
const AUDIT_KEY_ENV = "PG_GUARD_AUDIT_KEY_TEST";
const PASSWORD_ENV = "PG_GUARD_PASSWORD_TEST";

let container: StartedPostgreSqlContainer;
let tempDir: string;
let configPath: string;
let auditPath: string;
let config: Config;

function structured(result: unknown): Record<string, any> {
  return (result as { structuredContent?: Record<string, any> }).structuredContent ?? {};
}

describe("stdio server end to end (spawned CLI, real PostgreSQL 18)", () => {
  beforeAll(async () => {
    if (!existsSync(DIST_ENTRY)) {
      throw new Error("dist/index.js is missing: run `pnpm build` before the integration tests");
    }
    tempDir = await mkdtemp(join(tmpdir(), "pg-guard-mcp-stdio-"));
    configPath = join(tempDir, "pg-guard.config.json");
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
      passwordEnv: PASSWORD_ENV,
      ssl: "insecure",
    };
    raw.audit = { path: auditPath, keyEnv: AUDIT_KEY_ENV };
    const parsed = configSchema.safeParse(raw);
    if (!parsed.success) throw new Error("integration config is invalid");
    config = parsed.data;

    const policy = compilePolicy(config);
    await adminSql(container, generateGrantsSql(policy));
    await adminSql(container, `ALTER ROLE ${READER_ROLE} PASSWORD '${READER_PASSWORD}'`);
    await writeFile(configPath, JSON.stringify(raw, null, 2), "utf8");
  });

  afterAll(async () => {
    await (container as StartedPostgreSqlContainer | undefined)?.stop();
    const dir = tempDir as string | undefined;
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  it("serves the three tools over stdio, masks rows and audits through the CLI start path", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_ENTRY, "start", configPath],
      cwd: tempDir,
      stderr: "pipe",
      env: { ...process.env, [PASSWORD_ENV]: READER_PASSWORD, [AUDIT_KEY_ENV]: AUDIT_KEY },
    });
    let stderrText = "";
    transport.stderr?.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
    });
    const client = new Client(
      { name: "stdio-test-client", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(transport);
    try {
      expect(client.getProtocolEra()).toBe("modern");
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual([
        "list_tables",
        "describe_table",
        "query",
      ]);

      const allowed = await client.callTool({
        name: "query",
        arguments: { sql: "SELECT id, email AS contact FROM customers WHERE id < 3 ORDER BY id" },
      });
      expect(structured(allowed).rows).toEqual([
        ["1", "***@example.com"],
        ["2", "***@example.com"],
      ]);

      const denied = await client.callTool({
        name: "query",
        arguments: { sql: "SELECT ssn FROM customers" },
      });
      expect(structured(denied)).toMatchObject({ error: { code: "COLUMN_DENIED" } });
    } finally {
      await client.close();
    }

    // Logs went to stderr, never stdout, as pino JSON lines, and hold no secret or SQL text.
    expect(stderrText).toContain("startup self-checks: passed");
    expect(stderrText).toContain("MCP server is listening on stdio");
    expect(stderrText).not.toContain(READER_PASSWORD);
    expect(stderrText).not.toContain(AUDIT_KEY);
    const logLines = stderrText.split("\n").filter((line) => line.length > 0);
    expect(logLines.length).toBeGreaterThanOrEqual(3);
    const logRecords = logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const record of logRecords) {
      expect(record.service).toBe("pg-guard-mcp");
      expect(typeof record.time).toBe("string");
      expect(typeof record.msg).toBe("string");
    }
    expect(logRecords.some((record) => record.msg === "MCP server is listening on stdio")).toBe(
      true,
    );
    expect(
      logRecords.some(
        (record) =>
          record.tool === "query" && record.reasonCode === "COLUMN_DENIED" && record.level === 40,
      ),
    ).toBe(true);
    expect(stderrText).not.toContain("SELECT ssn");

    const text = await readFile(auditPath, "utf8");
    const verified = verifyAudit(text, { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.records.map((record) => record.phase)).toEqual([
      "started",
      "completed",
      "rejected",
    ]);
    expect(verified.records[2]).toMatchObject({ reasonCode: "COLUMN_DENIED" });
  });
});
