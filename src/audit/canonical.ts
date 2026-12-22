/**
 * Canonical JSON for the audit chain (source plan section 8).
 * The same record must give the same bytes on every verify, so keys are sorted and
 * the output has no whitespace. Pure: no I/O.
 */

export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export class CanonicalJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalJsonError";
  }
}

export function canonicalJson(value: JsonValue): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new CanonicalJsonError("non-finite number");
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item: JsonValue) => canonicalJson(item)).join(",")}]`;
      }
      const record = value as { readonly [key: string]: JsonValue };
      const parts = Object.keys(record)
        .sort()
        .map((key) => {
          const item = record[key];
          if (item === undefined) throw new CanonicalJsonError(`undefined value for ${key}`);
          return `${JSON.stringify(key)}:${canonicalJson(item)}`;
        });
      return `{${parts.join(",")}}`;
    }
    default:
      throw new CanonicalJsonError(`unsupported value type: ${typeof value}`);
  }
}
