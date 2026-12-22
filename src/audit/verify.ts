import { canonicalJson, type JsonValue } from "./canonical.js";
import { computeMac, GENESIS_MAC, isHexMac, macsEqual } from "./chain.js";
import { AUDIT_PHASES, type AuditPhase, type AuditRecord } from "./types.js";

/** First fault found while checking an audit log (source plan section 8). */
export type AuditVerifyReason =
  "PARSE" | "MISSING_FIELD" | "SEQ" | "INSTANCE" | "PREV_MAC" | "MAC" | "CHECKPOINT";

export interface AuditVerifyFailure {
  readonly ok: false;
  /** 1-based record number of the first fault. */
  readonly index: number;
  readonly reason: AuditVerifyReason;
}

export interface AuditVerifySuccess {
  readonly ok: true;
  readonly records: readonly AuditRecord[];
  /** Number of records that are not checkpoints. */
  readonly recordCount: number;
  readonly lastMac: string;
}

export type AuditVerifyResult = AuditVerifySuccess | AuditVerifyFailure;

export interface AuditCheckpoint {
  readonly recordCount: number;
  readonly lastMac: string;
}

export interface AuditVerifyOptions {
  readonly key?: string;
  /** A checkpoint record exported to another place. It detects tail truncation. */
  readonly expectedCheckpoint?: AuditCheckpoint;
}

interface ParsedLine {
  readonly record: AuditRecord;
  readonly body: { readonly [key: string]: JsonValue };
}

function fail(index: number, reason: AuditVerifyReason): AuditVerifyFailure {
  return { ok: false, index, reason };
}

function isObject(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLine(line: string, index: number): ParsedLine | AuditVerifyFailure {
  let raw: unknown;
  try {
    raw = JSON.parse(line) as unknown;
  } catch {
    return fail(index, "PARSE");
  }
  if (!isObject(raw)) return fail(index, "PARSE");
  const { seq, instanceId, id, ts, phase, prevMac, mac } = raw;
  if (
    typeof seq !== "number" ||
    !Number.isInteger(seq) ||
    seq < 1 ||
    typeof instanceId !== "string" ||
    instanceId.length === 0 ||
    typeof id !== "string" ||
    id.length === 0 ||
    typeof ts !== "string" ||
    ts.length === 0 ||
    typeof phase !== "string" ||
    !AUDIT_PHASES.includes(phase as AuditPhase) ||
    typeof prevMac !== "string" ||
    typeof mac !== "string" ||
    !isHexMac(mac)
  ) {
    return fail(index, "MISSING_FIELD");
  }
  const body: { [key: string]: JsonValue } = {};
  for (const key of Object.keys(raw)) {
    if (key === "mac") continue;
    body[key] = raw[key] as JsonValue;
  }
  return { record: raw as unknown as AuditRecord, body };
}

/**
 * Recompute the chain over JSON Lines text and report the first bad record.
 * It never repairs or rewrites the file.
 */
export function verifyAudit(text: string, options: AuditVerifyOptions = {}): AuditVerifyResult {
  const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
  const records: AuditRecord[] = [];
  let lastMac = GENESIS_MAC;
  let requestCount = 0;
  let instanceId: string | undefined;
  let checkpointMatched = false;

  for (let offset = 0; offset < lines.length; offset += 1) {
    const index = offset + 1;
    const line = lines[offset];
    if (line === undefined) continue;
    const parsed = parseLine(line, index);
    if ("ok" in parsed) return parsed;
    const record = parsed.record;

    if (record.seq !== index) return fail(index, "SEQ");
    if (instanceId === undefined) {
      instanceId = record.instanceId;
    } else if (record.instanceId !== instanceId) {
      return fail(index, "INSTANCE");
    }
    if (record.prevMac !== lastMac) return fail(index, "PREV_MAC");
    const expected = computeMac(options.key, lastMac, canonicalJson(parsed.body));
    if (!macsEqual(record.mac, expected)) return fail(index, "MAC");

    if (record.phase === "checkpoint") {
      if (record.recordCount !== requestCount || record.lastMac !== lastMac) {
        return fail(index, "CHECKPOINT");
      }
      if (
        options.expectedCheckpoint !== undefined &&
        record.recordCount === options.expectedCheckpoint.recordCount &&
        record.lastMac === options.expectedCheckpoint.lastMac
      ) {
        checkpointMatched = true;
      }
    } else {
      requestCount += 1;
    }
    lastMac = record.mac;
    records.push(record);
  }

  if (options.expectedCheckpoint !== undefined && !checkpointMatched) {
    // The exported checkpoint names records that this file does not contain: the tail was cut.
    return fail(Math.max(records.length, 1), "CHECKPOINT");
  }
  return { ok: true, records, recordCount: requestCount, lastMac };
}
