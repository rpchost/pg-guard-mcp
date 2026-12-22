import { describe, expect, it } from "vitest";
import { configSchema, formatIssues, isForbiddenFunctionName } from "../../../src/config/index.js";
import { fullConfigObject, minimalConfigObject } from "../../support/config-fixtures.js";

function parse(value: unknown) {
  return configSchema.safeParse(value);
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Apply a change to a cloned full config. */
function configWith(mutate: (config: Record<string, any>) => void): unknown {
  const config = deepClone(fullConfigObject()) as Record<string, any>;
  mutate(config);
  return config;
}

describe("config schema", () => {
  it("accepts the full example config", () => {
    const result = parse(fullConfigObject());
    expect(result.success).toBe(true);
  });

  it("applies defaults to a minimal config", () => {
    const result = parse(minimalConfigObject());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.database.port).toBe(5432);
    expect(result.data.database.ssl).toBe("verify-full");
    expect(result.data.limits).toEqual({
      maxRows: 100,
      maxBytes: 65536,
      maxCellChars: 500,
      statementTimeoutMs: 5000,
      requestDeadlineMs: 10000,
      maxQueryChars: 8192,
      maxConcurrent: 4,
    });
    expect(result.data.policy.extraAllowedFunctions).toEqual([]);
    expect(result.data.audit.sqlText).toBe("full");
    expect(result.data.audit.auditFailurePolicy).toBe("fail-closed");
    expect(result.data.audit.checkpointEvery).toBe(100);
    expect(result.data.database.passwordEnv).toBeUndefined();
  });

  it("defaults the mask of a masked column to redact", () => {
    const result = parse(
      configWith((c) => {
        c.policy.schemas.public.tables.customers.columns.email = { class: "masked" };
      }),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    const email = result.data.policy.schemas.public?.tables.customers?.columns.email;
    expect(email).toEqual({ class: "masked", mask: "redact" });
  });

  it("accepts partial mask with keepFirst, keepLast and keepDomain", () => {
    for (const options of [{ keepFirst: 2 }, { keepLast: 2 }, { keepDomain: true }]) {
      const result = parse(
        configWith((c) => {
          c.policy.schemas.public.tables.customers.columns.email = {
            class: "masked",
            mask: "partial",
            ...options,
          };
        }),
      );
      expect(result.success).toBe(true);
    }
  });

  it("rejects unknown keys at every level", () => {
    const mutations: Array<(c: Record<string, any>) => void> = [
      (c) => {
        c.extra = 1;
      },
      (c) => {
        c.database.extra = 1;
      },
      (c) => {
        c.limits.extra = 1;
      },
      (c) => {
        c.policy.extra = 1;
      },
      (c) => {
        c.policy.schemas.public.extra = 1;
      },
      (c) => {
        c.policy.schemas.public.tables.customers.extra = 1;
      },
      (c) => {
        c.policy.schemas.public.tables.customers.columns.id.extra = 1;
      },
      (c) => {
        c.audit.extra = 1;
      },
    ];
    for (const mutate of mutations) {
      expect(parse(configWith(mutate)).success).toBe(false);
    }
  });

  it("rejects a wrong version or missing required sections", () => {
    expect(parse(configWith((c) => (c.version = 2))).success).toBe(false);
    expect(parse(configWith((c) => delete c.version)).success).toBe(false);
    expect(parse(configWith((c) => delete c.database)).success).toBe(false);
    expect(parse(configWith((c) => delete c.policy)).success).toBe(false);
    expect(parse(configWith((c) => delete c.audit)).success).toBe(false);
    expect(parse("not an object").success).toBe(false);
  });

  it("rejects invalid database settings", () => {
    const bad: Array<(c: Record<string, any>) => void> = [
      (c) => {
        c.database.host = "";
      },
      (c) => {
        c.database.port = 0;
      },
      (c) => {
        c.database.port = 70000;
      },
      (c) => {
        c.database.port = 5432.5;
      },
      (c) => {
        c.database.ssl = "require";
      },
      (c) => {
        c.database.passwordFile = "/run/secrets/pg_pw";
      },
      (c) => {
        c.database.user = "pg_read_all_data";
      },
      (c) => {
        c.database.database = "bad name";
      },
      (c) => {
        c.database.passwordEnv = "not-valid-name";
      },
      (c) => {
        c.database.passwordEnv = 42;
      },
    ];
    for (const mutate of bad) {
      expect(parse(configWith(mutate)).success).toBe(false);
    }
  });

  it("rejects invalid limits and a deadline below the statement timeout", () => {
    const bad: Array<(c: Record<string, any>) => void> = [
      (c) => {
        c.limits.maxRows = 0;
      },
      (c) => {
        c.limits.maxRows = 10001;
      },
      (c) => {
        c.limits.maxBytes = 100;
      },
      (c) => {
        c.limits.maxCellChars = 0;
      },
      (c) => {
        c.limits.statementTimeoutMs = 0;
      },
      (c) => {
        c.limits.requestDeadlineMs = 1000;
      },
      (c) => {
        c.limits.maxQueryChars = 10;
      },
      (c) => {
        c.limits.maxConcurrent = 0;
      },
      (c) => {
        c.limits.maxConcurrent = 1000;
      },
    ];
    for (const mutate of bad) {
      expect(parse(configWith(mutate)).success).toBe(false);
    }
  });

  it("rejects an empty policy", () => {
    expect(parse(configWith((c) => (c.policy.schemas = {}))).success).toBe(false);
    expect(parse(configWith((c) => (c.policy.schemas.public.tables = {}))).success).toBe(false);
    expect(
      parse(configWith((c) => (c.policy.schemas.public.tables.customers.columns = {}))).success,
    ).toBe(false);
    expect(
      parse(
        configWith((c) => {
          c.policy.schemas.public.tables.customers.columns = { ssn: { class: "denied" } };
        }),
      ).success,
    ).toBe(false);
  });

  it("rejects a defaultSchema that is not listed", () => {
    const result = parse(configWith((c) => (c.policy.defaultSchema = "other")));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(formatIssues(result.error).join("\n")).toContain("defaultSchema");
    }
  });

  it("rejects dangerous or reserved relation, schema, column and function names", () => {
    const bad: Array<(c: Record<string, any>) => void> = [
      (c) => {
        c.policy.schemas.public.tables.pg_shadow = c.policy.schemas.public.tables.customers;
      },
      (c) => {
        c.policy.schemas = {
          pg_catalog: c.policy.schemas.public,
        };
        c.policy.defaultSchema = "pg_catalog";
      },
      (c) => {
        c.policy.schemas = { information_schema: c.policy.schemas.public };
        c.policy.defaultSchema = "information_schema";
      },
      (c) => {
        c.policy.defaultSchema = "pg_temp";
      },
      (c) => {
        c.policy.schemas.public.tables.customers.columns.ctid = { class: "allowed" };
      },
      (c) => {
        c.policy.schemas.public.tables.customers.columns.XMIN = { class: "allowed" };
      },
      (c) => {
        c.policy.schemas.public.tables.customers.columns = JSON.parse(
          '{"__proto__":{"class":"allowed"}}',
        ) as Record<string, unknown>;
      },
      (c) => {
        c.policy.schemas.public.tables["bad name"] = c.policy.schemas.public.tables.customers;
      },
      (c) => {
        c.policy.schemas.public.tables["a".repeat(64)] = c.policy.schemas.public.tables.customers;
      },
      (c) => {
        c.policy.schemas.public.tables.customers.columns["1bad"] = { class: "allowed" };
      },
      (c) => {
        c.policy.extraAllowedFunctions = ["pg_read_file"];
      },
      (c) => {
        c.policy.extraAllowedFunctions = ["lo_import"];
      },
      (c) => {
        c.policy.extraAllowedFunctions = ["dblink_connect"];
      },
      (c) => {
        c.policy.extraAllowedFunctions = ["query_to_xml"];
      },
      (c) => {
        c.policy.extraAllowedFunctions = ["table_to_xml_and_xmlschema"];
      },
      (c) => {
        c.policy.extraAllowedFunctions = ["ts_stat"];
      },
      (c) => {
        c.policy.extraAllowedFunctions = ["xpath_exists"];
      },
      (c) => {
        c.policy.extraAllowedFunctions = ["generate_series"];
      },
      (c) => {
        c.policy.extraAllowedFunctions = ["repeat"];
      },
      (c) => {
        c.policy.extraAllowedFunctions = ["set_config"];
      },
      (c) => {
        c.policy.extraAllowedFunctions = ["txid_current"];
      },
      (c) => {
        c.policy.extraAllowedFunctions = ["bad name"];
      },
    ];
    for (const mutate of bad) {
      expect(parse(configWith(mutate)).success).toBe(false);
    }
  });

  it("accepts safe extraAllowedFunctions", () => {
    const result = parse(
      configWith((c) => {
        c.policy.extraAllowedFunctions = ["lower", "coalesce", "date_trunc"];
      }),
    );
    expect(result.success).toBe(true);
  });

  it("rejects invalid masked column options", () => {
    const bad: Array<Record<string, unknown>> = [
      { class: "masked", mask: "redact", keepFirst: 1 },
      { class: "masked", mask: "null", keepDomain: true },
      { class: "masked", mask: "partial" },
      { class: "masked", mask: "partial", keepFirst: 0, keepLast: 0, keepDomain: false },
      { class: "masked", mask: "partial", keepFirst: 2, keepLast: 2 },
      { class: "masked", mask: "partial", keepFirst: 1, keepDomain: true },
      { class: "masked", mask: "partial", keepLast: 1, keepDomain: true },
      { class: "masked", mask: "partial", keepFirst: -1 },
      { class: "masked", mask: "partial", keepFirst: 1001 },
      { class: "masked", mask: "hash" },
      { class: "secret" },
    ];
    for (const column of bad) {
      const result = parse(
        configWith((c) => {
          c.policy.schemas.public.tables.customers.columns.email = column;
        }),
      );
      expect(result.success, JSON.stringify(column)).toBe(false);
    }
  });

  it("rejects invalid audit settings", () => {
    const bad: Array<(c: Record<string, any>) => void> = [
      (c) => {
        c.audit.path = "";
      },
      (c) => {
        c.audit.sqlText = "none";
      },
      (c) => {
        c.audit.auditFailurePolicy = "fail-open";
      },
      (c) => {
        c.audit.checkpointEvery = 0;
      },
      (c) => {
        c.audit.keyFile = "/run/secrets/audit_key";
      },
      (c) => {
        c.audit.keyEnv = "bad-name";
      },
    ];
    for (const mutate of bad) {
      expect(parse(configWith(mutate)).success).toBe(false);
    }
  });

  it("formats issues with paths and a root label", () => {
    const result = parse({
      version: 1,
      database: { host: "", database: "appdb", user: "mcp_reader" },
      policy: { defaultSchema: "public", schemas: {} },
      audit: { path: "x" },
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    const lines = formatIssues(result.error);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some((line) => line.startsWith("database.port:"))).toBe(false);
    const rootResult = parse(null);
    expect(rootResult.success).toBe(false);
    if (!rootResult.success) {
      expect(formatIssues(rootResult.error).some((line) => line.includes("(root)"))).toBe(true);
    }
  });

  it("lists forbidden function names", () => {
    expect(isForbiddenFunctionName("pg_read_file")).toBe(true);
    expect(isForbiddenFunctionName("dblink")).toBe(true);
    expect(isForbiddenFunctionName("xpath")).toBe(true);
    expect(isForbiddenFunctionName("lower")).toBe(false);
    expect(isForbiddenFunctionName("date_trunc")).toBe(false);
  });
});
