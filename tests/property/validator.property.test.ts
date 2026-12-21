import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseSqlAst, validateAst, validateSql } from "../../src/sql/validator/index.js";
import { validatorPolicy } from "../support/validator-fixtures.js";

const policy = validatorPolicy();

const NON_SELECT_STATEMENTS = [
  "DELETE FROM customers",
  "UPDATE customers SET country = 'x'",
  "INSERT INTO customers (id) VALUES (1)",
  "DROP TABLE customers",
  "TRUNCATE customers",
  "GRANT ALL ON customers TO public",
  "COMMIT",
  "ROLLBACK",
  "VACUUM customers",
  "CREATE TABLE x AS SELECT id FROM customers",
];

describe("validator property tests", () => {
  it("", async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (text) => {
        const result = validateSql(text, policy);
        expect(typeof result.ok).toBe("boolean");
      }),
      { numRuns: 200 },
    );

    await fc.assert(
      fc.property(
        fc.constantFrom(...NON_SELECT_STATEMENTS),
        fc.string({ maxLength: 40 }),
        (statement) => {
          const result = validateSql(statement, policy);
          expect(result.ok).toBe(false);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("", async () => {
    const ast = parseSqlAst("SELECT id FROM customers WHERE id = 1") as {
      stmts: Array<{ stmt: { SelectStmt: Record<string, unknown> } }>;
    };
    const selectStmt = ast.stmts[0]?.stmt.SelectStmt;
    expect(selectStmt).toBeDefined();
    if (selectStmt === undefined) return;

    await fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,15}$/), (field) => {
        if (field in selectStmt || field === "location") return;
        const mutated = { SelectStmt: { ...selectStmt, [field]: 1 } };
        const result = validateAst(mutated, policy);
        expect(result).toMatchObject({ ok: false, code: "UNKNOWN_NODE" });
      }),
      { numRuns: 100 },
    );
  });

  it("", async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[A-Z][A-Za-z0-9_]{0,20}$/), (type) => {
        const result = validateAst({ [type]: {} }, policy);
        expect(result).toEqual({
          ok: false,
          code: type === "SelectStmt" ? "UNKNOWN_NODE" : "NOT_SELECT",
          message: expect.any(String),
        });
      }),
      { numRuns: 100 },
    );
  });

  it("", async () => {
    const templates = [
      (col: string) => `SELECT count(${col}) FROM customers`,
      (col: string) => `SELECT lower(${col}) FROM customers`,
      (col: string) => `SELECT id FROM customers WHERE ${col} = 'x'`,
      (col: string) => `SELECT ${col} FROM customers ORDER BY ${col}`,
      (col: string) => `SELECT ${col} FROM customers GROUP BY ${col}`,
      (col: string) => `SELECT id FROM customers WHERE ${col} IS NOT NULL`,
      (col: string) => `SELECT ${col} || 'x' FROM customers`,
      (col: string) => `SELECT CASE WHEN ${col} = 'x' THEN 1 ELSE 0 END FROM customers`,
      (col: string) => `SELECT ${col} FROM customers ORDER BY 1`,
    ];
    await fc.assert(
      fc.property(fc.constantFrom("email", "customers.email", "c.email"), (column) => {
        const sqlTemplates = templates.map((make) => {
          const sql = make(column);
          return column === "c.email" ? sql.replace("FROM customers", "FROM customers c") : sql;
        });
        for (const sql of sqlTemplates) {
          const result = validateSql(sql, policy);
          expect(result.ok, sql).toBe(false);
          if (!result.ok) expect(result.code, sql).toBe("MASKED_COLUMN_MISUSE");
        }
      }),
      { numRuns: 3 },
    );
  });

  it("", async () => {
    const fingerprints = new Set<string>();
    await fc.assert(
      fc.property(fc.oneof(fc.integer(), fc.stringMatching(/^[A-Za-z0-9]{0,12}$/)), (literal) => {
        const sql =
          typeof literal === "number"
            ? `SELECT id FROM customers WHERE id = ${String(literal)}`
            : `SELECT id FROM customers WHERE id = '${literal}'`;
        const result = validateSql(sql, policy);
        expect(result.ok, sql).toBe(true);
        if (result.ok) fingerprints.add(result.fingerprint);
      }),
      { numRuns: 40 },
    );
    expect(fingerprints.size).toBe(1);
  });

  it("", async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 30 }), fc.string({ maxLength: 30 }), (a, b) => {
        expect(validateSql(`${a}\u0000${b}`, policy)).toMatchObject({
          ok: false,
          code: "NUL_BYTE",
        });
        expect(validateSql(`${a}\ud800${b}`, policy)).toMatchObject({
          ok: false,
          code: "INVALID_UNICODE",
        });
      }),
      { numRuns: 40 },
    );
  });
});
