import type { CompiledPolicy } from "../policy/index.js";
import { sanitizeCell } from "../sanitize/index.js";
import type { OutputColumn } from "../sql/validator/index.js";
import { checkOrigins } from "./origin.js";
import { strategyFor, type MaskStrategy } from "./strategies.js";
import {
  INTERNAL_POLICY_MISMATCH,
  type CatalogOriginLookup,
  type MaskedResult,
  type ResultInput,
  type ResultPreparation,
} from "./types.js";

function mismatch(message: string): ResultPreparation {
  return { ok: false, code: INTERNAL_POLICY_MISMATCH, message };
}

/**
 * Turn an executed result into a safe result (source plan L3):
 * check origins, mask by origin, clean and truncate every cell.
 * Any inconsistency between the result and the validator output is a mismatch.
 */
export function prepareResult(
  input: ResultInput,
  outputs: readonly OutputColumn[],
  policy: CompiledPolicy,
  lookup?: CatalogOriginLookup,
): ResultPreparation {
  const origins = checkOrigins(outputs, input.fields, policy, lookup);
  if (!origins.ok) return mismatch(origins.reason);
  if (input.columns.length !== outputs.length) {
    return mismatch("result columns differ from the validator output");
  }

  const strategies: (MaskStrategy | undefined)[] = outputs.map((output) => {
    if (!output.masked || output.mask === undefined) return undefined;
    return strategyFor(output.mask);
  });
  const maxChars = policy.limits.maxCellChars;
  const columns = input.columns.map((name) => sanitizeCell(name, maxChars) ?? "");
  const rows: (string | null)[][] = [];
  let maskedColumnCount = 0;

  for (const output of outputs) {
    if (output.masked) maskedColumnCount += 1;
  }

  for (const row of input.rows) {
    if (row.length !== outputs.length) {
      return mismatch("result row width differs from the validator output");
    }
    const maskedRow: (string | null)[] = [];
    for (let index = 0; index < row.length; index += 1) {
      const cell = row[index] ?? null;
      const strategy = strategies[index];
      const masked = strategy === undefined ? cell : strategy.mask(cell);
      maskedRow.push(sanitizeCell(masked, maxChars));
    }
    rows.push(maskedRow);
  }

  const result: MaskedResult = {
    columns,
    rows,
    rowCount: input.rowCount,
    truncated: input.truncated,
    durationMs: input.durationMs,
    bytesReceived: input.bytesReceived,
    maskedColumnCount,
  };
  return { ok: true, result };
}
