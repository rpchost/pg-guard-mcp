import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuditIntegrityError,
  AuditIoError,
  auditFileModeViolation,
  AuditUnavailableError,
  AuditWriter,
  FileAuditSink,
  summarizeAudit,
  verifyAudit,
} from "../../../src/audit/index.js";
import { AUDIT_KEY, MemorySink, openTestWriter } from "../../support/audit-catalogue.js";

const KEY = AUDIT_KEY;
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pg-guard-audit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

const REQUEST = { traceId: "trace-1", tool: "query", sql: "SELECT id FROM customers" };
const OUTCOME = { rowCount: 2, truncated: false, bytes: 120, durationMs: 4 };

function linesOf(text: string): string[] {
  return text.split("\n").filter((line) => line.length > 0);
}

describe("audit writer", () => {
  it("writes the started record before the terminal record and verifies", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "nested", "audit.jsonl");
    const writer = await AuditWriter.open({
      path,
      key: KEY,
      sqlText: "full",
      checkpointEvery: 100,
      instanceId: "inst-1",
      clock: () => new Date("2026-12-21T10:00:00.000Z"),
    });
    const handle = await writer.start(REQUEST);
    await writer.complete(handle, OUTCOME);
    await writer.close();

    const text = await readFile(path, "utf8");
    const records = linesOf(text).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.map((record) => record.phase)).toEqual(["started", "completed"]);
    expect(records.map((record) => record.seq)).toEqual([1, 2]);
    expect(records[0]).toMatchObject({
      instanceId: "inst-1",
      decision: "allow",
      traceId: "trace-1",
      tool: "query",
      sqlText: "SELECT id FROM customers",
    });
    expect(records[1]).toMatchObject({ rowCount: 2, bytes: 120, durationMs: 4, truncated: false });
    expect(verifyAudit(text, { key: KEY })).toMatchObject({ ok: true, recordCount: 2 });
  });

  it("serialises concurrent requests into one valid chain", async () => {
    const sink = new MemorySink();
    const writer = await openTestWriter({ sink, key: KEY, instanceId: "inst-1" });
    const handles = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        writer.start({ ...REQUEST, traceId: `trace-${String(i)}` }),
      ),
    );
    await Promise.all(handles.map((handle) => writer.complete(handle, OUTCOME)));

    const result = verifyAudit(sink.lines.join(""), { key: KEY });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.records.map((record) => record.seq)).toEqual(
      Array.from({ length: 40 }, (_, i) => i + 1),
    );
    expect(result.recordCount).toBe(40);
  });

  it("fails closed when the started record cannot be written", async () => {
    const sink = new MemorySink();
    const writer = await openTestWriter({ sink, key: KEY, instanceId: "inst-1" });

    sink.failNext = true;
    await expect(writer.start(REQUEST)).rejects.toBeInstanceOf(AuditUnavailableError);
    expect(sink.lines).toEqual([]);

    // The chain state did not move: the next record still gets seq 1.
    const handle = await writer.start(REQUEST);
    await writer.complete(handle, OUTCOME);
    const result = verifyAudit(sink.lines.join(""), { key: KEY });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.records[0]?.seq).toBe(1);
  });

  it("writes a rejected record with the reason code", async () => {
    const sink = new MemorySink();
    const writer = await openTestWriter({ sink, key: KEY });
    await writer.reject({ ...REQUEST, reasonCode: "STAR_NOT_ALLOWED" });
    const result = verifyAudit(sink.lines.join(""), { key: KEY });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.records[0]).toMatchObject({
      phase: "rejected",
      decision: "reject",
      reasonCode: "STAR_NOT_ALLOWED",
    });
    expect(summarizeAudit(result.records).byReasonCode).toEqual({ STAR_NOT_ALLOWED: 1 });
  });

  it("writes metadata request records without SQL fields", async () => {
    const sink = new MemorySink();
    const writer = await openTestWriter({ sink, key: KEY, instanceId: "inst-1" });
    const handle = await writer.start({ traceId: "trace-1", tool: "list_tables" });
    await writer.complete(handle, { bytes: 42, durationMs: 3 });
    await writer.reject({
      traceId: "trace-2",
      tool: "describe_table",
      reasonCode: "TABLE_NOT_ALLOWED",
    });

    const result = verifyAudit(sink.lines.join(""), { key: KEY });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.records.map((record) => record.phase)).toEqual([
      "started",
      "completed",
      "rejected",
    ]);
    expect(result.records[0]).toMatchObject({ tool: "list_tables", decision: "allow" });
    expect(result.records[0]?.sqlText).toBeUndefined();
    expect(result.records[0]?.sqlSha256).toBeUndefined();
    expect(result.records[0]?.sqlLength).toBeUndefined();
    expect(result.records[1]).toMatchObject({ bytes: 42, durationMs: 3 });
    expect(result.records[1]?.rowCount).toBeUndefined();
    expect(result.records[1]?.truncated).toBeUndefined();
    expect(result.records[2]).toMatchObject({
      tool: "describe_table",
      decision: "reject",
      reasonCode: "TABLE_NOT_ALLOWED",
    });
    expect(result.records[2]?.sqlSha256).toBeUndefined();
  });

  it("writes an error record for a failed execution", async () => {
    const sink = new MemorySink();
    const writer = await openTestWriter({ sink, key: KEY });
    const handle = await writer.start(REQUEST);
    await writer.fail(handle, "QUERY_TIMEOUT");
    const result = verifyAudit(sink.lines.join(""), { key: KEY });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.records.map((record) => record.phase)).toEqual(["started", "error"]);
    expect(result.records[1]?.reasonCode).toBe("QUERY_TIMEOUT");
  });

  it("refuses to complete a request that never started", async () => {
    const sink = new MemorySink();
    const writer = await openTestWriter({ sink, key: KEY });
    await expect(
      writer.complete({ traceId: "missing", startedAt: new Date() }, OUTCOME),
    ).rejects.toBeInstanceOf(AuditUnavailableError);
    expect(sink.lines).toEqual([]);
  });

  it("writes a checkpoint every N request records, also to the second sink", async () => {
    const sink = new MemorySink();
    const checkpointSink = new MemorySink();
    const writer = await openTestWriter({ sink, key: KEY, checkpointEvery: 2, checkpointSink });
    const handle = await writer.start(REQUEST);
    await writer.complete(handle, OUTCOME);

    expect(sink.lines).toHaveLength(3);
    expect(checkpointSink.lines).toHaveLength(1);
    const result = verifyAudit(sink.lines.join(""), { key: KEY });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const checkpoint = result.records[2];
    expect(checkpoint).toMatchObject({ phase: "checkpoint", recordCount: 2 });
    expect(checkpoint?.lastMac).toBe(result.records[1]?.mac);
    expect(sink.lines[2]).toBe(checkpointSink.lines[0]);
  });

  it("records only the SQL hash and length in hash-only mode", async () => {
    const sink = new MemorySink();
    const writer = await AuditWriter.open({
      path: "unused.jsonl",
      sqlText: "hash-only",
      checkpointEvery: 100,
      sink,
      resume: false,
      key: KEY,
    });
    await writer.reject({ ...REQUEST, reasonCode: "COLUMN_DENIED" });
    const record = JSON.parse(sink.lines[0] ?? "{}") as Record<string, unknown>;
    expect(record.sqlText).toBeUndefined();
    expect(record.sqlSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(record.sqlLength).toBe(REQUEST.sql.length);
    expect(sink.lines[0]).not.toContain("customers");
  });

  it("never writes the audit key or other secrets", async () => {
    const sink = new MemorySink();
    const writer = await AuditWriter.open({
      path: "unused.jsonl",
      sqlText: "full",
      checkpointEvery: 1,
      key: "super-secret-audit-key",
      sink,
      resume: false,
      serverVersion: "PostgreSQL 18.0",
    });
    const handle = await writer.start({ ...REQUEST, sqlFingerprint: "abc123" });
    await writer.complete(handle, OUTCOME);
    const text = sink.lines.join("");
    expect(text).not.toContain("super-secret-audit-key");
    expect(text).toContain("PostgreSQL 18.0");
    expect(text).toContain("abc123");
    expect(verifyAudit(text, { key: "super-secret-audit-key" }).ok).toBe(true);
  });

  it("continues the chain from the last record of an existing file", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "audit.jsonl");
    const first = await AuditWriter.open({
      path,
      key: KEY,
      sqlText: "full",
      checkpointEvery: 100,
      instanceId: "inst-1",
    });
    const handle = await first.start(REQUEST);
    await first.complete(handle, OUTCOME);
    await first.close();

    // A resumed writer continues the instance id of the file.
    const second = await AuditWriter.open({
      path,
      key: KEY,
      sqlText: "full",
      checkpointEvery: 100,
    });
    const next = await second.start({ ...REQUEST, traceId: "trace-2" });
    await second.complete(next, OUTCOME);
    await second.close();

    const text = await readFile(path, "utf8");
    const result = verifyAudit(text, { key: KEY });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.records.map((record) => record.seq)).toEqual([1, 2, 3, 4]);
    expect(result.records[2]?.instanceId).toBe("inst-1");
  });

  it("refuses a second instance id for an existing file", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "audit.jsonl");
    const first = await AuditWriter.open({
      path,
      key: KEY,
      sqlText: "full",
      checkpointEvery: 100,
      instanceId: "inst-1",
    });
    const handle = await first.start(REQUEST);
    await first.complete(handle, OUTCOME);
    await first.close();

    // A refused open must close the file handle it opened (a leaked handle is an unhandled
    // error at garbage collection in Node 24 and later).
    const close = vi.spyOn(FileAuditSink.prototype, "close");
    await expect(
      AuditWriter.open({
        path,
        key: KEY,
        sqlText: "full",
        checkpointEvery: 100,
        instanceId: "inst-2",
      }),
    ).rejects.toBeInstanceOf(AuditIntegrityError);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("refuses to append to an existing file that does not verify", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "audit.jsonl");
    const first = await AuditWriter.open({
      path,
      key: KEY,
      sqlText: "full",
      checkpointEvery: 100,
      instanceId: "inst-1",
    });
    const handle = await first.start(REQUEST);
    await first.complete(handle, OUTCOME);
    await first.close();

    const text = await readFile(path, "utf8");
    await writeFile(path, text.replace('"rowCount":2', '"rowCount":999'), "utf8");
    await expect(
      AuditWriter.open({ path, key: KEY, sqlText: "full", checkpointEvery: 100 }),
    ).rejects.toBeInstanceOf(AuditIntegrityError);
  });

  it("flags loose POSIX permissions on an audit file", () => {
    expect(auditFileModeViolation(0o100600, "linux")).toBeNull();
    expect(auditFileModeViolation(0o100640, "linux")).toBeNull();
    expect(auditFileModeViolation(0o100644, "linux")).not.toBeNull();
    expect(auditFileModeViolation(0o100604, "darwin")).not.toBeNull();
    expect(auditFileModeViolation(0o100660, "linux")).not.toBeNull();
    expect(auditFileModeViolation(0o100666, "win32")).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "refuses to append to an existing world-readable audit file",
    async () => {
      const dir = await makeTempDir();
      const path = join(dir, "audit.jsonl");
      await writeFile(path, "", { encoding: "utf8", mode: 0o600 });
      await chmod(path, 0o644);
      await expect(
        AuditWriter.open({ path, key: KEY, sqlText: "full", checkpointEvery: 100 }),
      ).rejects.toBeInstanceOf(AuditIoError);
    },
  );
});
