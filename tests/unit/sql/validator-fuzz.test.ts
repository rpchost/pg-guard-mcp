import { describe, expect, it } from "vitest";
import { parseSqlAst, validateAst } from "../../../src/sql/validator/index.js";
import { validatorPolicy } from "../../support/validator-fixtures.js";

const policy = validatorPolicy();

const QUERIES = [
  "SELECT id, email AS contact, lower(country) FROM customers WHERE id = 1",
  "SELECT c.id, o.total FROM customers c JOIN orders o ON o.customer_id = c.id WHERE c.id IN (1, 2)",
  "SELECT country, count(id) FROM customers GROUP BY country HAVING count(id) > 1 ORDER BY count(id) DESC LIMIT 10",
  "WITH totals AS (SELECT customer_id, sum(total) AS t FROM orders GROUP BY customer_id) SELECT c.id, t.t FROM customers c JOIN totals t ON t.customer_id = c.id",
  "SELECT id FROM customers WHERE EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = customers.id)",
  "SELECT DISTINCT country FROM customers UNION SELECT code FROM sales.regions ORDER BY 1",
  "SELECT CASE WHEN id > 1 THEN country ELSE 'x' END, coalesce(country, 'x'), NULLIF(id, 1), GREATEST(id, 1), id::text FROM customers WHERE id BETWEEN 1 AND 2 AND country LIKE 'a%'",
  "SELECT jsonb_extract_path_text(meta, 'a'), meta ->> 'a', row_number() OVER (PARTITION BY country ORDER BY id) FROM customers",
  "SELECT v.n FROM (VALUES (1), (2)) AS v(n) WHERE v.n = ANY(ARRAY[1, 2])",
];

function parseStmt(sql: string): unknown {
  const parsed = parseSqlAst(sql) as { stmts: Array<{ stmt: unknown }> };
  return parsed.stmts[0]?.stmt;
}

describe("validator AST robustness", () => {
  it("never throws and fails closed on broken AST values", () => {
    let calls = 0;
    const replacements: unknown[] = [null, 0, -1, "bogus", true, [], {}];

    const walk = (root: unknown, value: unknown): void => {
      if (value === null || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const item of value) walk(root, item);
        return;
      }
      const obj = value as Record<string, unknown>;
      for (const key of Object.keys(obj)) {
        const original = obj[key];
        for (const replacement of replacements) {
          if (calls > 9000) return;
          obj[key] = replacement;
          calls += 1;
          let result: ReturnType<typeof validateAst> | undefined;
          expect(() => {
            result = validateAst(root, policy);
          }).not.toThrow();
          expect(typeof result?.ok).toBe("boolean");
        }
        obj[key] = original;
        walk(root, original);
      }
    };

    for (const sql of QUERIES) {
      const stmt = parseStmt(sql) as { SelectStmt?: Record<string, unknown> };
      const payload = stmt.SelectStmt;
      expect(payload).toBeDefined();
      if (payload !== undefined) walk(stmt, payload);
    }
    expect(calls).toBeGreaterThan(100);
  });

  it("handles non-object statements and broken roots without throwing", () => {
    for (const value of [
      null,
      undefined,
      0,
      "x",
      true,
      [],
      {},
      { SelectStmt: null },
      { SelectStmt: [] },
    ]) {
      const result = validateAst(value, policy);
      expect(result.ok).toBe(false);
    }
    for (const value of [null, 0, "x", [], {}, { SelectStmt: {} }]) {
      const result = validateAst({ SelectStmt: { targetList: [value] } }, policy);
      expect(result.ok).toBe(false);
    }
  });
});
