/** Audit record shape (source plan section 8). Result data and secrets are never part of it. */

export type AuditPhase = "started" | "completed" | "error" | "rejected" | "checkpoint";

export type AuditDecision = "allow" | "reject";

export const AUDIT_PHASES: readonly AuditPhase[] = Object.freeze([
  "started",
  "completed",
  "error",
  "rejected",
  "checkpoint",
]);

export interface AuditRecord {
  /** Monotonic per instance. Starts at 1 in a new file. */
  readonly seq: number;
  readonly instanceId: string;
  /** Record id. UUID v4, because Node has no v7 generator in this version. */
  readonly id: string;
  /** ISO 8601 time. */
  readonly ts: string;
  readonly phase: AuditPhase;
  readonly decision?: AuditDecision;
  readonly traceId?: string;
  readonly tool?: string;
  /** Full SQL text when `audit.sqlText` is `full`. Never present in `hash-only` mode. */
  readonly sqlText?: string;
  /** SHA-256 of the raw SQL text; always present on `query` request records. */
  readonly sqlSha256?: string;
  /** Length of the raw SQL text in UTF-16 units. */
  readonly sqlLength?: number;
  readonly sqlFingerprint?: string;
  readonly reasonCode?: string;
  readonly referencedRelations?: readonly string[];
  readonly rowCount?: number;
  readonly truncated?: boolean;
  readonly bytes?: number;
  readonly durationMs?: number;
  readonly serverVersion?: string;
  /** Checkpoint only: number of request records before this record. */
  readonly recordCount?: number;
  /** Checkpoint only: MAC of the record before this one. */
  readonly lastMac?: string;
  readonly prevMac: string;
  readonly mac: string;
}
