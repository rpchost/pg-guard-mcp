import type { QueryExecutionFailure, SafeErrorCode } from "./types.js";

/** Fixed safe messages. Never build these from database text or SQL. */
const SAFE_MESSAGES: Readonly<Record<SafeErrorCode, string>> = Object.freeze({
  QUERY_TIMEOUT: "the query did not finish in time",
  PERMISSION_DENIED: "the database refused this request",
  INVALID_QUERY: "the database rejected this query",
  RESULT_TOO_LARGE: "the result is larger than the allowed limit",
  DATABASE_UNAVAILABLE: "the database is not available",
  INTERNAL: "the request failed safely",
});

export function safeFailure(code: SafeErrorCode): QueryExecutionFailure {
  return { ok: false, code, message: SAFE_MESSAGES[code] };
}

/** SQLSTATE of a driver error, if it has one. Safe to log; the error text is not. */
export function sqlStateOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Map a driver or connection error to a safe code by SQLSTATE class (source plan L2).
 * PostgreSQL error text can echo data values, so it is never returned to the caller.
 */
export function mapDatabaseError(error: unknown): QueryExecutionFailure {
  const state = sqlStateOf(error);
  if (state === "57014") return safeFailure("QUERY_TIMEOUT");
  if (state === "42501") return safeFailure("PERMISSION_DENIED");
  if (state?.startsWith("28")) return safeFailure("PERMISSION_DENIED");
  if (state?.startsWith("08")) return safeFailure("DATABASE_UNAVAILABLE");
  if (state?.startsWith("22")) return safeFailure("INVALID_QUERY");
  if (state?.startsWith("42")) return safeFailure("INVALID_QUERY");
  if (state === "3D000" || state === "3F000") return safeFailure("INVALID_QUERY");
  if (
    state === "ECONNREFUSED" ||
    state === "ECONNRESET" ||
    state === "ETIMEDOUT" ||
    state === "ENOTFOUND" ||
    state === "EHOSTUNREACH"
  ) {
    return safeFailure("DATABASE_UNAVAILABLE");
  }
  return safeFailure("INTERNAL");
}
