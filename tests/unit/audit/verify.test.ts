import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  computeMac,
  GENESIS_MAC,
  summarizeAudit,
  verifyAudit,
  formatAuditSummary,
  type JsonValue,
} from "../../../src/audit/index.js";

function signed(
  fields: Record<string, JsonValue>,
  key: string | undefined,
  prevMac = GENESIS_MAC,
): string {
  const body: Record<string, JsonValue> = {
    instanceId: "inst-1",
    id: "id-1",
    ts: "2026-12-21T10:00:00.000Z",
    ...fields,
    prevMac,
  };
  const mac = computeMac(key, prevMac, canonicalJson(body));
  return JSON.stringify({ ...body, mac });
}

describe("verifyAudit", () => {
  it("accepts an empty log", () => {
    expect(verifyAudit("")).toEqual({
      ok: true,
      records: [],
      recordCount: 0,
      lastMac: GENESIS_MAC,
    });
    expect(verifyAudit("\n\n")).toMatchObject({ ok: true, recordCount: 0 });
  });

  it("handles CRLF line endings and a missing final newline", () => {
    const line = signed({ seq: 1, phase: "rejected" }, "k");
    expect(verifyAudit(`${line}\r\n`, { key: "k" })).toMatchObject({ ok: true, recordCount: 1 });
    expect(verifyAudit(line, { key: "k" })).toMatchObject({ ok: true, recordCount: 1 });
  });

  it("reports a line that is not JSON", () => {
    expect(verifyAudit("not json")).toEqual({ ok: false, index: 1, reason: "PARSE" });
    expect(verifyAudit("[1,2]")).toEqual({ ok: false, index: 1, reason: "PARSE" });
  });

  it("reports a record with a missing or malformed field", () => {
    expect(verifyAudit("{}")).toEqual({ ok: false, index: 1, reason: "MISSING_FIELD" });
    expect(
      verifyAudit(
        JSON.stringify({
          seq: 0,
          instanceId: "i",
          id: "x",
          ts: "t",
          phase: "started",
          prevMac: "",
          mac: "a".repeat(64),
        }),
      ),
    ).toEqual({
      ok: false,
      index: 1,
      reason: "MISSING_FIELD",
    });
    expect(verifyAudit(signed({ seq: 1, phase: "bogus" }, "k"), { key: "k" })).toEqual({
      ok: false,
      index: 1,
      reason: "MISSING_FIELD",
    });
    const badMac = JSON.parse(signed({ seq: 1, phase: "rejected" }, "k")) as Record<
      string,
      unknown
    >;
    badMac.mac = "zz";
    expect(verifyAudit(JSON.stringify(badMac), { key: "k" })).toEqual({
      ok: false,
      index: 1,
      reason: "MISSING_FIELD",
    });
  });

  it("reports a sequence gap", () => {
    const text = `${signed({ seq: 1, phase: "rejected" }, "k")}\n${signed({ seq: 3, phase: "rejected" }, "k")}`;
    expect(verifyAudit(text, { key: "k" })).toEqual({ ok: false, index: 2, reason: "SEQ" });
  });

  it("reports a changed instanceId", () => {
    const first = signed({ seq: 1, phase: "rejected" }, "k");
    const second = signed({ seq: 2, phase: "rejected", instanceId: "inst-2" }, "k");
    expect(verifyAudit(`${first}\n${second}`, { key: "k" })).toEqual({
      ok: false,
      index: 2,
      reason: "INSTANCE",
    });
  });

  it("reports a checkpoint whose count or lastMac does not match", () => {
    const first = signed({ seq: 1, phase: "rejected" }, "k");
    const firstMac = (JSON.parse(first) as { mac: string }).mac;
    const wrongCount = signed(
      { seq: 2, phase: "checkpoint", recordCount: 5, lastMac: firstMac },
      "k",
      firstMac,
    );
    expect(verifyAudit(`${first}\n${wrongCount}`, { key: "k" })).toEqual({
      ok: false,
      index: 2,
      reason: "CHECKPOINT",
    });
    const wrongLast = signed(
      { seq: 2, phase: "checkpoint", recordCount: 1, lastMac: "f".repeat(64) },
      "k",
      firstMac,
    );
    expect(verifyAudit(`${first}\n${wrongLast}`, { key: "k" })).toEqual({
      ok: false,
      index: 2,
      reason: "CHECKPOINT",
    });
  });

  it("uses the exported checkpoint to detect a cut tail", () => {
    const first = signed({ seq: 1, phase: "rejected" }, "k");
    const firstMac = (JSON.parse(first) as { mac: string }).mac;
    const checkpoint = signed(
      { seq: 2, phase: "checkpoint", recordCount: 1, lastMac: firstMac },
      "k",
      firstMac,
    );
    const present = verifyAudit(`${first}\n${checkpoint}`, {
      key: "k",
      expectedCheckpoint: { recordCount: 1, lastMac: firstMac },
    });
    expect(present).toMatchObject({ ok: true });
    expect(
      verifyAudit(first, { key: "k", expectedCheckpoint: { recordCount: 1, lastMac: firstMac } }),
    ).toEqual({ ok: false, index: 1, reason: "CHECKPOINT" });
  });

  it("rejects a keyed log when the key is wrong or missing", () => {
    const line = signed({ seq: 1, phase: "rejected" }, "k");
    expect(verifyAudit(line, { key: "wrong" })).toEqual({ ok: false, index: 1, reason: "MAC" });
    expect(verifyAudit(line)).toEqual({ ok: false, index: 1, reason: "MAC" });
  });

  it("accepts an unkeyed log without a key", () => {
    const line = signed({ seq: 1, phase: "rejected" }, undefined);
    expect(verifyAudit(line)).toMatchObject({ ok: true });
  });
});

describe("audit summary", () => {
  it("counts phases and reason codes in a stable order", () => {
    const records = [
      { phase: "rejected", reasonCode: "COLUMN_DENIED" },
      { phase: "rejected", reasonCode: "COLUMN_DENIED" },
      { phase: "rejected", reasonCode: "STAR_NOT_ALLOWED" },
      { phase: "started" },
      { phase: "completed" },
      { phase: "error", reasonCode: "QUERY_TIMEOUT" },
      { phase: "checkpoint" },
      { phase: "error" },
    ] as unknown as Parameters<typeof summarizeAudit>[0];
    const summary = summarizeAudit(records);
    expect(summary).toEqual({
      total: 8,
      started: 1,
      completed: 1,
      error: 2,
      rejected: 3,
      checkpoint: 1,
      byReasonCode: { "(none)": 1, COLUMN_DENIED: 2, QUERY_TIMEOUT: 1, STAR_NOT_ALLOWED: 1 },
    });
    const text = formatAuditSummary(summary);
    expect(text).toContain("Records: 8");
    expect(text).toContain("  COLUMN_DENIED: 2");
  });

  it("prints (none) when there are no reason codes", () => {
    const summary = summarizeAudit([]);
    expect(formatAuditSummary(summary)).toContain("Reason codes: (none)");
  });
});

describe("canonicalJson", () => {
  it("sorts keys at every level and drops whitespace", () => {
    expect(canonicalJson({ b: 1, a: [{ d: true, c: null }] })).toBe(
      '{"a":[{"c":null,"d":true}],"b":1}',
    );
    expect(canonicalJson("x")).toBe('"x"');
  });

  it("rejects values that cannot be signed", () => {
    expect(() => canonicalJson(Number.NaN)).toThrow();
    expect(() => canonicalJson(undefined as never)).toThrow();
  });
});
