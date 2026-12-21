import type { MaskRule } from "../../policy/index.js";

/** Stable reason codes returned to callers and recorded in the audit log. */
export type ReasonCode =
  | "MULTI_STATEMENT"
  | "NOT_SELECT"
  | "STAR_NOT_ALLOWED"
  | "RELATION_NOT_ALLOWED"
  | "COLUMN_DENIED"
  | "MASKED_COLUMN_MISUSE"
  | "WHOLE_ROW_REFERENCE"
  | "FUNCTION_NOT_ALLOWED"
  | "TYPE_NOT_ALLOWED"
  | "OPERATOR_NOT_ALLOWED"
  | "INTO_CLAUSE"
  | "LOCKING_CLAUSE"
  | "COMPLEXITY_LIMIT"
  | "PARSE_ERROR"
  | "UNKNOWN_NODE"
  | "EMPTY_QUERY"
  | "QUERY_TOO_LONG"
  | "NUL_BYTE"
  | "INVALID_UNICODE"
  | "PARAM_NOT_ALLOWED"
  | "TABLESAMPLE_NOT_ALLOWED"
  | "RECURSIVE_CTE_NOT_ALLOWED"
  | "DISTINCT_ON_NOT_ALLOWED"
  | "GROUPING_NOT_ALLOWED"
  | "WINDOW_NOT_ALLOWED"
  | "ALIAS_NOT_ALLOWED";

export const REASON_CODES: readonly ReasonCode[] = Object.freeze([
  "MULTI_STATEMENT",
  "NOT_SELECT",
  "STAR_NOT_ALLOWED",
  "RELATION_NOT_ALLOWED",
  "COLUMN_DENIED",
  "MASKED_COLUMN_MISUSE",
  "WHOLE_ROW_REFERENCE",
  "FUNCTION_NOT_ALLOWED",
  "TYPE_NOT_ALLOWED",
  "OPERATOR_NOT_ALLOWED",
  "INTO_CLAUSE",
  "LOCKING_CLAUSE",
  "COMPLEXITY_LIMIT",
  "PARSE_ERROR",
  "UNKNOWN_NODE",
  "EMPTY_QUERY",
  "QUERY_TOO_LONG",
  "NUL_BYTE",
  "INVALID_UNICODE",
  "PARAM_NOT_ALLOWED",
  "TABLESAMPLE_NOT_ALLOWED",
  "RECURSIVE_CTE_NOT_ALLOWED",
  "DISTINCT_ON_NOT_ALLOWED",
  "GROUPING_NOT_ALLOWED",
  "WINDOW_NOT_ALLOWED",
  "ALIAS_NOT_ALLOWED",
]);

export interface ColumnOrigin {
  readonly schema: string;
  readonly table: string;
  readonly column: string;
}

export interface OutputColumn {
  readonly name: string;
  readonly masked: boolean;
  readonly origin?: ColumnOrigin;
  readonly mask?: MaskRule;
}

export interface ValidationSuccess {
  readonly ok: true;
  readonly referencedRelations: readonly string[];
  readonly referencedColumns: readonly string[];
  readonly outputColumns: readonly OutputColumn[];
  readonly fingerprint: string;
}

export interface ValidationFailure {
  readonly ok: false;
  readonly code: ReasonCode;
  readonly message: string;
}

export type ValidationResult = ValidationSuccess | ValidationFailure;
