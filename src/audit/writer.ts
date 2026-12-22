import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { canonicalJson, type JsonValue } from "./canonical.js";
import { computeMac, GENESIS_MAC } from "./chain.js";
import { FileAuditSink, type AuditSink } from "./file.js";
import type { AuditRecord } from "./types.js";
import { verifyAudit, type AuditCheckpoint } from "./verify.js";

/** The audit log cannot be written. The caller must refuse the request (fail closed). */
export class AuditUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditUnavailableError";
  }
}

/** The existing audit file does not verify. The server must not append to it. */
export class AuditIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditIntegrityError";
  }
}

export interface AuditRequest {
  readonly traceId: string;
  readonly tool: string;
  /** Raw SQL text. Present on `query` requests only, so metadata tool calls carry no SQL fields. */
  readonly sql?: string;
  readonly sqlFingerprint?: string;
  readonly referencedRelations?: readonly string[];
}

export interface AuditRejection extends AuditRequest {
  readonly reasonCode: string;
}

export interface AuditOutcome {
  readonly rowCount?: number;
  readonly truncated?: boolean;
  readonly bytes?: number;
  readonly durationMs?: number;
}

export interface AuditHandle {
  readonly traceId: string;
  readonly startedAt: Date;
}

export interface AuditWriterOptions {
  readonly path: string;
  /** HMAC key. Without it the chain is an unkeyed SHA-256 and finds accidental damage only. */
  readonly key?: string;
  readonly sqlText: "full" | "hash-only";
  readonly checkpointEvery: number;
  readonly instanceId?: string;
  readonly serverVersion?: string;
  readonly clock?: () => Date;
  readonly idFactory?: () => string;
  /** Test seam and second-sink option. The file sink is used when this is not set. */
  readonly sink?: AuditSink;
  /** Optional second sink for checkpoints, so tail truncation becomes detectable elsewhere. */
  readonly checkpointSink?: AuditSink;
  /** Continue the chain from an existing file. Default: true when the file sink is used. */
  readonly resume?: boolean;
}

interface ResolvedOptions {
  readonly key: string | undefined;
  readonly sqlText: "full" | "hash-only";
  readonly checkpointEvery: number;
  readonly instanceId: string;
  readonly serverVersion: string | undefined;
  readonly clock: () => Date;
  readonly idFactory: () => string;
  readonly sink: AuditSink;
  readonly ownsSink: boolean;
  readonly checkpointSink: AuditSink | undefined;
}

/**
 * One serialised writer for one audit chain (source plan section 8).
 * Every append goes through one in-order queue, so concurrent requests cannot fork the chain.
 * A failed append throws AuditUnavailableError and leaves the chain state unchanged.
 */
export class AuditWriter {
  private seq: number;
  private lastMac: string;
  private requestCount: number;
  private tail: Promise<void> = Promise.resolve();
  private readonly openTraces = new Set<string>();

  private constructor(
    private readonly options: ResolvedOptions,
    state: { seq: number; lastMac: string; requestCount: number },
  ) {
    this.seq = state.seq;
    this.lastMac = state.lastMac;
    this.requestCount = state.requestCount;
  }

  static async open(options: AuditWriterOptions): Promise<AuditWriter> {
    const fileSink = options.sink === undefined;
    const sink = options.sink ?? (await FileAuditSink.open(options.path));
    const resume = options.resume ?? fileSink;

    let seq = 0;
    let lastMac = GENESIS_MAC;
    let requestCount = 0;
    let instanceId = options.instanceId ?? randomUUID();

    // A refused open must not leak the file handle: close the sink we opened before we throw.
    try {
      if (resume) {
        let text = "";
        try {
          text = await readFile(options.path, "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw new AuditUnavailableError("cannot read the audit log file");
          }
        }
        if (text.trim().length > 0) {
          const result = verifyAudit(text, options.key === undefined ? {} : { key: options.key });
          if (!result.ok) {
            throw new AuditIntegrityError(
              `existing audit log does not verify at record ${String(result.index)} (${result.reason})`,
            );
          }
          // One file carries one chain for one instance. A resumed writer continues the
          // same instance id; a different explicit id is a second chain in one file, refused here.
          const fileInstanceId = result.records[0]?.instanceId;
          if (fileInstanceId !== undefined) {
            if (options.instanceId !== undefined && options.instanceId !== fileInstanceId) {
              throw new AuditIntegrityError(
                "existing audit log belongs to a different instance id",
              );
            }
            instanceId = fileInstanceId;
          }
          seq = result.records.length;
          lastMac = result.lastMac;
          requestCount = result.recordCount;
        }
      }
    } catch (error) {
      if (sink instanceof FileAuditSink) {
        try {
          await sink.close();
        } catch {
          // The open error is the error to report.
        }
      }
      throw error;
    }

    const resolved: ResolvedOptions = {
      key: options.key,
      sqlText: options.sqlText,
      checkpointEvery: options.checkpointEvery,
      instanceId,
      serverVersion: options.serverVersion,
      clock: options.clock ?? (() => new Date()),
      idFactory: options.idFactory ?? randomUUID,
      sink,
      ownsSink: fileSink,
      checkpointSink: options.checkpointSink,
    };
    return new AuditWriter(resolved, { seq, lastMac, requestCount });
  }

