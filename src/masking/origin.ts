import type { CompiledPolicy } from "../policy/index.js";
import type { ColumnOrigin, OutputColumn } from "../sql/validator/index.js";
import type { CatalogOriginLookup, OriginCheck, ResultFieldOrigin } from "./types.js";

function policyClass(
  policy: CompiledPolicy,
  origin: ColumnOrigin,
): "allowed" | "masked" | "denied" | undefined {
  for (const schema of policy.policy.schemas) {
    if (schema.name !== origin.schema) continue;
    for (const table of schema.tables) {
      if (table.name !== origin.table) continue;
      return table.columns.find((column) => column.name === origin.column)?.class;
    }
  }
  return undefined;
}

/**
 * Second line for masking (source plan L3). Re-reads the compiled policy for every
 * output column with a known origin and compares it with what the validator predicted.
 * Fail closed on any difference: a denied origin, an unpredicted masked origin, or a
 * vanished origin drops the whole result with INTERNAL_POLICY_MISMATCH.
 *
 * When a catalog snapshot is passed, the ids PostgreSQL reports are mapped back to
 * names and compared with the predicted origin. V8 confirmed that tables and views
 * both report ids; expressions report 0.
 */
export function checkOrigins(
  outputs: readonly OutputColumn[],
  fields: readonly ResultFieldOrigin[],
  policy: CompiledPolicy,
  lookup?: CatalogOriginLookup,
): OriginCheck {
  if (outputs.length !== fields.length) {
    return { ok: false, reason: "output column count differs from the result field count" };
  }
  for (let index = 0; index < outputs.length; index += 1) {
    const output = outputs[index];
    const field = fields[index];
    if (output === undefined || field === undefined) {
      return { ok: false, reason: `missing column metadata at position ${String(index + 1)}` };
    }
    if (output.name !== field.name) {
      return { ok: false, reason: `column name differs at position ${String(index + 1)}` };
    }
    if (output.origin === undefined) {
      if (output.masked) {
        return { ok: false, reason: "masked output has no known origin" };
      }
      // PostgreSQL says the cell comes from a real column, but the validator did not name
      // the source. This is a mismatch with or without a catalog snapshot, so it must not
      // depend on the lookup being passed.
      if (field.columnId > 0 && field.tableId > 0) {
        return {
          ok: false,
          reason: "result column comes from a column the validator did not predict",
        };
      }
      continue;
    }
    if (lookup !== undefined) {
      const actual = lookup(field.tableId, field.columnId);
      if (actual === undefined) {
        return { ok: false, reason: "result column id is not in the policy schemas" };
      }
      if (
        actual.schema !== output.origin.schema ||
        actual.table !== output.origin.table ||
        actual.column !== output.origin.column
      ) {
        return { ok: false, reason: "result column id differs from the predicted origin" };
      }
    }
    const klass = policyClass(policy, output.origin);
    if (klass === undefined) {
      return { ok: false, reason: "output origin is not in the compiled policy" };
    }
    if (klass === "denied") {
      return { ok: false, reason: "output origin is a denied column" };
    }
    if ((klass === "masked") !== output.masked) {
      return { ok: false, reason: "masking prediction differs from the compiled policy" };
    }
    if (output.masked) {
      if (output.mask === undefined) {
        return { ok: false, reason: "masked output has no mask rule" };
      }
      // 0 means PostgreSQL did not report a plain column source for this cell.
      if (field.columnId <= 0 || field.tableId <= 0) {
        return { ok: false, reason: "masked value does not come from a plain table column" };
      }
    }
  }
  return { ok: true };
}
