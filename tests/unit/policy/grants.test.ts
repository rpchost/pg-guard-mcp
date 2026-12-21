import { describe, expect, it } from "vitest";
import { configSchema, type Config } from "../../../src/config/index.js";
import { compilePolicy, generateGrantsSql, quoteIdentifier } from "../../../src/policy/index.js";
import { fullConfigObject } from "../../support/config-fixtures.js";

function parseConfig(value: unknown): Config {
  const result = configSchema.safeParse(value);
  if (!result.success) throw new Error("test config is invalid");
  return result.data;
}

function sqlOf(config: Record<string, unknown>): string {
  return generateGrantsSql(compilePolicy(parseConfig(config)));
}

describe("generate-grants", () => {
  it("creates and locks down the restricted role", () => {
    const sql = sqlOf(fullConfigObject());

    expect(sql).toContain("BEGIN;");
    expect(sql).toContain("COMMIT;");
    expect(sql).toContain(
      "IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_reader') THEN",
    );
    expect(sql).toContain('CREATE ROLE "mcp_reader";');
    expect(sql).toContain(
      'ALTER ROLE "mcp_reader" WITH LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 4;',
    );
    expect(sql).toContain('ALTER ROLE "mcp_reader" SET default_transaction_read_only = on;');
    expect(sql).toContain("ALTER ROLE \"mcp_reader\" SET statement_timeout = '5000ms';");
    expect(sql).toContain("ALTER ROLE \"mcp_reader\" SET lock_timeout = '5000ms';");
    expect(sql).toContain(
      "ALTER ROLE \"mcp_reader\" SET idle_in_transaction_session_timeout = '10000ms';",
    );
    expect(sql).toContain("ALTER ROLE \"mcp_reader\" SET work_mem = '16MB';");
    expect(sql).toContain("ALTER ROLE \"mcp_reader\" SET temp_file_limit = '64MB';");
    expect(sql).toContain(
      'ALTER ROLE "mcp_reader" SET search_path = pg_catalog, "public", pg_temp;',
    );
  });

  it("grants only usage on allowed schemas and column-level SELECT on readable columns", () => {
    const sql = sqlOf(fullConfigObject());

    expect(sql).toContain('REVOKE ALL ON DATABASE "appdb" FROM "mcp_reader";');
    expect(sql).toContain('GRANT CONNECT ON DATABASE "appdb" TO "mcp_reader";');
    expect(sql).toContain('REVOKE ALL ON SCHEMA "public" FROM "mcp_reader";');
    expect(sql).toContain('GRANT USAGE ON SCHEMA "public" TO "mcp_reader";');
    expect(sql).toContain('REVOKE ALL ON ALL TABLES IN SCHEMA "public" FROM "mcp_reader";');
    expect(sql).toContain('REVOKE ALL ON TABLE "public"."customers" FROM "mcp_reader";');
    expect(sql).toContain(
      'GRANT SELECT ("country", "created_at", "email", "id") ON TABLE "public"."customers" TO "mcp_reader";',
    );

    // Masked columns must be granted to be displayed; denied columns are never granted.
    const grantLine = sql.split("\n").find((line) => line.startsWith("GRANT SELECT ("));
    expect(grantLine).toContain('"email"');
    expect(sql).not.toMatch(/GRANT SELECT[^;]*"ssn"/);
    expect(sql).not.toContain("GRANT ALL");
    expect(sql).not.toContain("INSERT");
    expect(sql).not.toContain("DELETE");
    expect(sql).not.toContain("UPDATE");
  });

  it("uses the configured role, database and limits", () => {
    const raw = fullConfigObject() as Record<string, any>;
    raw.database.user = "reader_role";
    raw.database.database = "otherdb";
    raw.limits.maxConcurrent = 7;
    raw.limits.statementTimeoutMs = 2500;
    raw.limits.requestDeadlineMs = 9000;
    raw.policy.defaultSchema = "app";
    raw.policy.schemas = {
      app: raw.policy.schemas.public,
    };
    const sql = sqlOf(raw);

    expect(sql).toContain('CREATE ROLE "reader_role";');
    expect(sql).toContain("CONNECTION LIMIT 7;");
    expect(sql).toContain("statement_timeout = '2500ms'");
    expect(sql).toContain("lock_timeout = '2500ms'");
    expect(sql).toContain("idle_in_transaction_session_timeout = '9000ms'");
    expect(sql).toContain('ALTER ROLE "reader_role" SET search_path = pg_catalog, "app", pg_temp;');
    expect(sql).toContain('GRANT CONNECT ON DATABASE "otherdb" TO "reader_role";');
    expect(sql).toContain(
      'GRANT SELECT ("country", "created_at", "email", "id") ON TABLE "app"."customers" TO "reader_role";',
    );
  });

  it("is deterministic and independent of config key order", () => {
    const first = sqlOf(fullConfigObject());
    const reversed = fullConfigObject() as Record<string, any>;
    reversed.policy.schemas.public.tables.customers.columns = {
      ssn: { class: "denied" },
      email: { class: "masked", mask: "partial", keepLast: 0, keepDomain: true },
      created_at: { class: "allowed" },
      country: { class: "allowed" },
      id: { class: "allowed" },
    };
    const second = sqlOf(reversed);

    expect(first).toBe(second);
    expect(first.endsWith("COMMIT;\n")).toBe(true);
  });

  it("warns about view risks and documents optional hardening", () => {
    const sql = sqlOf(fullConfigObject());

    expect(sql).toContain("security_invoker = true");
    expect(sql).toContain("security_barrier");
    expect(sql).toContain("FORCE ROW LEVEL SECURITY");
    expect(sql).toContain('--     REVOKE TEMPORARY, CONNECT ON DATABASE "appdb" FROM PUBLIC;');
    expect(sql).toContain('--     GRANT CONNECT ON DATABASE "appdb" TO "mcp_reader";');
    expect(sql).toContain("does NOT set a password");
  });

  it("keeps table descriptions inside a single comment line", () => {
    const raw = fullConfigObject() as Record<string, any>;
    raw.policy.schemas.public.tables.customers.description =
      "Line one\nDROP TABLE users;\u0007 end";
    const sql = sqlOf(raw);

    expect(sql).toContain("-- public.customers - Line one DROP TABLE users; end");
    expect(sql.split("\n").some((line) => line === "DROP TABLE users;")).toBe(false);
  });

  it("quotes identifiers and escaped names safely", () => {
    expect(quoteIdentifier("plain")).toBe('"plain"');
    expect(quoteIdentifier('a"b')).toBe('"a""b"');

    const base = parseConfig(fullConfigObject());
    const hostile = {
      ...base,
      database: { ...base.database, user: "a'b\"c" },
    };
    const sql = generateGrantsSql(compilePolicy(hostile));
    expect(sql).toContain("rolname = 'a''b\"c'");
    expect(sql).toContain('CREATE ROLE "a\'b""c";');
  });

  it("emits one block per sorted schema and table", () => {
    const raw = fullConfigObject() as Record<string, any>;
    raw.policy.defaultSchema = "alpha";
    raw.policy.schemas = {
      zeta: {
        tables: {
          second: { columns: { id: { class: "allowed" } } },
          first: { columns: { id: { class: "allowed" } } },
        },
      },
      alpha: {
        tables: {
          only: { columns: { id: { class: "allowed" } } },
        },
      },
    };
    const sql = sqlOf(raw);
    const alphaIndex = sql.indexOf("-- schema alpha");
    const zetaIndex = sql.indexOf("-- schema zeta");
    const firstIndex = sql.indexOf('"zeta"."first"');
    const secondIndex = sql.indexOf('"zeta"."second"');

    expect(alphaIndex).toBeGreaterThan(-1);
    expect(alphaIndex).toBeLessThan(zetaIndex);
    expect(firstIndex).toBeLessThan(secondIndex);
  });
});
