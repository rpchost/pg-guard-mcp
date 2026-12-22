import type { AuditRecord } from "./types.js";

/** Counts for `audit summary` (source plan section 8). No SQL text or data is included. */
export interface AuditSummary {
  readonly total: number;
  readonly started: number;
  readonly completed: number;
  readonly error: number;
  readonly rejected: number;
  readonly checkpoint: number;
  readonly byReasonCode: Readonly<Record<string, number>>;
}

const UNKNOWN_REASON = "(none)";

export function summarizeAudit(records: readonly AuditRecord[]): AuditSummary {
  const counts = {
    started: 0,
    completed: 0,
    error: 0,
    rejected: 0,
    checkpoint: 0,
  };
  const reasons: Record<string, number> = {};
  for (const record of records) {
    counts[record.phase] += 1;
    if (record.phase === "rejected" || record.phase === "error") {
      const code = record.reasonCode ?? UNKNOWN_REASON;
      reasons[code] = (reasons[code] ?? 0) + 1;
    }
  }
  const byReasonCode: Record<string, number> = {};
  for (const code of Object.keys(reasons).sort()) {
    byReasonCode[code] = reasons[code] ?? 0;
  }
  return {
    total: records.length,
    ...counts,
    byReasonCode,
  };
}

export function formatAuditSummary(summary: AuditSummary): string {
  const lines = [
    `Records: ${String(summary.total)}`,
    `Phases: started=${String(summary.started)} completed=${String(summary.completed)} error=${String(summary.error)} rejected=${String(summary.rejected)} checkpoint=${String(summary.checkpoint)}`,
  ];
  const codes = Object.keys(summary.byReasonCode);
  if (codes.length === 0) {
    lines.push("Reason codes: (none)");
  } else {
    lines.push("Reason codes:");
    for (const code of codes) {
      lines.push(`  ${code}: ${String(summary.byReasonCode[code] ?? 0)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
