import type { AuditHandle, AuditWriter } from "../audit/index.js";
import type { Logger } from "../logging/index.js";
import type { CompiledPolicy } from "../policy/index.js";
import { describeTable, listTables, type ColumnMetadataMap } from "./catalog.js";
import {
  AUDIT_UNAVAILABLE_CODE,
  AUDIT_UNAVAILABLE_MESSAGE,
  byteLength,
  isToolError,
  toolError,
  type DescribeTableResult,
  type ListTablesResult,
} from "./types.js";

/** What the audited metadata tool flows need from the runtime. */
export interface MetadataDeps {
  readonly policy: CompiledPolicy;
  readonly columns: ColumnMetadataMap;
  readonly audit: AuditWriter;
  readonly logger: Logger;
  readonly newTraceId: () => string;
  /** Clock seam for tests. Default: Date.now. */
  readonly now?: () => number;
}

function clockOf(deps: MetadataDeps): number {
  return (deps.now ?? Date.now)();
}

function logAuditFailure(logger: Logger, traceId: string, tool: string): void {
  logger.error("audit write failed", { traceId, tool, reasonCode: AUDIT_UNAVAILABLE_CODE });
}

/**
 * `list_tables` with audit: one `started` record, then one `completed` record.
 * These calls run no SQL, so the records carry no SQL fields.
 * If an audit record cannot be written, the result is dropped (fail closed).
 */
export async function runListTables(
  schemaFilter: string | undefined,
  deps: MetadataDeps,
): Promise<ListTablesResult> {
  const traceId = deps.newTraceId();
  let handle: AuditHandle;
  try {
    handle = await deps.audit.start({ traceId, tool: "list_tables" });
  } catch {
    logAuditFailure(deps.logger, traceId, "list_tables");
    return toolError(AUDIT_UNAVAILABLE_CODE, AUDIT_UNAVAILABLE_MESSAGE);
  }
  const startedAt = clockOf(deps);
  const result = listTables(deps.policy, schemaFilter);
  const bytes = byteLength(JSON.stringify(result));
  try {
    await deps.audit.complete(handle, { bytes, durationMs: clockOf(deps) - startedAt });
  } catch {
    logAuditFailure(deps.logger, traceId, "list_tables");
    return toolError(AUDIT_UNAVAILABLE_CODE, AUDIT_UNAVAILABLE_MESSAGE);
  }
  return result;
}

/**
 * `describe_table` with audit. A refusal (schema or table outside the policy, or
 * missing metadata) writes one `rejected` record with the safe reason code. An
 * allowed call writes `started` and then `completed`.
 * If an audit record cannot be written, the result is dropped (fail closed).
 */
export async function runDescribeTable(
  schemaName: string,
  tableName: string,
  deps: MetadataDeps,
): Promise<DescribeTableResult> {
  const traceId = deps.newTraceId();
  const result = describeTable(deps.policy, deps.columns, schemaName, tableName);
  if (isToolError(result)) {
    try {
      await deps.audit.reject({
        traceId,
        tool: "describe_table",
        reasonCode: result.error.code,
      });
    } catch {
      logAuditFailure(deps.logger, traceId, "describe_table");
      return toolError(AUDIT_UNAVAILABLE_CODE, AUDIT_UNAVAILABLE_MESSAGE);
    }
    deps.logger.warn("request rejected", {
      traceId,
      tool: "describe_table",
      reasonCode: result.error.code,
    });
    return result;
  }
  let handle: AuditHandle;
  try {
    handle = await deps.audit.start({ traceId, tool: "describe_table" });
  } catch {
    logAuditFailure(deps.logger, traceId, "describe_table");
    return toolError(AUDIT_UNAVAILABLE_CODE, AUDIT_UNAVAILABLE_MESSAGE);
  }
  const startedAt = clockOf(deps);
  const bytes = byteLength(JSON.stringify(result));
  try {
    await deps.audit.complete(handle, { bytes, durationMs: clockOf(deps) - startedAt });
  } catch {
    logAuditFailure(deps.logger, traceId, "describe_table");
    return toolError(AUDIT_UNAVAILABLE_CODE, AUDIT_UNAVAILABLE_MESSAGE);
  }
  return result;
}
