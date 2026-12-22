import { z } from "zod";

/**
 * Strict config schema (source plan section 9.2).
 * Unknown keys are errors everywhere. No `${VAR}` interpolation exists.
 * Defaults follow PLAN.md open question Q4/Q5 and the source plan.
 */

const RESERVED_IDENTIFIERS = new Set(["__proto__", "constructor", "prototype"]);
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export const SYSTEM_COLUMNS: ReadonlySet<string> = new Set([
  "ctid",
  "xmin",
  "xmax",
  "cmin",
  "cmax",
  "tableoid",
]);

export const FORBIDDEN_FUNCTION_PREFIXES: readonly string[] = Object.freeze([
  "pg_",
  "lo_",
  "dblink",
  "txid_",
  "xpath",
]);

export const FORBIDDEN_FUNCTION_NAMES: ReadonlySet<string> = new Set([
  "set_config",
  "current_setting",
  "nextval",
  "setval",
  "currval",
  "query_to_xml",
  "cursor_to_xml",
  "ts_stat",
  "repeat",
  "lpad",
  "rpad",
  "space",
  "array_fill",
  "generate_series",
  "generate_subscripts",
]);

/** True when a function name is excluded by source plan rule 8. */
export function isForbiddenFunctionName(name: string): boolean {
  const lower = name.toLowerCase();
  if (FORBIDDEN_FUNCTION_NAMES.has(lower)) return true;
  if (lower.includes("_to_xml")) return true;
  return FORBIDDEN_FUNCTION_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function addIssue(ctx: z.RefinementCtx, path: PropertyKey[], message: string): void {
  ctx.addIssue({ code: "custom", path, message });
}

function identifierSchema(
  label: string,
  options: {
    readonly forbidPgPrefix?: boolean;
    readonly forbidSystemColumn?: boolean;
    readonly forbidInformationSchema?: boolean;
  } = {},
): z.ZodString {
  return z
    .string()
    .regex(
      IDENTIFIER_PATTERN,
      `${label} must be a simple SQL identifier (1-63 chars, letters, digits, _ or $)`,
    )
    .superRefine((value, ctx) => {
      if (RESERVED_IDENTIFIERS.has(value)) {
        addIssue(ctx, [], `${label} uses a reserved name: ${value}`);
        return;
      }
      const lower = value.toLowerCase();
      if (options.forbidPgPrefix === true && lower.startsWith("pg_")) {
        addIssue(ctx, [], `${label} must not start with "pg_": ${value}`);
      }
      if (options.forbidSystemColumn === true && SYSTEM_COLUMNS.has(lower)) {
        addIssue(ctx, [], `${label} is a system column name and cannot be listed: ${value}`);
      }
      if (options.forbidInformationSchema === true && lower === "information_schema") {
        addIssue(ctx, [], `${label} must not be information_schema`);
      }
    });
}

function relationSchema(label: string): z.ZodString {
  return identifierSchema(label, { forbidPgPrefix: true });
}

function functionNameSchema(): z.ZodString {
  return identifierSchema("function name", { forbidPgPrefix: true }).superRefine((value, ctx) => {
    if (isForbiddenFunctionName(value)) {
      addIssue(ctx, [], `function is excluded by the policy rules: ${value}`);
    }
  });
}

function envNameSchema(label: string): z.ZodString {
  return z.string().regex(ENV_NAME_PATTERN, `${label} must be a valid environment variable name`);
}

const MASK_KEEP_KEYS = ["keepFirst", "keepLast", "keepDomain"] as const;

const allowedColumnSchema = z.strictObject({
  class: z.literal("allowed"),
});

const deniedColumnSchema = z.strictObject({
  class: z.literal("denied"),
});

const maskedColumnSchema = z
  .strictObject({
    class: z.literal("masked"),
    mask: z.enum(["redact", "partial", "null"]).default("redact"),
    keepFirst: z.number().int().min(0).max(1000).optional(),
    keepLast: z.number().int().min(0).max(1000).optional(),
    keepDomain: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.mask !== "partial") {
      for (const key of MASK_KEEP_KEYS) {
        if (value[key] !== undefined) {
          addIssue(ctx, [key], `${key} is only allowed with mask: partial`);
        }
      }
      return;
    }
    const keepFirst = value.keepFirst ?? 0;
    const keepLast = value.keepLast ?? 0;
    const keepDomain = value.keepDomain ?? false;
    if (keepFirst > 0 && keepLast > 0) {
      addIssue(ctx, [], "partial mask must not set both keepFirst and keepLast");
    }
    // keepDomain hides the whole local part, so a kept prefix or suffix would be ignored.
    // Refuse the combination instead of silently dropping it.
    if (keepDomain && (keepFirst > 0 || keepLast > 0)) {
      addIssue(ctx, [], "partial mask with keepDomain must not set keepFirst or keepLast");
    }
    if (keepFirst === 0 && keepLast === 0 && !keepDomain) {
      addIssue(ctx, [], "partial mask needs keepFirst, keepLast or keepDomain");
    }
  });

