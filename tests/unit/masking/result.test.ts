import { describe, expect, it } from "vitest";
import {
  checkOrigins,
  INTERNAL_POLICY_MISMATCH,
  prepareResult,
  REDACTED,
  type ResultInput,
} from "../../../src/masking/index.js";
import { configSchema } from "../../../src/config/index.js";
import { compilePolicy } from "../../../src/policy/index.js";
import {
  validateSql,
  type OutputColumn,
  type ValidationSuccess,
} from "../../../src/sql/validator/index.js";
import { validatorConfigObject, validatorPolicy } from "../../support/validator-fixtures.js";

const policy = validatorPolicy();

function validate(sql: string): ValidationSuccess {
  const result = validateSql(sql, policy);
  if (!result.ok) throw new Error(`fixture SQL rejected: ${result.code}`);
  return result;
}

function field(name: string, tableId = 1, columnId = 1) {
  return { name, tableId, columnId };
}

function input(overrides: Partial<ResultInput> = {}): ResultInput {
  return {
    columns: ["id", "email"],
    fields: [field("id", 1, 1), field("email", 1, 4)],
    rows: [
      ["1", "alice@example.com"],
      ["2", null],
    ],
    rowCount: 2,
    truncated: false,
    durationMs: 5,
    bytesReceived: 100,
    ...overrides,
  };
}

function maskedOutputs(): readonly OutputColumn[] {
  return validate("SELECT id, email FROM customers").outputColumns;
}

describe("result-origin check", () => {
  it("accepts a result that matches the validator output", () => {
    const outputs = validate("SELECT c.id, c.email AS contact FROM customers c").outputColumns;
    const check = checkOrigins(outputs, [field("id", 1, 1), field("contact", 1, 4)], policy);
    expect(check).toEqual({ ok: true });
  });

  it("rejects a differing column count", () => {
    const check = checkOrigins(maskedOutputs(), [field("id")], policy);
    expect(check.ok).toBe(false);
  });

  it("rejects a differing column name at a position", () => {
    const outputs = validate("SELECT c.email AS contact FROM customers c").outputColumns;
    const check = checkOrigins(outputs, [field("email", 1, 4)], policy);
    expect(check.ok).toBe(false);
  });

  it("rejects an origin that is denied in the policy", () => {
    const outputs: OutputColumn[] = [
      {
        name: "ssn",
        masked: false,
        origin: { schema: "public", table: "customers", column: "ssn" },
      },
    ];
    const check = checkOrigins(outputs, [field("ssn", 1, 5)], policy);
    expect(check).toMatchObject({ ok: false, reason: expect.stringContaining("denied") });
  });

  it("rejects a masked column the validator did not predict as masked", () => {
    const outputs: OutputColumn[] = [
      {
        name: "email",
        masked: false,
        origin: { schema: "public", table: "customers", column: "email" },
      },
    ];
    const check = checkOrigins(outputs, [field("email", 1, 4)], policy);
    expect(check.ok).toBe(false);
  });

  it("rejects an allowed column the validator predicted as masked", () => {
    const outputs: OutputColumn[] = [
      {
        name: "id",
        masked: true,
        origin: { schema: "public", table: "customers", column: "id" },
        mask: { kind: "redact" },
      },
    ];
    const check = checkOrigins(outputs, [field("id", 1, 1)], policy);
    expect(check.ok).toBe(false);
  });

  it("rejects an origin that is not in the policy", () => {
    const outputs: OutputColumn[] = [
      {
        name: "x",
        masked: false,
        origin: { schema: "public", table: "customers", column: "nope" },
      },
    ];
    const check = checkOrigins(outputs, [field("x")], policy);
    expect(check.ok).toBe(false);
  });

  it("rejects a masked column with no mask rule or no origin", () => {
    const noRule: OutputColumn[] = [
      {
        name: "email",
        masked: true,
        origin: { schema: "public", table: "customers", column: "email" },
      },
    ];
    expect(checkOrigins(noRule, [field("email", 1, 4)], policy).ok).toBe(false);

    const noOrigin: OutputColumn[] = [{ name: "email", masked: true }];
    expect(checkOrigins(noOrigin, [field("email", 1, 4)], policy).ok).toBe(false);
  });

  it("rejects a masked value that PostgreSQL does not report as a plain column", () => {
    const outputs = validate("SELECT email AS contact FROM customers").outputColumns;
    const check = checkOrigins(outputs, [field("contact", 0, 0)], policy);
    expect(check).toMatchObject({ ok: false, reason: expect.stringContaining("plain table") });
  });

  it("uses the catalog snapshot to compare result ids with the predicted origin", () => {
    const outputs = validate("SELECT c.id, c.email AS contact FROM customers c").outputColumns;
    const fields = [field("id", 10, 1), field("contact", 10, 4)];
    const catalog = new Map([
      ["10:1", { schema: "public", table: "customers", column: "id" }],
      ["10:4", { schema: "public", table: "customers", column: "email" }],
    ]);
    const lookup = (tableId: number, columnId: number) =>
      catalog.get(`${String(tableId)}:${String(columnId)}`);
    expect(checkOrigins(outputs, fields, policy, lookup)).toEqual({ ok: true });
  });

  it("rejects a result id that maps to a different column than predicted", () => {
    const outputs = validate("SELECT email AS contact FROM customers").outputColumns;
    const lookup = () => ({ schema: "public", table: "orders", column: "total" });
    const check = checkOrigins(outputs, [field("contact", 10, 9)], policy, lookup);
    expect(check).toMatchObject({ ok: false, reason: expect.stringContaining("differs") });
  });

  it("rejects a result id that is missing from the catalog snapshot", () => {
    const outputs = validate("SELECT email AS contact FROM customers").outputColumns;
    const check = checkOrigins(outputs, [field("contact", 10, 9)], policy, () => undefined);
    expect(check).toMatchObject({
      ok: false,
      reason: expect.stringContaining("not in the policy"),
    });
  });

  it("rejects a column source the validator did not predict", () => {
    const outputs = validate("SELECT lower(country) AS c FROM customers").outputColumns;
    const lookup = () => ({ schema: "public", table: "customers", column: "country" });
    const check = checkOrigins(outputs, [field("c", 10, 2)], policy, lookup);
    expect(check).toMatchObject({ ok: false, reason: expect.stringContaining("did not predict") });
  });

  it("rejects an unpredicted column source even without a catalog snapshot", () => {
    const outputs = validate("SELECT lower(country) AS c FROM customers").outputColumns;
    const check = checkOrigins(outputs, [field("c", 10, 2)], policy);
    expect(check).toMatchObject({ ok: false, reason: expect.stringContaining("did not predict") });
  });
});

