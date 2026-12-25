import type { AuditHandle, AuditWriter } from "../audit/index.js";
import { safeFailure, type QueryExecutionOutcome } from "../db/index.js";
import type { Logger } from "../logging/index.js";
import { prepareResult, type CatalogOriginLookup, type MaskedResult } from "../masking/index.js";
import type { CompiledPolicy } from "../policy/index.js";
import { validateSql } from "../sql/validator/index.js";
import type { Semaphore } from "./semaphore.js";
import {
  AUDIT_UNAVAILABLE_MESSAGE,
  byteLength,
  toolError,
  UNTRUSTED_NOTICE,
  type QueryResult,
  type QuerySuccess,
} from "./types.js";

export interface QueryDeps {
  readonly policy: CompiledPolicy;
  readonly audit: AuditWriter;
  readonly lookup: CatalogOriginLookup;
  readonly slots: Semaphore;
  readonly execute: (sql: string, policy: CompiledPolicy) => Promise<QueryExecutionOutcome>;
  readonly logger: Logger;
  readonly newTraceId: () => string;
}

export interface QueryInput {
  readonly sql: string;
  readonly maxRows?: number;
}

const MISMATCH_MESSAGE = "the result was dropped because it does not match the policy";

function rejectFields(
  traceId: string,
  reasonCode: string,
): { traceId: string; tool: "query"; reasonCode: string } {
  return { traceId, tool: "query", reasonCode };
}

/** Every rejection gets a reason code and (from pino) a time. Never SQL or result data. */
function logReject(logger: Logger, traceId: string, reasonCode: string): void {
  logger.warn("request rejected", rejectFields(traceId, reasonCode));
}

function logAuditFailure(logger: Logger, traceId: string): void {
  logger.error("audit write failed", rejectFields(traceId, "AUDIT_UNAVAILABLE"));
}

/**
 * Frame a masked result as the tool output (source plan L3).
 * The fixed untrusted-data notice is always present. When the JSON text is larger than
 * `maxBytes`, rows are dropped from the end and `truncated` becomes true.
 */
export function frameQueryResult(result: MaskedResult, maxBytes: number): QuerySuccess {
  const columns = [...result.columns];
  const rows = result.rows.map((row) => [...row]);
  let truncated = result.truncated;
  const build = (): QuerySuccess => ({
    columns,
    rows,
    rowCount: rows.length,
    truncated,
    durationMs: result.durationMs,
    notice: UNTRUSTED_NOTICE,
  });
  let framed = build();
  while (rows.length > 0 && byteLength(JSON.stringify(framed)) > maxBytes) {
    rows.pop();
    truncated = true;
    framed = build();
  }
  return framed;
}

/** A lower row cap for this one call; it can never raise the compiled limit. */
function effectivePolicy(policy: CompiledPolicy, maxRows: number | undefined): CompiledPolicy {
  if (maxRows === undefined || maxRows >= policy.limits.maxRows) return policy;
  const cap = Math.max(1, Math.trunc(maxRows));
  return { ...policy, limits: { ...policy.limits, maxRows: cap } };
}

/**
 * Run one `query` tool call through all layers (source plan Appendix A):
 * validate -> concurrency slot -> write-ahead started record -> execute ->
 * result check and masking -> terminal audit record -> framed result.
 * Every failure path is fail closed: no query runs without a started record, and
 * a result is never returned when its terminal record cannot be written.
 */
export async function runQuery(input: QueryInput, deps: QueryDeps): Promise<QueryResult> {
  const { policy } = deps;
  const traceId = deps.newTraceId();
  const validation = validateSql(input.sql, policy);

  if (!validation.ok) {
    try {
      await deps.audit.reject({
        traceId,
        tool: "query",
        sql: input.sql,
        reasonCode: validation.code,
      });
    } catch {
      logAuditFailure(deps.logger, traceId);
      return toolError("AUDIT_UNAVAILABLE", AUDIT_UNAVAILABLE_MESSAGE);
    }
    logReject(deps.logger, traceId, validation.code);
    return toolError(validation.code, validation.message);
  }

  const release = await deps.slots.acquire(policy.limits.requestDeadlineMs);
  if (release === null) {
    try {
      await deps.audit.reject({
        traceId,
        tool: "query",
        sql: input.sql,
        sqlFingerprint: validation.fingerprint,
        referencedRelations: validation.referencedRelations,
        reasonCode: "SERVER_BUSY",
      });
    } catch {
      logAuditFailure(deps.logger, traceId);
      return toolError("AUDIT_UNAVAILABLE", AUDIT_UNAVAILABLE_MESSAGE);
    }
    logReject(deps.logger, traceId, "SERVER_BUSY");
    return toolError("SERVER_BUSY", "too many requests are running; try again");
  }

  try {
    let handle: AuditHandle;
    try {
      handle = await deps.audit.start({
        traceId,
        tool: "query",
        sql: input.sql,
        sqlFingerprint: validation.fingerprint,
        referencedRelations: validation.referencedRelations,
      });
    } catch {
      logAuditFailure(deps.logger, traceId);
      return toolError("AUDIT_UNAVAILABLE", AUDIT_UNAVAILABLE_MESSAGE);
    }

    let outcome: QueryExecutionOutcome;
    try {
      outcome = await deps.execute(input.sql, effectivePolicy(policy, input.maxRows));
    } catch {
      outcome = safeFailure("INTERNAL");
    }

    if (!outcome.ok) {
      try {
        await deps.audit.fail(handle, outcome.code);
      } catch {
        logAuditFailure(deps.logger, traceId);
        return toolError("AUDIT_UNAVAILABLE", AUDIT_UNAVAILABLE_MESSAGE);
      }
      logReject(deps.logger, traceId, outcome.code);
      return toolError(outcome.code, outcome.message);
    }

    const prepared = prepareResult(outcome, validation.outputColumns, policy, deps.lookup);
    if (!prepared.ok) {
      try {
        await deps.audit.fail(handle, "INTERNAL_POLICY_MISMATCH");
      } catch {
        logAuditFailure(deps.logger, traceId);
        return toolError("AUDIT_UNAVAILABLE", AUDIT_UNAVAILABLE_MESSAGE);
      }
      deps.logger.error(
        "result dropped: policy mismatch",
        rejectFields(traceId, "INTERNAL_POLICY_MISMATCH"),
      );
      return toolError("INTERNAL_POLICY_MISMATCH", MISMATCH_MESSAGE);
    }

    const framed = frameQueryResult(prepared.result, policy.limits.maxBytes);
    const bytes = byteLength(JSON.stringify(framed));
    try {
      await deps.audit.complete(handle, {
        rowCount: framed.rowCount,
        truncated: framed.truncated,
        bytes,
        durationMs: framed.durationMs,
      });
    } catch {
      logAuditFailure(deps.logger, traceId);
      return toolError("AUDIT_UNAVAILABLE", AUDIT_UNAVAILABLE_MESSAGE);
    }
    return framed;
  } finally {
    release();
  }
}
