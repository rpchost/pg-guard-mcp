import { describe, expect, it } from "vitest";
import { configSchema, type Config } from "../../../src/config/index.js";
import { compilePolicy, PolicyCompileError } from "../../../src/policy/index.js";
import { fullConfigObject, minimalConfigObject } from "../../support/config-fixtures.js";

function parseConfig(value: unknown): Config {
  const result = configSchema.safeParse(value);
  if (!result.success) throw new Error("test config is invalid");
  return result.data;
}

describe("policy compiler", () => {
  it("compiles the full config into one object", () => {
    const policy = compilePolicy(parseConfig(fullConfigObject()));

    expect(policy.configVersion).toBe(1);
    expect(policy.database).toEqual({
      host: "db.example.internal",
      port: 5432,
      database: "appdb",
      user: "mcp_reader",
      ssl: "verify-full",
    });
    expect(policy.limits).toEqual({
      maxRows: 100,
      maxBytes: 65536,
      maxCellChars: 500,
      statementTimeoutMs: 5000,
      requestDeadlineMs: 10000,
      maxQueryChars: 8192,
      maxConcurrent: 4,
    });
    expect(policy.policy.defaultSchema).toBe("public");
    expect(policy.policy.searchPath).toEqual(["pg_catalog", "public", "pg_temp"]);
    expect(policy.audit).toEqual({
      path: "./audit/pg-guard-audit.jsonl",
      sqlText: "full",
      failurePolicy: "fail-closed",
      checkpointEvery: 100,
    });

    const schemas = policy.policy.schemas;
    expect(schemas.map((schema) => schema.name)).toEqual(["public"]);
    const table = schemas[0]?.tables[0];
    expect(table?.schema).toBe("public");
    expect(table?.name).toBe("customers");
    expect(table?.description).toBe("Customer accounts");
    expect(table?.columns).toEqual([
      { name: "country", class: "allowed" },
      { name: "created_at", class: "allowed" },
      {
        name: "email",
        class: "masked",
        mask: { kind: "partial", keepFirst: 0, keepLast: 0, keepDomain: true },
      },
      { name: "id", class: "allowed" },
      { name: "ssn", class: "denied" },
    ]);
    expect(table?.readableColumns).toEqual(["country", "created_at", "email", "id"]);
    expect(policy.policy.extraAllowedFunctions).toEqual([]);
  });

  it("applies config defaults and normalises mask rules", () => {
    const raw = minimalConfigObject() as Record<string, any>;
    raw.policy.schemas.public.tables.customers.columns.email = { class: "masked" };
    raw.policy.schemas.public.tables.customers.columns.phone = {
      class: "masked",
      mask: "null",
    };
    raw.policy.schemas.public.tables.customers.columns.note = {
      class: "masked",
      mask: "partial",
      keepFirst: 2,
    };
    const policy = compilePolicy(parseConfig(raw));

    expect(policy.database.port).toBe(5432);
    expect(policy.database.ssl).toBe("verify-full");
    expect(policy.limits.maxRows).toBe(100);
    expect(policy.limits.maxBytes).toBe(65536);
    expect(policy.audit.sqlText).toBe("full");
    expect(policy.audit.checkpointEvery).toBe(100);

    const columns = policy.policy.schemas[0]?.tables[0]?.columns ?? [];
    expect(columns.find((c) => c.name === "email")).toEqual({
      name: "email",
      class: "masked",
      mask: { kind: "redact" },
    });
    expect(columns.find((c) => c.name === "phone")).toEqual({
      name: "phone",
      class: "masked",
      mask: { kind: "null" },
    });
    expect(columns.find((c) => c.name === "note")).toEqual({
      name: "note",
      class: "masked",
      mask: { kind: "partial", keepFirst: 2, keepLast: 0, keepDomain: false },
    });
  });

  it("sorts schemas, tables, columns and functions and removes duplicate functions", () => {
    const raw = {
      version: 1,
      database: { host: "localhost", database: "appdb", user: "mcp_reader" },
      policy: {
        defaultSchema: "b_schema",
        schemas: {
          b_schema: {
            tables: {
              z_table: {
                columns: { z_col: { class: "allowed" }, a_col: { class: "allowed" } },
              },
              a_table: {
                columns: { id: { class: "allowed" } },
              },
            },
          },
          a_schema: {
            tables: {
              only_table: {
                columns: { id: { class: "allowed" } },
              },
            },
          },
        },
        extraAllowedFunctions: ["lower", "coalesce", "lower", "abs"],
      },
      audit: { path: "./audit.jsonl" },
    };
    const policy = compilePolicy(parseConfig(raw));

    expect(policy.policy.schemas.map((s) => s.name)).toEqual(["a_schema", "b_schema"]);
    expect(policy.policy.schemas[1]?.tables.map((t) => t.name)).toEqual(["a_table", "z_table"]);
    expect(policy.policy.schemas[1]?.tables[1]?.columns.map((c) => c.name)).toEqual([
      "a_col",
      "z_col",
    ]);
    expect(policy.policy.extraAllowedFunctions).toEqual(["abs", "coalesce", "lower"]);
    expect(policy.policy.searchPath).toEqual(["pg_catalog", "b_schema", "pg_temp"]);
  });

  it("does not depend on config key order", () => {
    const first = {
      version: 1,
      database: { host: "localhost", database: "appdb", user: "mcp_reader" },
      policy: {
        defaultSchema: "public",
        schemas: {
          public: {
            tables: {
              a: { columns: { id: { class: "allowed" }, name: { class: "allowed" } } },
              b: { columns: { id: { class: "allowed" } } },
            },
          },
        },
      },
      audit: { path: "./a.jsonl" },
    };
    const second = {
      audit: { path: "./a.jsonl" },
      policy: {
        schemas: {
          public: {
            tables: {
              b: { columns: { id: { class: "allowed" } } },
              a: { columns: { name: { class: "allowed" }, id: { class: "allowed" } } },
            },
          },
        },
        defaultSchema: "public",
      },
      database: { user: "mcp_reader", database: "appdb", host: "localhost" },
      version: 1,
    };
    expect(compilePolicy(parseConfig(first))).toEqual(compilePolicy(parseConfig(second)));
  });

  it("deeply freezes the compiled policy", () => {
    const policy = compilePolicy(parseConfig(fullConfigObject()));

    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy.database)).toBe(true);
    expect(Object.isFrozen(policy.limits)).toBe(true);
    expect(Object.isFrozen(policy.audit)).toBe(true);
    expect(Object.isFrozen(policy.policy)).toBe(true);
    expect(Object.isFrozen(policy.policy.searchPath)).toBe(true);
    expect(Object.isFrozen(policy.policy.schemas)).toBe(true);
    expect(Object.isFrozen(policy.policy.schemas[0])).toBe(true);
    expect(Object.isFrozen(policy.policy.schemas[0]?.tables)).toBe(true);
    expect(Object.isFrozen(policy.policy.schemas[0]?.tables[0])).toBe(true);
    expect(Object.isFrozen(policy.policy.schemas[0]?.tables[0]?.columns)).toBe(true);
    expect(Object.isFrozen(policy.policy.schemas[0]?.tables[0]?.columns[0])).toBe(true);
    expect(Object.isFrozen(policy.policy.extraAllowedFunctions)).toBe(true);
    expect(() => {
      (policy.limits as { maxRows: number }).maxRows = 1;
    }).toThrow(TypeError);
  });

  it("refuses an empty policy or a table without readable columns when called directly", () => {
    const base = parseConfig(minimalConfigObject());
    const empty = { ...base, policy: { ...base.policy, schemas: {} } };
    expect(() => compilePolicy(empty)).toThrow(PolicyCompileError);

    const deniedOnly = {
      ...base,
      policy: {
        defaultSchema: "public",
        extraAllowedFunctions: [],
        schemas: {
          public: {
            tables: {
              customers: { columns: { ssn: { class: "denied" } } },
            },
          },
        },
      },
    } as unknown as Config;
    expect(() => compilePolicy(deniedOnly)).toThrow("table has no readable columns");

    const noTables = {
      ...base,
      policy: {
        defaultSchema: "public",
        extraAllowedFunctions: [],
        schemas: { public: { tables: {} } },
      },
    } as unknown as Config;
    expect(() => compilePolicy(noTables)).toThrow("schema has no tables");
  });
});
