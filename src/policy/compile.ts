import type { ColumnConfig, Config, MaskedColumnConfig } from "../config/index.js";
import { deepFreeze } from "./freeze.js";
import { BUILTIN_ALLOWED_FUNCTIONS } from "./functions.js";

export type ColumnClass = "allowed" | "masked" | "denied";

export type MaskRule =
  | { readonly kind: "redact" }
  | {
      readonly kind: "partial";
      readonly keepFirst: number;
      readonly keepLast: number;
      readonly keepDomain: boolean;
    }
  | { readonly kind: "null" };

export type CompiledColumn =
  | { readonly name: string; readonly class: "allowed" }
  | { readonly name: string; readonly class: "denied" }
  | { readonly name: string; readonly class: "masked"; readonly mask: MaskRule };

export interface CompiledTable {
  readonly schema: string;
  readonly name: string;
  readonly description?: string;
  readonly columns: readonly CompiledColumn[];
  /** Columns that can be returned: allowed plus masked. Denied columns are never granted. */
  readonly readableColumns: readonly string[];
}

export interface CompiledSchema {
  readonly name: string;
  readonly tables: readonly CompiledTable[];
}

export interface CompiledLimits {
  readonly maxRows: number;
  readonly maxBytes: number;
  readonly maxCellChars: number;
  readonly statementTimeoutMs: number;
  readonly requestDeadlineMs: number;
  readonly maxQueryChars: number;
  readonly maxConcurrent: number;
}

export interface CompiledPolicy {
  readonly configVersion: 1;
  readonly database: {
    readonly host: string;
    readonly port: number;
    readonly database: string;
    readonly user: string;
    readonly ssl: "verify-full" | "insecure";
  };
  readonly limits: CompiledLimits;
  readonly policy: {
    readonly defaultSchema: string;
    readonly searchPath: readonly string[];
    readonly schemas: readonly CompiledSchema[];
    readonly extraAllowedFunctions: readonly string[];
    /** Built-in allowlist plus extraAllowedFunctions. The validator uses this list. */
    readonly allowedFunctions: readonly string[];
  };
  readonly audit: {
    readonly path: string;
    readonly sqlText: "full" | "hash-only";
    readonly failurePolicy: "fail-closed";
    readonly checkpointEvery: number;
  };
}

export class PolicyCompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyCompileError";
  }
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function toMaskRule(column: MaskedColumnConfig): MaskRule {
  if (column.mask === "partial") {
    return {
      kind: "partial",
      keepFirst: column.keepFirst ?? 0,
      keepLast: column.keepLast ?? 0,
      keepDomain: column.keepDomain ?? false,
    };
  }
  if (column.mask === "null") return { kind: "null" };
  return { kind: "redact" };
}

function compileColumn(name: string, column: ColumnConfig): CompiledColumn {
  if (column.class === "allowed") return { name, class: "allowed" };
  if (column.class === "denied") return { name, class: "denied" };
  return { name, class: "masked", mask: toMaskRule(column) };
}

/**
 * Builder (GoF) for the one compiled policy object (source plan section 9.2).
 * Both the validator data and the generated grants come from this object.
 * The result is deeply frozen and sorted, so output does not depend on config key order.
 */
export function compilePolicy(config: Config): CompiledPolicy {
  if (Object.keys(config.policy.schemas).length === 0) {
    throw new PolicyCompileError("policy is empty");
  }

  const schemas: CompiledSchema[] = Object.entries(config.policy.schemas)
    .sort(([a], [b]) => compareText(a, b))
    .map(([schemaName, schemaConfig]) => {
      const tables: CompiledTable[] = Object.entries(schemaConfig.tables)
        .sort(([a], [b]) => compareText(a, b))
        .map(([tableName, tableConfig]) => {
          const columns = Object.entries(tableConfig.columns)
            .sort(([a], [b]) => compareText(a, b))
            .map(([columnName, column]) => compileColumn(columnName, column));
          const readableColumns = columns
            .filter((column) => column.class !== "denied")
            .map((column) => column.name);
          if (readableColumns.length === 0) {
            throw new PolicyCompileError(
              `table has no readable columns: ${schemaName}.${tableName}`,
            );
          }
          const base = { schema: schemaName, name: tableName, columns, readableColumns };
          return tableConfig.description !== undefined
            ? { ...base, description: tableConfig.description }
            : base;
        });
      if (tables.length === 0) {
        throw new PolicyCompileError(`schema has no tables: ${schemaName}`);
      }
      return { name: schemaName, tables };
    });

  const extraAllowedFunctions = [...new Set(config.policy.extraAllowedFunctions)].sort(compareText);
  const allowedFunctions = [
    ...new Set([...BUILTIN_ALLOWED_FUNCTIONS, ...extraAllowedFunctions]),
  ].sort(compareText);

  const policy: CompiledPolicy = {
    configVersion: 1,
    database: {
      host: config.database.host,
      port: config.database.port,
      database: config.database.database,
      user: config.database.user,
      ssl: config.database.ssl,
    },
    limits: {
      maxRows: config.limits.maxRows,
      maxBytes: config.limits.maxBytes,
      maxCellChars: config.limits.maxCellChars,
      statementTimeoutMs: config.limits.statementTimeoutMs,
      requestDeadlineMs: config.limits.requestDeadlineMs,
      maxQueryChars: config.limits.maxQueryChars,
      maxConcurrent: config.limits.maxConcurrent,
    },
    policy: {
      defaultSchema: config.policy.defaultSchema,
      searchPath: ["pg_catalog", config.policy.defaultSchema, "pg_temp"],
      schemas,
      extraAllowedFunctions,
      allowedFunctions,
    },
    audit: {
      path: config.audit.path,
      sqlText: config.audit.sqlText,
      failurePolicy: config.audit.auditFailurePolicy,
      checkpointEvery: config.audit.checkpointEvery,
    },
  };

  return deepFreeze(policy);
}
