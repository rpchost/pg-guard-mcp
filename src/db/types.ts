/** Safe error codes returned to callers. Database error text is never passed through. */
export type SafeErrorCode =
  | "QUERY_TIMEOUT"
  | "PERMISSION_DENIED"
  | "INVALID_QUERY"
  | "RESULT_TOO_LARGE"
  | "DATABASE_UNAVAILABLE"
  | "INTERNAL";

/** Connection settings for one database request. The password is passed separately. */
export interface DbConnectionSettings {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly ssl: "verify-full" | "insecure";
}

/**
 * Origin metadata for one result column. PostgreSQL reports 0 when the column
 * does not come from a plain table column (expressions, literals).
 */
export interface ResultField {
  readonly name: string;
  readonly tableId: number;
  readonly columnId: number;
}

/** One fetched batch, as raw text cells (never parsed by the driver). */
export interface FetchedRows {
  readonly rows: readonly (readonly (string | null)[])[];
  readonly columns: readonly string[];
  readonly fields: readonly ResultField[];
}

/** One database session for exactly one request. Implementations must not reuse sessions. */
export interface DbSession {
  connect(): Promise<void>;
  execute(sql: string): Promise<void>;
  fetchRows(sql: string, maxRows: number): Promise<FetchedRows>;
  rollback(): Promise<void>;
  close(): Promise<void>;
  /** Destroy the socket. The database stops the query when it sees the disconnect. */
  destroy(): void;
  /** Report total bytes received on the socket, including protocol overhead. */
  onBytesReceived(listener: (totalBytes: number) => void): void;
}

export interface DbSessionFactory {
  create(settings: DbConnectionSettings, password: string | undefined): DbSession;
}

/** One fixed metadata query result. Startup self-checks use this path, never user SQL. */
export interface MetadataQueryResult {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
}

/** Fixed-query client for startup self-checks (source plan 9.3). Separate from the query path. */
export interface MetadataClient {
  query(sql: string, params?: readonly unknown[]): Promise<MetadataQueryResult>;
}

export interface QueryExecutionSuccess {
  readonly ok: true;
  readonly columns: readonly string[];
  readonly fields: readonly ResultField[];
  readonly rows: readonly (readonly (string | null)[])[];
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly bytesReceived: number;
  readonly durationMs: number;
}

export interface QueryExecutionFailure {
  readonly ok: false;
  readonly code: SafeErrorCode;
  readonly message: string;
}

export type QueryExecutionOutcome = QueryExecutionSuccess | QueryExecutionFailure;
