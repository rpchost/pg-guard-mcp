import { quoteIdentifier, type CompiledPolicy } from "../policy/index.js";
import { mapDatabaseError, safeFailure } from "./errors.js";
import { PgSessionFactory } from "./pg-session.js";
import type {
  DbSession,
  DbSessionFactory,
  QueryExecutionFailure,
  QueryExecutionOutcome,
} from "./types.js";

/** Extra protocol bytes allowed above policy.maxBytes (headers, command tags). */
export const BYTE_OVERHEAD = 16_384;

export interface ExecutorDeps {
  readonly factory?: DbSessionFactory;
  readonly now?: () => number;
}

class DeadlineError extends Error {
  constructor() {
    super("deadline");
    this.name = "DeadlineError";
  }
}

class ByteLimitError extends Error {
  constructor() {
    super("byte limit");
    this.name = "ByteLimitError";
  }
}

function failure(code: QueryExecutionFailure["code"]): QueryExecutionFailure {
  return safeFailure(code);
}

/** Fixed search path from the compiled policy: pg_catalog first, the default schema, then pg_temp. */
function fixedSearchPath(policy: CompiledPolicy): string {
  return policy.policy.searchPath.map(quoteIdentifier).join(", ");
}

/**
 * Run one already-validated SELECT in a fresh read-only session.
 * Order: connect, BEGIN READ ONLY, fixed SET LOCAL values, fetch at most maxRows + 1,
 * always ROLLBACK, then close. A Node deadline destroys the socket.
 */
export async function executeQuery(
  sql: string,
  policy: CompiledPolicy,
  password: string | undefined,
  deps: ExecutorDeps = {},
): Promise<QueryExecutionOutcome> {
  const factory = deps.factory ?? new PgSessionFactory();
  const now = deps.now ?? Date.now;
  const started = now();
  const limits = policy.limits;
  const session: DbSession = factory.create(
    {
      host: policy.database.host,
      port: policy.database.port,
      database: policy.database.database,
      user: policy.database.user,
      ssl: policy.database.ssl,
    },
    password,
  );

  let bytesReceived = 0;
  const state: { stopCode?: QueryExecutionFailure["code"]; deadlineHit: boolean } = {
    deadlineHit: false,
  };
  const timer: { id?: ReturnType<typeof setTimeout> } = {};
  const stop: { reject?: (error: unknown) => void } = {};

  const deadline = new Promise<never>((_, reject) => {
    timer.id = setTimeout(() => {
      state.deadlineHit = true;
      session.destroy();
      reject(new DeadlineError());
    }, limits.requestDeadlineMs);
  });

  // A destroyed socket does not settle a pending cursor read, so the byte limit needs its own
  // rejection to stop the request at once instead of waiting for the Node deadline.
  const byteLimit = new Promise<never>((_, reject) => {
    stop.reject = reject;
  });
  void byteLimit.catch(() => {
    // The race below reports this error. This handler only prevents an unhandled rejection.
  });

  try {
    // Connect inside the raced function, so the Node deadline also bounds a hanging connect.
    const fetch = async (): Promise<{
      rows: readonly (readonly (string | null)[])[];
      columns: readonly string[];
      fields: readonly {
        readonly name: string;
        readonly tableId: number;
        readonly columnId: number;
      }[];
    }> => {
      await session.connect();
      session.onBytesReceived((totalBytes) => {
        bytesReceived = totalBytes;
        if (state.stopCode === undefined && totalBytes > limits.maxBytes + BYTE_OVERHEAD) {
          state.stopCode = "RESULT_TOO_LARGE";
          session.destroy();
          stop.reject?.(new ByteLimitError());
        }
      });
      await session.execute("BEGIN READ ONLY");
      // The validator resolves unqualified names as pg_catalog first, then the default schema.
      // Pin the same order here; do not depend on the role's search_path setting.
      await session.execute(`SET LOCAL search_path = ${fixedSearchPath(policy)}`);
      await session.execute(`SET LOCAL statement_timeout = ${String(limits.statementTimeoutMs)}`);
      await session.execute(`SET LOCAL lock_timeout = ${String(limits.statementTimeoutMs)}`);
      await session.execute(
        `SET LOCAL idle_in_transaction_session_timeout = ${String(limits.requestDeadlineMs)}`,
      );
      const batch = await session.fetchRows(sql, limits.maxRows + 1);
      if (state.stopCode !== undefined) throw new ByteLimitError();
      return batch;
    };

    const batch = await Promise.race([fetch(), deadline, byteLimit]);

    const truncated = batch.rows.length > limits.maxRows;
    const rows = (truncated ? batch.rows.slice(0, limits.maxRows) : batch.rows).map((row) => [
      ...row,
    ]);
    return {
      ok: true,
      columns: [...batch.columns],
      fields: batch.fields.map((field) => ({ ...field })),
      rows,
      rowCount: rows.length,
      truncated,
      bytesReceived,
      durationMs: now() - started,
    };
  } catch (error) {
    if (state.stopCode !== undefined) return failure(state.stopCode);
    if (state.deadlineHit || error instanceof DeadlineError) return failure("QUERY_TIMEOUT");
    return mapDatabaseError(error);
  } finally {
    clearTimeout(timer.id);
    try {
      await session.rollback();
    } catch {
      // The session may already be destroyed. Cleanup must not change the decision.
    }
    try {
      await session.close();
    } catch {
      // Closing a destroyed socket can throw. Cleanup must not change the decision.
    }
  }
}
