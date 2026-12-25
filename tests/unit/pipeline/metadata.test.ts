import { describe, expect, it } from "vitest";
import { verifyAudit } from "../../../src/audit/index.js";
import {
  byteLength,
  columnKey,
  runDescribeTable,
  runListTables,
  type MetadataDeps,
} from "../../../src/pipeline/index.js";
import { AUDIT_KEY } from "../../support/audit-catalogue.js";
import { createMcpFixture, fixtureColumns, type McpFixture } from "../../support/mcp-fixtures.js";

function metadataDeps(
  fixture: McpFixture,
  columns: MetadataDeps["columns"] = fixture.deps.columns,
  now?: () => number,
): MetadataDeps {
  return {
    policy: fixture.deps.policy,
    columns,
    audit: fixture.deps.audit,
    logger: fixture.deps.logger,
    newTraceId: fixture.deps.newTraceId,
    ...(now !== undefined ? { now } : {}),
  };
}

describe("audited metadata tools", () => {
  it("runListTables writes started then completed without SQL fields", async () => {
    const fixture = await createMcpFixture();
    const times = [100, 104];
    const result = await runListTables(
      "sales",
      metadataDeps(fixture, fixture.deps.columns, () => times.shift() ?? 0),
    );
    expect(result).toEqual({ tables: [{ schema: "sales", name: "regions" }] });

    const verified = verifyAudit(fixture.sink.lines.join(""), { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.records.map((record) => record.phase)).toEqual(["started", "completed"]);
    expect(verified.records[0]).toMatchObject({
      decision: "allow",
      traceId: "trace-1",
      tool: "list_tables",
    });
    expect(verified.records[0]?.sqlSha256).toBeUndefined();
    expect(verified.records[0]?.sqlLength).toBeUndefined();
    expect(verified.records[0]?.sqlText).toBeUndefined();
    expect(verified.records[1]).toMatchObject({ traceId: "trace-1", durationMs: 4 });
    expect(verified.records[1]?.bytes).toBe(byteLength(JSON.stringify(result)));
    expect(verified.records[1]?.rowCount).toBeUndefined();
    expect(verified.records[1]?.truncated).toBeUndefined();
  });

  it("runDescribeTable writes started then completed for an allowed table", async () => {
    const fixture = await createMcpFixture();
    const result = await runDescribeTable("public", "customers", metadataDeps(fixture));
    expect("error" in result).toBe(false);

    const verified = verifyAudit(fixture.sink.lines.join(""), { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.records.map((record) => record.phase)).toEqual(["started", "completed"]);
    expect(verified.records[0]).toMatchObject({ tool: "describe_table", traceId: "trace-1" });
    expect(verified.records[1]?.traceId).toBe("trace-1");
    expect(verified.records[0]?.sqlSha256).toBeUndefined();
    expect(verified.records[1]?.bytes).toBe(byteLength(JSON.stringify(result)));
    expect(typeof verified.records[1]?.durationMs).toBe("number");
  });

  it("runDescribeTable writes one rejected record for a refusal with the safe reason code", async () => {
    const fixture = await createMcpFixture();
    const deps = metadataDeps(fixture);

    expect(await runDescribeTable("pg_catalog", "pg_class", deps)).toMatchObject({
      error: { code: "SCHEMA_NOT_ALLOWED" },
    });
    expect(await runDescribeTable("public", "secrets", deps)).toMatchObject({
      error: { code: "TABLE_NOT_ALLOWED" },
    });

    const columns = new Map(fixtureColumns());
    columns.delete(columnKey("public", "customers", "email"));
    expect(
      await runDescribeTable("public", "customers", metadataDeps(fixture, columns)),
    ).toMatchObject({ error: { code: "METADATA_UNAVAILABLE" } });

    const verified = verifyAudit(fixture.sink.lines.join(""), { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.records.map((record) => [record.tool, record.phase])).toEqual([
      ["describe_table", "rejected"],
      ["describe_table", "rejected"],
      ["describe_table", "rejected"],
    ]);
    expect(verified.records.map((record) => record.reasonCode)).toEqual([
      "SCHEMA_NOT_ALLOWED",
      "TABLE_NOT_ALLOWED",
      "METADATA_UNAVAILABLE",
    ]);
    expect(verified.records.every((record) => record.decision === "reject")).toBe(true);
    expect(verified.records[1]?.sqlSha256).toBeUndefined();
  });

  it("fails closed when the started record cannot be written", async () => {
    const fixture = await createMcpFixture();
    const deps = metadataDeps(fixture);

    fixture.sink.failNext = true;
    const list = await runListTables(undefined, deps);
    expect(list).toMatchObject({ error: { code: "AUDIT_UNAVAILABLE" } });
    expect("tables" in list).toBe(false);

    fixture.sink.failNext = true;
    const described = await runDescribeTable("public", "customers", deps);
    expect(described).toMatchObject({ error: { code: "AUDIT_UNAVAILABLE" } });
    expect("columns" in described).toBe(false);
    expect(fixture.sink.lines).toEqual([]);
    expect(fixture.logs.records()).toEqual([
      expect.objectContaining({
        level: 50,
        tool: "list_tables",
        reasonCode: "AUDIT_UNAVAILABLE",
      }),
      expect.objectContaining({
        level: 50,
        tool: "describe_table",
        reasonCode: "AUDIT_UNAVAILABLE",
      }),
    ]);
  });

  it("fails closed when the completed record cannot be written", async () => {
    const fixture = await createMcpFixture();
    const original = fixture.sink.append.bind(fixture.sink);
    let appends = 0;
    fixture.sink.append = (line: string) => {
      appends += 1;
      if (appends === 2) return Promise.reject(new Error("disk full"));
      return original(line);
    };

    const list = await runListTables(undefined, metadataDeps(fixture));
    expect(list).toMatchObject({ error: { code: "AUDIT_UNAVAILABLE" } });
    expect("tables" in list).toBe(false);
    expect(JSON.stringify(list)).not.toContain("disk full");
  });

  it("fails closed when the rejection record cannot be written", async () => {
    const fixture = await createMcpFixture();
    fixture.sink.failNext = true;
    const result = await runDescribeTable("public", "secrets", metadataDeps(fixture));
    expect(result).toMatchObject({ error: { code: "AUDIT_UNAVAILABLE" } });
    expect(JSON.stringify(result)).not.toContain("secrets");
    expect(fixture.logs.records()[0]).toMatchObject({
      level: 50,
      tool: "describe_table",
      reasonCode: "AUDIT_UNAVAILABLE",
    });
    expect(fixture.logs.lines.join("")).not.toContain("secrets");
  });

  it("logs a refusal with reason code and time, without the table name", async () => {
    const fixture = await createMcpFixture();
    await runDescribeTable("public", "secrets", metadataDeps(fixture));

    const records = fixture.logs.records();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      service: "pg-guard-mcp",
      level: 40,
      time: "2023-11-14T22:13:20.000Z",
      msg: "request rejected",
      tool: "describe_table",
      reasonCode: "TABLE_NOT_ALLOWED",
    });
    expect(fixture.logs.lines.join("")).not.toContain("secrets");
  });
});