const columnSchema = z.union([allowedColumnSchema, deniedColumnSchema, maskedColumnSchema]);

const tableSchema = z
  .strictObject({
    description: z.string().max(500).optional(),
    columns: z.record(identifierSchema("column name", { forbidSystemColumn: true }), columnSchema),
  })
  .superRefine((value, ctx) => {
    const names = Object.keys(value.columns);
    if (names.length === 0) {
      addIssue(ctx, ["columns"], "table needs at least one column");
      return;
    }
    const hasReadable = names.some((name) => value.columns[name]?.class !== "denied");
    if (!hasReadable) {
      addIssue(ctx, ["columns"], "table needs at least one allowed or masked column");
    }
  });

const schemaPolicySchema = z
  .strictObject({
    tables: z.record(relationSchema("table name"), tableSchema),
  })
  .superRefine((value, ctx) => {
    if (Object.keys(value.tables).length === 0) {
      addIssue(ctx, ["tables"], "schema needs at least one table");
    }
  });

const policySchema = z
  .strictObject({
    defaultSchema: identifierSchema("defaultSchema", {
      forbidPgPrefix: true,
      forbidInformationSchema: true,
    }),
    schemas: z.record(
      identifierSchema("schema name", { forbidPgPrefix: true, forbidInformationSchema: true }),
      schemaPolicySchema,
    ),
    extraAllowedFunctions: z.array(functionNameSchema()).max(200).default([]),
  })
  .superRefine((value, ctx) => {
    if (Object.keys(value.schemas).length === 0) {
      addIssue(ctx, ["schemas"], "policy is empty: list at least one schema and table");
      return;
    }
    if (!Object.hasOwn(value.schemas, value.defaultSchema)) {
      addIssue(ctx, ["defaultSchema"], "defaultSchema must be listed under policy.schemas");
    }
  });

const databaseSchema = z
  .strictObject({
    host: z.string().min(1).max(255),
    port: z.number().int().min(1).max(65535).default(5432),
    database: identifierSchema("database name"),
    user: identifierSchema("database user", { forbidPgPrefix: true }),
    passwordEnv: envNameSchema("passwordEnv").optional(),
    passwordFile: z.string().min(1).max(4096).optional(),
    ssl: z.enum(["verify-full", "insecure"]).default("verify-full"),
  })
  .superRefine((value, ctx) => {
    if (value.passwordEnv !== undefined && value.passwordFile !== undefined) {
      addIssue(ctx, ["passwordEnv"], "use passwordEnv or passwordFile, not both");
    }
  });

const limitsSchema = z
  .strictObject({
    maxRows: z.number().int().min(1).max(10_000).default(100),
    maxBytes: z
      .number()
      .int()
      .min(1024)
      .max(16 * 1024 * 1024)
      .default(65_536),
    maxCellChars: z.number().int().min(1).max(100_000).default(500),
    statementTimeoutMs: z.number().int().min(1).max(600_000).default(5000),
    requestDeadlineMs: z.number().int().min(1).max(600_000).default(10_000),
    maxQueryChars: z.number().int().min(64).max(1_048_576).default(8192),
    maxConcurrent: z.number().int().min(1).max(64).default(4),
  })
  .superRefine((value, ctx) => {
    if (value.requestDeadlineMs < value.statementTimeoutMs) {
      addIssue(
        ctx,
        ["requestDeadlineMs"],
        "requestDeadlineMs must be greater than or equal to statementTimeoutMs",
      );
    }
  });

const DEFAULT_LIMITS = {
  maxRows: 100,
  maxBytes: 65_536,
  maxCellChars: 500,
  statementTimeoutMs: 5000,
  requestDeadlineMs: 10_000,
  maxQueryChars: 8192,
  maxConcurrent: 4,
};

const auditSchema = z
  .strictObject({
    path: z.string().min(1).max(4096),
    sqlText: z.enum(["full", "hash-only"]).default("full"),
    keyEnv: envNameSchema("keyEnv").optional(),
    keyFile: z.string().min(1).max(4096).optional(),
    auditFailurePolicy: z.literal("fail-closed").default("fail-closed"),
    checkpointEvery: z.number().int().min(1).max(1_000_000).default(100),
  })
  .superRefine((value, ctx) => {
    if (value.keyEnv !== undefined && value.keyFile !== undefined) {
      addIssue(ctx, ["keyEnv"], "use keyEnv or keyFile, not both");
    }
  });

export const configSchema = z.strictObject({
  version: z.literal(1),
  database: databaseSchema,
  limits: limitsSchema.default(DEFAULT_LIMITS),
  policy: policySchema,
  audit: auditSchema,
});

export type Config = z.infer<typeof configSchema>;
export type ColumnConfig = z.infer<typeof columnSchema>;
export type MaskedColumnConfig = z.infer<typeof maskedColumnSchema>;

/** Format Zod issues as short lines with paths. Never includes secret values. */
export function formatIssues(error: z.ZodError): string[] {
  return error.issues.slice(0, 25).map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}