describe("prepareResult", () => {
  it("masks by origin through an alias and keeps NULL cells", () => {
    const outputs = validate("SELECT c.id, c.email AS contact FROM customers c").outputColumns;
    const prepared = prepareResult(
      input({
        columns: ["id", "contact"],
        fields: [field("id", 1, 1), field("contact", 1, 4)],
      }),
      outputs,
      policy,
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.result.columns).toEqual(["id", "contact"]);
    expect(prepared.result.rows).toEqual([
      ["1", "***@example.com"],
      ["2", null],
    ]);
    expect(prepared.result.maskedColumnCount).toBe(1);
  });

  it("passes the catalog lookup to the origin check", () => {
    const outputs = validate("SELECT email AS contact FROM customers").outputColumns;
    const wrong = () => ({ schema: "public", table: "orders", column: "total" });
    const prepared = prepareResult(
      input({
        columns: ["contact"],
        fields: [field("contact", 10, 9)],
        rows: [["alice@example.com"]],
        rowCount: 1,
      }),
      outputs,
      policy,
      wrong,
    );
    expect(prepared).toMatchObject({ ok: false, code: INTERNAL_POLICY_MISMATCH });
  });

  it("masks two outputs with the same name by position, not by name", () => {
    const outputs = validate("SELECT email AS id, id FROM customers").outputColumns;
    const prepared = prepareResult(
      input({
        columns: ["id", "id"],
        fields: [field("id", 1, 4), field("id", 1, 1)],
        rows: [["alice@example.com", "7"]],
        rowCount: 1,
      }),
      outputs,
      policy,
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.result.rows).toEqual([["***@example.com", "7"]]);
    expect(prepared.result.maskedColumnCount).toBe(1);
  });

  it("applies redact and null strategies from the compiled policy", () => {
    const config = validatorConfigObject();
    const publicSchema = config.policy as { schemas: { public: { tables: Record<string, any> } } };
    publicSchema.schemas.public.tables.customers.columns.email = {
      class: "masked",
      mask: "redact",
    };
    const parsed = configSchema.safeParse(config);
    if (!parsed.success) throw new Error("redact fixture config is invalid");
    const redactPolicy = compilePolicy(parsed.data);
    const validation = validateSql("SELECT email FROM customers", redactPolicy);
    if (!validation.ok) throw new Error("redact fixture SQL rejected");
    const outputs = validation.outputColumns;
    const prepared = prepareResult(
      input({
        columns: ["email"],
        fields: [field("email", 1, 4)],
        rows: [["alice@example.com"], ["bob@example.com"]],
        rowCount: 2,
      }),
      outputs,
      redactPolicy,
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.result.rows).toEqual([[REDACTED], [REDACTED]]);
  });

  it("sanitises cells and column names, and truncates to maxCellChars", () => {
    const outputs = validate("SELECT country AS label FROM customers").outputColumns;
    const prepared = prepareResult(
      input({
        columns: ["la\u0000bel"],
        fields: [field("label", 1, 2)],
        rows: [["a\u202Eb\u200B\u001Bc"]],
        rowCount: 1,
      }),
      outputs,
      policy,
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.result.columns).toEqual(["la bel"]);
    expect(prepared.result.rows[0]?.[0]).toBe("ab c".slice(0, policy.limits.maxCellChars));
  });

  it("truncates an oversized cell to the policy limit", () => {
    const outputs = validate("SELECT country FROM customers").outputColumns;
    const prepared = prepareResult(
      input({
        columns: ["country"],
        fields: [field("country", 1, 2)],
        rows: [["x".repeat(policy.limits.maxCellChars + 10)]],
        rowCount: 1,
      }),
      outputs,
      policy,
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.result.rows[0]?.[0]).toHaveLength(policy.limits.maxCellChars);
  });

  it("drops the result with INTERNAL_POLICY_MISMATCH on an origin mismatch", () => {
    const outputs = maskedOutputs();
    const prepared = prepareResult(
      input({ fields: [field("id", 1, 1), field("email", 0, 0)] }),
      outputs,
      policy,
    );
    expect(prepared).toMatchObject({ ok: false, code: INTERNAL_POLICY_MISMATCH });
  });

  it("drops the result when a row has the wrong width", () => {
    const outputs = maskedOutputs();
    const prepared = prepareResult(input({ rows: [["1"]] }), outputs, policy);
    expect(prepared).toMatchObject({ ok: false, code: INTERNAL_POLICY_MISMATCH });
  });

  it("drops the result when the result columns differ from the validator output", () => {
    const outputs = maskedOutputs();
    const prepared = prepareResult(input({ columns: ["id", "email", "extra"] }), outputs, policy);
    expect(prepared).toMatchObject({ ok: false, code: INTERNAL_POLICY_MISMATCH });
  });
});
