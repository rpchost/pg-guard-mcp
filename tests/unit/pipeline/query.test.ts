import { describe, expect, it } from "vitest";
import { verifyAudit } from "../../../src/audit/index.js";
import { safeFailure } from "../../../src/db/index.js";
import {
  frameQueryResult,
  runQuery,
  UNTRUSTED_NOTICE,
  type QueryDeps,
  type QueryResult,
} from "../../../src/pipeline/index.js";
import { Semaphore } from "../../../src/pipeline/index.js";
import { AUDIT_KEY, MemorySink, openTestWriter } from "../../support/audit-catalogue.js";
import { createMcpFixture, successOutcome } from "../../support/mcp-fixtures.js";

const VALID_SQL = "SELECT id, email AS contact FROM customers WHERE id > 0";

function isError(result: QueryResult): result is Extract<QueryResult, { error: unknown }> {
  return "error" in result;
}

function outcomes(): Map<string, ReturnType<typeof successOutcome>> {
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
          ["2", null],
        ],
      ),
    ],
  ]);
}

describe("runQuery pipeline", () => {
  it("validates, audits write-ahead, executes, masks and frames a result", async () => {
    const fixture = await createMcpFixture({ outcomes: outcomes() });
    const result = await runQuery({ sql: VALID_SQL }, fixture.deps);

    expect(isError(result)).toBe(false);
    if (isError(result)) return;
    expect(result.columns).toEqual(["id", "contact"]);
    expect(result.rows).toEqual([
      ["1", "***@example.com"],
      ["2", null],
    ]);
    expect(result.rowCount).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.notice).toBe(UNTRUSTED_NOTICE);
    expect(fixture.executed).toEqual([{ sql: VALID_SQL, maxRows: 100 }]);

    const verified = verifyAudit(fixture.sink.lines.join(""), { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.records.map((record) => record.phase)).toEqual(["started", "completed"]);
    expect(verified.records[0]).toMatchObject({
      tool: "query",
      decision: "allow",
      sqlText: VALID_SQL,
    });
    expect(verified.records[1]).toMatchObject({ rowCount: 2, truncated: false });
  });

  it("refuses SQL that the validator rejects and writes one rejected record", async () => {
    const fixture = await createMcpFixture({ outcomes: outcomes() });
    const result = await runQuery({ sql: "SELECT * FROM customers" }, fixture.deps);

    expect(result).toMatchObject({ error: { code: "STAR_NOT_ALLOWED" } });
    expect(fixture.executed).toEqual([]);
    const verified = verifyAudit(fixture.sink.lines.join(""), { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.records).toHaveLength(1);
    expect(verified.records[0]).toMatchObject({
      phase: "rejected",
      decision: "reject",
      reasonCode: "STAR_NOT_ALLOWED",
    });
  });

  it("logs a refusal with reason code and time, without SQL text or data", async () => {
    const fixture = await createMcpFixture({ outcomes: outcomes() });
    const result = await runQuery(
      { sql: "SELECT ssn FROM customers WHERE ssn = 'secret-value'" },
      fixture.deps,
    );
    expect(result).toMatchObject({ error: { code: "COLUMN_DENIED" } });

    const records = fixture.logs.records();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      service: "pg-guard-mcp",
      level: 40,
      time: "2023-11-14T22:13:20.000Z",
      msg: "request rejected",
      tool: "query",
      reasonCode: "COLUMN_DENIED",
    });
    const raw = fixture.logs.lines.join("");
    expect(raw).not.toContain("SELECT");
    expect(raw).not.toContain("secret-value");
    expect(raw).not.toContain("alice");
  });

  it("refuses the query when the started record cannot be written", async () => {
    const fixture = await createMcpFixture({ outcomes: outcomes() });
    fixture.sink.failNext = true;
    const result = await runQuery({ sql: VALID_SQL }, fixture.deps);

    expect(result).toMatchObject({ error: { code: "AUDIT_UNAVAILABLE" } });
    expect(fixture.executed).toEqual([]);
    expect(fixture.sink.lines).toEqual([]);
    expect(fixture.logs.records()[0]).toMatchObject({
      level: 50,
      tool: "query",
      reasonCode: "AUDIT_UNAVAILABLE",
    });
  });

  it("drops the result when the terminal record cannot be written", async () => {
    const sink = new MemorySink();
    const original = sink.append.bind(sink);
    let appends = 0;
    sink.append = (line: string) => {
      appends += 1;
      if (appends === 2) return Promise.reject(new Error("disk full"));
      return original(line);
    };
    const fixture = await createMcpFixture({ sink, outcomes: outcomes() });
    const result = await runQuery({ sql: VALID_SQL }, fixture.deps);
    expect(result).toMatchObject({ error: { code: "AUDIT_UNAVAILABLE" } });
    expect(JSON.stringify(result)).not.toContain("alice");
    expect(fixture.executed).toHaveLength(1);
  });

  it("drops the result with INTERNAL_POLICY_MISMATCH when an origin differs", async () => {
    const bad = new Map([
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
    ]);
    const fixture = await createMcpFixture({ outcomes: bad });
    const result = await runQuery({ sql: VALID_SQL }, fixture.deps);
    expect(result).toMatchObject({ error: { code: "INTERNAL_POLICY_MISMATCH" } });
    expect(JSON.stringify(result)).not.toContain("alice");
    expect(fixture.logs.records()[0]).toMatchObject({
      level: 50,
      msg: "result dropped: policy mismatch",
      tool: "query",
      reasonCode: "INTERNAL_POLICY_MISMATCH",
    });
    expect(fixture.logs.lines.join("")).not.toContain("alice");

    const verified = verifyAudit(fixture.sink.lines.join(""), { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.records[1]).toMatchObject({
      phase: "error",
      reasonCode: "INTERNAL_POLICY_MISMATCH",
    });
  });

  it("maps a database failure to a safe error and writes an error record", async () => {
    const fixture = await createMcpFixture({
      outcomes: new Map([[VALID_SQL, safeFailure("QUERY_TIMEOUT")]]),
    });
    const result = await runQuery({ sql: VALID_SQL }, fixture.deps);
    expect(result).toMatchObject({ error: { code: "QUERY_TIMEOUT" } });
    const verified = verifyAudit(fixture.sink.lines.join(""), { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.records.map((record) => record.phase)).toEqual(["started", "error"]);
  });

  it("turns a thrown executor error into INTERNAL and audits it", async () => {
    const fixture = await createMcpFixture();
    const throwing: QueryDeps = {
      ...fixture.deps,
      execute: () => Promise.reject(new Error("socket exploded with secret")),
    };
    const result = await runQuery({ sql: VALID_SQL }, throwing);
    expect(result).toMatchObject({ error: { code: "INTERNAL" } });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(fixture.logs.records()[0]).toMatchObject({ reasonCode: "INTERNAL", tool: "query" });
    expect(fixture.logs.lines.join("")).not.toContain("socket exploded");
    const verified = verifyAudit(fixture.sink.lines.join(""), { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.records[1]).toMatchObject({ phase: "error", reasonCode: "INTERNAL" });
    }
  });

  it("lowers the row cap for one call and never raises it", async () => {
    const fixture = await createMcpFixture({ outcomes: outcomes() });
    await runQuery({ sql: VALID_SQL, maxRows: 5 }, fixture.deps);
    await runQuery({ sql: VALID_SQL, maxRows: 10_000 }, fixture.deps);
    expect(fixture.executed.map((call) => call.maxRows)).toEqual([5, 100]);
  });

  it("refuses with SERVER_BUSY when no slot frees up before the wait limit", async () => {
    const slots = new Semaphore(1);
    const fixture = await createMcpFixture({ outcomes: outcomes(), slots });
    const held = await slots.acquire(1_000);
    expect(held).not.toBeNull();
    const busyPolicy = {
      ...fixture.policy,
      limits: { ...fixture.policy.limits, requestDeadlineMs: 10, statementTimeoutMs: 5 },
    };
    const fast: QueryDeps = { ...fixture.deps, policy: busyPolicy };
    const result = await runQuery({ sql: VALID_SQL }, fast);
    expect(result).toMatchObject({ error: { code: "SERVER_BUSY" } });
    expect(fixture.executed).toEqual([]);
    held?.();
    const verified = verifyAudit(fixture.sink.lines.join(""), { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.records[0]).toMatchObject({
        phase: "rejected",
        reasonCode: "SERVER_BUSY",
      });
    }
  });

  it("reports AUDIT_UNAVAILABLE when the audit is down for a rejection", async () => {
    const fixture = await createMcpFixture();
    fixture.sink.failNext = true;
    const result = await runQuery({ sql: "SELECT * FROM customers" }, fixture.deps);
    expect(result).toMatchObject({ error: { code: "AUDIT_UNAVAILABLE" } });
    expect(fixture.logs.records()[0]).toMatchObject({
      level: 50,
      tool: "query",
      reasonCode: "AUDIT_UNAVAILABLE",
    });
    expect(fixture.logs.lines.join("")).not.toContain("SELECT");
  });
});

describe("frameQueryResult", () => {
  it("keeps the notice and trims rows that would exceed maxBytes", () => {
    const masked = {
      columns: ["v"],
      rows: [["a".repeat(60)], ["b".repeat(60)], ["c".repeat(60)]],
      rowCount: 3,
      truncated: false,
      durationMs: 1,
      bytesReceived: 10,
      maskedColumnCount: 0,
    };
    const framed = frameQueryResult(masked, 250);
    expect(framed.notice).toBe(UNTRUSTED_NOTICE);
    expect(framed.truncated).toBe(true);
    expect(framed.rowCount).toBeLessThan(3);
    expect(Buffer.byteLength(JSON.stringify(framed), "utf8")).toBeLessThanOrEqual(250);
  });

  it("keeps a result that already fits unchanged", () => {
    const masked = {
      columns: ["v"],
      rows: [["x"]],
      rowCount: 1,
      truncated: true,
      durationMs: 1,
      bytesReceived: 10,
      maskedColumnCount: 0,
    };
    const framed = frameQueryResult(masked, 10_000);
    expect(framed.rows).toEqual([["x"]]);
    expect(framed.truncated).toBe(true);
  });

  it("does not loop when even the header exceeds maxBytes", () => {
    const masked = {
      columns: ["v"],
      rows: [["x"], ["y"]],
      rowCount: 2,
      truncated: false,
      durationMs: 1,
      bytesReceived: 10,
      maskedColumnCount: 0,
    };
    const framed = frameQueryResult(masked, 1);
    expect(framed.rows).toEqual([]);
    expect(framed.rowCount).toBe(0);
    expect(framed.truncated).toBe(true);
  });
});

describe("MemorySink helper", () => {
  it("is a real sink the writer can use", async () => {
    const sink = new MemorySink();
    const audit = await openTestWriter({ sink, key: AUDIT_KEY });
    await audit.reject({ traceId: "t", tool: "query", sql: "SELECT 1", reasonCode: "PARSE_ERROR" });
    expect(sink.lines).toHaveLength(1);
  });
});
