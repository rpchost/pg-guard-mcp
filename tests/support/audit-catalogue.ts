import { AuditWriter, type AuditCheckpoint, type AuditSink } from "../../src/audit/index.js";

/** Support for the audit attack catalogue (tests/attacks/audit). No filesystem access. */

export const AUDIT_KEY = "unit-test-audit-key";

export class MemorySink implements AuditSink {
  lines: string[] = [];
  failNext = false;

  append(line: string): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error("disk full"));
    }
    this.lines.push(line);
    return Promise.resolve();
  }
}

export type AuditScenarioName =
  "allow_two_phase" | "reject_only" | "with_checkpoint" | "unkeyed_two_phase" | "three_requests";

export interface BuiltScenario {
  readonly lines: string[];
  readonly checkpoint: AuditCheckpoint | undefined;
  readonly foreignLines: readonly string[];
  readonly sink: MemorySink;
  readonly checkpointSink: MemorySink;
}

const REQUEST = { traceId: "trace-1", tool: "query", sql: "SELECT id FROM customers" };
const OUTCOME = { rowCount: 1, truncated: false, bytes: 42, durationMs: 3 };

function counterIds(): () => string {
  let n = 0;
  return () => {
    n += 1;
    return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  };
}

function steppingClock(): () => Date {
  let time = Date.parse("2026-12-21T10:00:00.000Z");
  return () => {
    const value = new Date(time);
    time += 1000;
    return value;
  };
}

interface WriterSetup {
  readonly key?: string;
  readonly instanceId?: string;
  readonly checkpointEvery?: number;
  readonly sink: AuditSink;
  readonly checkpointSink?: AuditSink;
}

export async function openTestWriter(setup: WriterSetup): Promise<AuditWriter> {
  return AuditWriter.open({
    path: "unused-test-audit.jsonl",
    sqlText: "full",
    checkpointEvery: setup.checkpointEvery ?? 100,
    resume: false,
    sink: setup.sink,
    clock: steppingClock(),
    idFactory: counterIds(),
    ...(setup.key !== undefined ? { key: setup.key } : {}),
    ...(setup.instanceId !== undefined ? { instanceId: setup.instanceId } : {}),
    ...(setup.checkpointSink !== undefined ? { checkpointSink: setup.checkpointSink } : {}),
  });
}

async function oneRequest(writer: AuditWriter, traceId: string): Promise<void> {
  const handle = await writer.start({ ...REQUEST, traceId });
  await writer.complete(handle, OUTCOME);
}

export async function buildScenario(name: AuditScenarioName): Promise<BuiltScenario> {
  const key: string | undefined = name === "unkeyed_two_phase" ? undefined : AUDIT_KEY;
  const sink = new MemorySink();
  const checkpointSink = new MemorySink();
  const setup = (extra: Partial<WriterSetup> = {}): WriterSetup => ({
    sink,
    checkpointSink,
    ...(key !== undefined ? { key } : {}),
    ...extra,
  });
  const writer = await openTestWriter(
    setup({ checkpointEvery: name === "with_checkpoint" ? 2 : 100 }),
  );

  if (name === "allow_two_phase") {
    await oneRequest(writer, "trace-1");
  } else if (name === "reject_only") {
    await writer.reject({ ...REQUEST, reasonCode: "COLUMN_DENIED" });
  } else if (name === "with_checkpoint") {
    await oneRequest(writer, "trace-1");
  } else if (name === "unkeyed_two_phase") {
    await oneRequest(writer, "trace-1");
  } else {
    await oneRequest(writer, "trace-1");
    await oneRequest(writer, "trace-2");
    await oneRequest(writer, "trace-3");
  }

  const firstCheckpoint = checkpointSink.lines[0];
  const checkpoint =
    firstCheckpoint === undefined
      ? undefined
      : (JSON.parse(firstCheckpoint) as { recordCount: number; lastMac: string });

  const foreignSink = new MemorySink();
  const foreignWriter = await openTestWriter({
    sink: foreignSink,
    instanceId: "instance-B",
    ...(key !== undefined ? { key } : {}),
  });
  await oneRequest(foreignWriter, "trace-b");

  return {
    lines: sink.lines,
    checkpoint:
      checkpoint === undefined
        ? undefined
        : { recordCount: checkpoint.recordCount, lastMac: checkpoint.lastMac },
    foreignLines: foreignSink.lines,
    sink,
    checkpointSink,
  };
}

export interface TamperOp {
  readonly op: string;
  readonly index?: number;
  readonly with?: number;
  readonly field?: string;
  readonly value?: unknown;
  readonly records?: number;
}

function parseAt(lines: string[], index: number): Record<string, unknown> {
  const line = lines[index - 1];
  if (line === undefined) throw new Error(`no record at index ${String(index)}`);
  return JSON.parse(line) as Record<string, unknown>;
}

export function applyTampers(
  lines: string[],
  ops: readonly TamperOp[],
  foreignLines: readonly string[],
): void {
  for (const op of ops) {
    switch (op.op) {
      case "edit_field": {
        const index = op.index ?? 0;
        const record = parseAt(lines, index);
        record[op.field ?? ""] = op.value;
        lines[index - 1] = JSON.stringify(record);
        break;
      }
      case "delete_field": {
        const index = op.index ?? 0;
        const record = parseAt(lines, index);
        Reflect.deleteProperty(record, op.field ?? "");
        lines[index - 1] = JSON.stringify(record);
        break;
      }
      case "swap": {
        const left = op.index ?? 0;
        const right = op.with ?? 0;
        const a = lines[left - 1];
        const b = lines[right - 1];
        if (a === undefined || b === undefined) throw new Error("swap index out of range");
        lines[left - 1] = b;
        lines[right - 1] = a;
        break;
      }
      case "delete": {
        lines.splice((op.index ?? 0) - 1, 1);
        break;
      }
      case "append_copy": {
        const line = lines[(op.index ?? 0) - 1];
        if (line === undefined) throw new Error("append_copy index out of range");
        lines.push(line);
        break;
      }
      case "append_foreign": {
        const line = foreignLines[0];
        if (line === undefined) throw new Error("no foreign record");
        lines.push(line);
        break;
      }
      case "append_foreign_lines": {
        lines.push(...foreignLines.slice(0, op.records ?? 1));
        break;
      }
      default:
        throw new Error(`unknown tamper op: ${op.op}`);
    }
  }
}
