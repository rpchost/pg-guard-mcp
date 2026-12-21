import { createHash } from "node:crypto";

const LOCATION_KEYS = new Set([
  "location",
  "stmt_location",
  "stmt_len",
  "list_start",
  "list_end",
  "rexpr_list_start",
  "rexpr_list_end",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalise the AST for the fingerprint:
 * - remove location fields and source offsets;
 * - replace literal values in A_Const with a placeholder;
 * - sort object keys.
 */
function normalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(normalize);
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);

  if (keys.length === 1 && keys[0] === "A_Const" && isRecord(obj.A_Const)) {
    const payload = obj.A_Const;
    if (payload.isnull === true) return { A_Const: { isnull: true } };
    return { A_Const: { literal: "<literal>" } };
  }

  const out: Record<string, unknown> = {};
  for (const key of keys.sort()) {
    if (LOCATION_KEYS.has(key)) continue;
    out[key] = normalize(obj[key]);
  }
  return out;
}

/** SHA-256 over the canonical JSON of the AST with literal values replaced. */
export function fingerprintStatement(stmt: unknown): string {
  const canonical = JSON.stringify(normalize(stmt));
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}