  get instanceId(): string {
    return this.options.instanceId;
  }

  /** Write the write-ahead `started` record. Throws when it cannot be written. */
  async start(request: AuditRequest): Promise<AuditHandle> {
    return this.enqueue(async () => {
      const startedAt = this.options.clock();
      const fields: Record<string, JsonValue> = {
        phase: "started",
        decision: "allow",
        traceId: request.traceId,
        tool: request.tool,
        ...(request.sql !== undefined ? this.sqlFields(request.sql) : {}),
      };
      this.addOptional(fields, request);
      await this.writeRecord(fields);
      this.openTraces.add(request.traceId);
      await this.maybeCheckpoint();
      return { traceId: request.traceId, startedAt };
    });
  }

  /** Write the `completed` record for a started request. */
  async complete(handle: AuditHandle, outcome: AuditOutcome): Promise<void> {
    return this.enqueue(async () => {
      this.takeOpenTrace(handle);
      const fields: Record<string, JsonValue> = {
        phase: "completed",
        decision: "allow",
        traceId: handle.traceId,
      };
      if (outcome.rowCount !== undefined) fields.rowCount = outcome.rowCount;
      if (outcome.truncated !== undefined) fields.truncated = outcome.truncated;
      if (outcome.bytes !== undefined) fields.bytes = outcome.bytes;
      if (outcome.durationMs !== undefined) fields.durationMs = outcome.durationMs;
      await this.writeRecord(fields);
      await this.maybeCheckpoint();
    });
  }

  /** Write the `error` record for a started request. */
  async fail(handle: AuditHandle, reasonCode: string): Promise<void> {
    return this.enqueue(async () => {
      this.takeOpenTrace(handle);
      await this.writeRecord({
        phase: "error",
        decision: "allow",
        traceId: handle.traceId,
        reasonCode,
      });
      await this.maybeCheckpoint();
    });
  }

  /** Write the single `rejected` record for a request refused by the validator. */
  async reject(request: AuditRejection): Promise<void> {
    return this.enqueue(async () => {
      const fields: Record<string, JsonValue> = {
        phase: "rejected",
        decision: "reject",
        traceId: request.traceId,
        tool: request.tool,
        reasonCode: request.reasonCode,
        ...(request.sql !== undefined ? this.sqlFields(request.sql) : {}),
      };
      this.addOptional(fields, request);
      await this.writeRecord(fields);
      await this.maybeCheckpoint();
    });
  }

  /** Write a checkpoint record now. */
  async checkpoint(): Promise<void> {
    return this.enqueue(() => this.writeCheckpoint());
  }

  async close(): Promise<void> {
    await this.tail;
    if (this.options.ownsSink && this.options.sink instanceof FileAuditSink) {
      await this.options.sink.close();
    }
  }

  private takeOpenTrace(handle: AuditHandle): void {
    if (!this.openTraces.delete(handle.traceId)) {
      throw new AuditUnavailableError("no started record for this request");
    }
  }

  private addOptional(fields: Record<string, JsonValue>, request: AuditRequest): void {
    if (request.sqlFingerprint !== undefined) fields.sqlFingerprint = request.sqlFingerprint;
    if (request.referencedRelations !== undefined) {
      fields.referencedRelations = [...request.referencedRelations];
    }
  }

  private sqlFields(sql: string): Record<string, JsonValue> {
    const fields: Record<string, JsonValue> = {
      sqlSha256: createHash("sha256").update(sql, "utf8").digest("hex"),
      sqlLength: sql.length,
    };
    if (this.options.sqlText === "full") fields.sqlText = sql;
    return fields;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async writeRecord(fields: Record<string, JsonValue>): Promise<AuditRecord> {
    const signed: Record<string, JsonValue> = {
      seq: this.seq + 1,
      instanceId: this.options.instanceId,
      id: this.options.idFactory(),
      ts: this.options.clock().toISOString(),
      ...fields,
    };
    if (this.options.serverVersion !== undefined && fields.phase === "started") {
      signed.serverVersion = this.options.serverVersion;
    }
    signed.prevMac = this.lastMac;
    const mac = computeMac(this.options.key, this.lastMac, canonicalJson(signed));
    const record = { ...signed, mac } as unknown as AuditRecord;
    try {
      await this.options.sink.append(`${JSON.stringify(record)}\n`);
    } catch {
      throw new AuditUnavailableError("cannot write to the audit log");
    }
    this.seq += 1;
    this.lastMac = mac;
    if (record.phase !== "checkpoint") this.requestCount += 1;
    return record;
  }

  private async maybeCheckpoint(): Promise<void> {
    if (this.requestCount === 0) return;
    if (this.requestCount % this.options.checkpointEvery !== 0) return;
    await this.writeCheckpoint();
  }

  private async writeCheckpoint(): Promise<void> {
    const record = await this.writeRecord({
      phase: "checkpoint",
      recordCount: this.requestCount,
      lastMac: this.lastMac,
    });
    if (this.options.checkpointSink !== undefined) {
      await this.options.checkpointSink.append(`${JSON.stringify(record)}\n`);
    }
  }
}

export type { AuditCheckpoint };
