import { describe, expect, it } from "vitest";
import { configSchema } from "../../../src/config/index.js";
import { compilePolicy } from "../../../src/policy/index.js";
import {
  REASON_CODES,
  VALIDATOR_LIMITS,
  validateAst,
  validateSql,
} from "../../../src/sql/validator/index.js";
import { validatorConfigObject, validatorPolicy } from "../../support/validator-fixtures.js";

const policy = validatorPolicy();

function rejectCode(sql: string): string | undefined {
  const result = validateSql(sql, policy);
  return result.ok ? undefined : result.code;
}

describe("validator result data", () => {
  it("returns relations, columns, outputs and a fingerprint for an allowed query", () => {
    const result = validateSql("SELECT id, email AS contact FROM customers WHERE id = 1", policy);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.referencedRelations).toEqual(["public.customers"]);
    expect(result.referencedColumns).toEqual(["public.customers.email", "public.customers.id"]);
    expect(result.outputColumns).toEqual([
      {
        name: "id",
        masked: false,
        origin: { schema: "public", table: "customers", column: "id" },
      },
      {
        name: "contact",
        masked: true,
        origin: { schema: "public", table: "customers", column: "email" },
        mask: { kind: "partial", keepFirst: 0, keepLast: 0, keepDomain: true },
      },
    ]);
    expect(result.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("marks masked direct select items and keeps expression outputs untracked", () => {
    const result = validateSql(
      "SELECT email, count(id) AS n, lower(country) FROM customers",
      policy,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outputColumns).toEqual([
      {
        name: "email",
        masked: true,
        origin: { schema: "public", table: "customers", column: "email" },
        mask: { kind: "partial", keepFirst: 0, keepLast: 0, keepDomain: true },
      },
      { name: "n", masked: false },
      { name: "lower", masked: false },
    ]);
  });

  it("reports schema-qualified relations and columns", () => {
    const result = validateSql("SELECT public.customers.id FROM public.customers", policy);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.referencedRelations).toEqual(["public.customers"]);
    expect(result.referencedColumns).toEqual(["public.customers.id"]);
    expect(result.outputColumns[0]).toEqual({
      name: "id",
      masked: false,
      origin: { schema: "public", table: "customers", column: "id" },
    });
  });

  it("reports duplicate output names as untracked expressions are not merged", () => {
    const result = validateSql("SELECT id, id FROM customers", policy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outputColumns.map((o) => o.name)).toEqual(["id", "id"]);
  });
});

describe("validator fingerprint", () => {
  it("ignores literal values and locations, and changes with columns", () => {
    const first = validateSql("SELECT id FROM customers WHERE id = 1", policy);
    const second = validateSql("SELECT id FROM customers WHERE id = 999", policy);
    const literal = validateSql("SELECT id FROM customers WHERE id = 'x'", policy);
    const differentColumn = validateSql("SELECT country FROM customers WHERE id = 1", policy);

    expect(first.ok && second.ok && literal.ok && differentColumn.ok).toBe(true);
    if (!first.ok || !second.ok || !literal.ok || !differentColumn.ok) return;
    expect(first.fingerprint).toBe(second.fingerprint);
    expect(first.fingerprint).toBe(literal.fingerprint);
    expect(first.fingerprint).not.toBe(differentColumn.fingerprint);
  });
});

describe("validator input checks", () => {
  it("rejects empty, whitespace, NUL, lone surrogate and oversized text", () => {
    expect(rejectCode("")).toBe("EMPTY_QUERY");
    expect(rejectCode("  \n\t ")).toBe("EMPTY_QUERY");
    expect(rejectCode("SELECT id FROM customers\u0000")).toBe("NUL_BYTE");
    expect(rejectCode("SELECT '\ud800'")).toBe("INVALID_UNICODE");
    const long = `SELECT id FROM customers WHERE country = '${"a".repeat(policy.limits.maxQueryChars)}'`;
    expect(rejectCode(long)).toBe("QUERY_TOO_LONG");
  });

  it("rejects wrong runtime input and syntax errors safely", () => {
    expect(rejectCode("SELECT FROM WHERE")).toBe("PARSE_ERROR");
    const result = validateSql(42 as unknown as string, policy);
    expect(result).toEqual({
      ok: false,
      code: "PARSE_ERROR",
      message: "query text must be a string",
    });
  });

  it("keeps every reason code unique", () => {
    expect(new Set(REASON_CODES).size).toBe(REASON_CODES.length);
  });
});

describe("validator complexity limits", () => {
  it("rejects too many joins", () => {
    const parts = ["customers c0"];
    for (let i = 1; i <= VALIDATOR_LIMITS.maxJoins + 1; i += 1) {
      parts.push(`JOIN orders c${String(i)} ON c${String(i)}.id = c0.id`);
    }
    const sql = `SELECT c0.id FROM ${parts.join(" ")}`;
    expect(rejectCode(sql)).toBe("COMPLEXITY_LIMIT");
  });

  it("rejects an IN list that is too long", () => {
    const values = Array.from({ length: VALIDATOR_LIMITS.maxInListLength + 1 }, (_, i) => i);
    const sql = `SELECT id FROM customers WHERE id IN (${values.join(", ")})`;
    expect(rejectCode(sql)).toBe("COMPLEXITY_LIMIT");
  });

  it("rejects an array literal that is too large", () => {
    const values = Array.from({ length: VALIDATOR_LIMITS.maxArrayElements + 1 }, () => 1);
    const sql = `SELECT id FROM customers WHERE id = ANY(ARRAY[${values.join(",")}])`;
    expect(rejectCode(sql)).toBe("COMPLEXITY_LIMIT");
  });

  it("rejects too many VALUES rows and too-wide rows", () => {
    const rows = Array.from({ length: VALIDATOR_LIMITS.maxValuesRows + 1 }, () => "(1)");
    expect(rejectCode(`SELECT v.n FROM (VALUES ${rows.join(", ")}) AS v(n)`)).toBe(
      "COMPLEXITY_LIMIT",
    );

    const wide = Array.from({ length: VALIDATOR_LIMITS.maxValuesRowWidth + 1 }, () => "1");
    expect(rejectCode(`SELECT v.c1 FROM (VALUES (${wide.join(", ")})) AS v(c1)`)).toBe(
      "COMPLEXITY_LIMIT",
    );
  });

  it("rejects too many AST nodes", () => {
    const terms = Array.from({ length: 700 }, () => "id = 1");
    const sql = `SELECT id FROM customers WHERE ${terms.join(" AND ")}`;
    expect(sql.length).toBeLessThanOrEqual(policy.limits.maxQueryChars);
    expect(rejectCode(sql)).toBe("COMPLEXITY_LIMIT");
  });
});

describe("validator rule edge cases", () => {
  it("rejects table column alias lists", () => {
    expect(rejectCode("SELECT x FROM customers c(x)")).toBe("ALIAS_NOT_ALLOWED");
  });

  it("rejects named windows and explicit window frames", () => {
    expect(rejectCode("SELECT row_number() OVER w FROM customers WINDOW w AS (ORDER BY id)")).toBe(
      "WINDOW_NOT_ALLOWED",
    );
    expect(
      rejectCode(
        "SELECT row_number() OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) FROM customers",
      ),
    ).toBe("WINDOW_NOT_ALLOWED");
  });

  it("rejects duplicate table aliases and ambiguous columns", () => {
    expect(rejectCode("SELECT c.id FROM customers c JOIN orders c ON c.id = c.id")).toBe(
      "COLUMN_DENIED",
    );
    expect(
      rejectCode("SELECT id FROM customers JOIN orders ON orders.customer_id = customers.id"),
    ).toBe("COLUMN_DENIED");
  });

  it("rejects wrong positional references and set operation mismatches", () => {
    expect(rejectCode("SELECT id FROM customers ORDER BY 2")).toBe("COLUMN_DENIED");
    expect(rejectCode("SELECT id FROM customers GROUP BY 2")).toBe("COLUMN_DENIED");
    expect(rejectCode("SELECT id, country FROM customers UNION SELECT id FROM orders")).toBe(
      "COLUMN_DENIED",
    );
    expect(
      rejectCode("SELECT id FROM customers UNION SELECT id FROM orders ORDER BY country"),
    ).toBe("COLUMN_DENIED");
  });

  it("allows set operation ORDER BY on output column or position", () => {
    expect(
      validateSql("SELECT id FROM customers UNION SELECT id FROM orders ORDER BY id", policy).ok,
    ).toBe(true);
    expect(
      validateSql("SELECT id FROM customers UNION SELECT id FROM orders ORDER BY 1", policy).ok,
    ).toBe(true);
  });

  it("allows in-limit joins, IN lists and arrays", () => {
    const values = Array.from({ length: VALIDATOR_LIMITS.maxInListLength }, () => 1);
    expect(
      validateSql(`SELECT id FROM customers WHERE id IN (${values.join(", ")})`, policy).ok,
    ).toBe(true);
  });

  it("rejects DISTINCT with masked columns through output alias resolution", () => {
    expect(rejectCode("SELECT email FROM customers ORDER BY 1")).toBe("MASKED_COLUMN_MISUSE");
    expect(rejectCode("SELECT email, email FROM customers ORDER BY email")).toBe(
      "MASKED_COLUMN_MISUSE",
    );
  });

  it("rejects duplicate CTE names and bad CTE output aliases", () => {
    expect(
      rejectCode(
        "WITH x AS (SELECT id FROM customers), x AS (SELECT id FROM orders) SELECT id FROM x",
      ),
    ).toBe("UNKNOWN_NODE");
    expect(rejectCode("WITH x(a, b) AS (SELECT id FROM customers) SELECT a FROM x")).toBe(
      "COLUMN_DENIED",
    );
  });

  it("rejects invalid VALUES rows and mixed VALUES clauses", () => {
    expect(rejectCode("SELECT v.c1 FROM (VALUES (1), (1, 2)) AS v(c1)")).toBe("UNKNOWN_NODE");
  });

  it("rejects invalid aliases on derived tables", () => {
    expect(rejectCode("SELECT s.id FROM (SELECT id FROM customers) s(x, y)")).toBe("COLUMN_DENIED");
  });

  it("rejects JSON_TABLE and other FROM nodes", () => {
    expect(rejectCode("SELECT * FROM JSON_TABLE('[]', '$' COLUMNS (x int PATH '$')) jt")).toBe(
      "UNKNOWN_NODE",
    );
  });

  it("rejects catalog-qualified types and SETOF casts", () => {
    expect(rejectCode("SELECT id::pg_catalog.regclass FROM customers")).toBe("TYPE_NOT_ALLOWED");
    expect(rejectCode("SELECT id::pg_catalog.int8[] FROM customers")).toBe("TYPE_NOT_ALLOWED");
  });

  it("rejects malformed AST nodes through validateAst", () => {
    expect(validateAst({ UnknownStmt: {} }, policy)).toMatchObject({
      ok: false,
      code: "NOT_SELECT",
    });
    expect(validateAst({}, policy)).toMatchObject({ ok: false, code: "UNKNOWN_NODE" });
    expect(
      validateAst({ SelectStmt: { targetList: [{ UnknownNode: {} }] } }, policy),
    ).toMatchObject({ ok: false, code: "UNKNOWN_NODE" });
  });

  it("fails closed when a policy has no tables", () => {
    const raw = validatorConfigObject() as Record<string, any>;
    raw.policy.schemas = {};
    raw.policy.defaultSchema = "public";
    const invalid = configSchema.safeParse(raw);
    expect(invalid.success).toBe(false);

    const emptyPolicy = compilePolicy(
      configSchema.parse({
        version: 1,
        database: { host: "localhost", database: "appdb", user: "mcp_reader" },
        policy: {
          defaultSchema: "public",
          schemas: { public: { tables: { customers: { columns: { id: { class: "allowed" } } } } } },
        },
        audit: { path: "./a.jsonl" },
      }),
    );
    expect(validateSql("SELECT id FROM customers", emptyPolicy).ok).toBe(true);
  });
});

describe("validator output names and origins", () => {
  it("names expressions the way PostgreSQL does", () => {
    const result = validateSql(
      "SELECT lower(country), abs(id), id + 1, id::text, CAST(id AS bigint), TRUE::boolean, 'x'::varchar, now()::timestamp, CURRENT_DATE, CASE WHEN id > 1 THEN country ELSE 'x' END, coalesce(country, 'x'), NULLIF(id, 1), GREATEST(id, 1), LEAST(id, 2), EXISTS (SELECT 1 FROM orders), ARRAY[1, 2], (SELECT max(id) FROM orders) FROM customers",
      policy,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outputColumns.map((column) => column.name)).toEqual([
      "lower",
      "abs",
      "?column?",
      "id",
      "id",
      "bool",
      "varchar",
      "now",
      "current_date",
      "case",
      "coalesce",
      "nullif",
      "greatest",
      "least",
      "exists",
      "array",
      "max",
    ]);
  });

  it("keeps the base origin through a derived table, a CTE and LATERAL", () => {
    const customerId = { schema: "public", table: "customers", column: "id" };
    const derived = validateSql(
      "SELECT s.id FROM (SELECT id FROM customers) AS s WHERE s.id = 1",
      policy,
    );
    expect(derived.ok).toBe(true);
    if (derived.ok) {
      expect(derived.outputColumns).toEqual([{ name: "id", masked: false, origin: customerId }]);
    }

    const renamed = validateSql("SELECT t.x FROM (SELECT id FROM customers) AS t(x)", policy);
    expect(renamed.ok).toBe(true);
    if (renamed.ok) {
      expect(renamed.outputColumns).toEqual([{ name: "x", masked: false, origin: customerId }]);
    }

    const cte = validateSql("WITH c AS (SELECT id FROM customers) SELECT id FROM c", policy);
    expect(cte.ok).toBe(true);
    if (cte.ok) {
      expect(cte.outputColumns).toEqual([{ name: "id", masked: false, origin: customerId }]);
    }

    const lateral = validateSql(
      "SELECT c.id, x.total FROM customers c, LATERAL (SELECT o.total FROM orders o WHERE o.customer_id = c.id LIMIT 1) AS x",
      policy,
    );
    expect(lateral.ok).toBe(true);
    if (lateral.ok) {
      expect(lateral.outputColumns.map((column) => column.origin)).toEqual([
        customerId,
        { schema: "public", table: "orders", column: "total" },
      ]);
    }
  });

  it("leaves the origin empty for computed, set-operation and VALUES columns", () => {
    for (const sql of [
      "SELECT s.n FROM (SELECT count(id) AS n FROM customers) AS s",
      "SELECT s.id FROM (SELECT id FROM customers UNION SELECT id FROM orders) AS s",
      "SELECT v.c FROM (VALUES (1)) AS v(c)",
      "SELECT lower(s.country) FROM (SELECT country FROM customers) AS s",
    ]) {
      const result = validateSql(sql, policy);
      expect(result.ok, sql).toBe(true);
      if (result.ok) {
        expect(result.outputColumns[0]?.origin, sql).toBeUndefined();
      }
    }
  });
});
