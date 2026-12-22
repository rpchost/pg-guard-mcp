import { SYSTEM_COLUMNS } from "../../config/index.js";
import type { CompiledPolicy, CompiledTable, MaskRule } from "../../policy/index.js";
import {
  ALLOWED_OPERATORS,
  ALLOWED_TYPES,
  COMPARISON_OPERATORS,
  LIKE_OPERATORS,
} from "./allowlists.js";
import { RejectError, reject } from "./errors.js";
import { fingerprintStatement } from "./fingerprint.js";
import { DEFAULT_WINDOW_FRAME_OPTIONS, VALIDATOR_LIMITS } from "./limits.js";
import { parseSqlAst } from "./parser.js";
import type {
  ColumnOrigin,
  OutputColumn,
  ReasonCode,
  ValidationFailure,
  ValidationResult,
} from "./types.js";

type JsonObject = Record<string, unknown>;

interface WrappedNode {
  readonly type: string;
  readonly payload: JsonObject;
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function wrapOf(value: unknown): WrappedNode | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1) return undefined;
  const type = keys[0];
  if (type === undefined) return undefined;
  const payload = value[type];
  if (!isRecord(payload)) return undefined;
  return { type, payload };
}

const SELECT_FIELDS = [
  "distinctClause",
  "intoClause",
  "targetList",
  "fromClause",
  "whereClause",
  "groupClause",
  "groupDistinct",
  "havingClause",
  "windowClause",
  "valuesLists",
  "sortClause",
  "limitOffset",
  "limitCount",
  "lockingClause",
  "withClause",
  "op",
  "all",
  "larg",
  "rarg",
  "limitOption",
];

const JOIN_TYPES = new Set(["JOIN_INNER", "JOIN_LEFT", "JOIN_RIGHT", "JOIN_FULL"]);
const SET_OP_TYPES = new Set(["SETOP_NONE", "SETOP_UNION", "SETOP_INTERSECT", "SETOP_EXCEPT"]);
const SORT_DIRECTIONS = new Set(["SORTBY_DEFAULT", "SORTBY_ASC", "SORTBY_DESC"]);
const SORT_NULLS = new Set(["SORTBY_NULLS_DEFAULT", "SORTBY_NULLS_FIRST", "SORTBY_NULLS_LAST"]);
const BOOL_OPS = new Set(["AND_EXPR", "OR_EXPR", "NOT_EXPR"]);
const BOOL_TESTS = new Set([
  "IS_TRUE",
  "IS_NOT_TRUE",
  "IS_FALSE",
  "IS_NOT_FALSE",
  "IS_UNKNOWN",
  "IS_NOT_UNKNOWN",
]);
const NULL_TESTS = new Set(["IS_NULL", "IS_NOT_NULL"]);
const SUBQUERY_TYPES = new Set(["EXISTS_SUBLINK", "EXPR_SUBLINK", "ANY_SUBLINK", "ALL_SUBLINK"]);
const ALLOWED_SQL_VALUE_FUNCTIONS = new Set([
  "SVFOP_CURRENT_DATE",
  "SVFOP_CURRENT_TIME",
  "SVFOP_CURRENT_TIME_N",
  "SVFOP_CURRENT_TIMESTAMP",
  "SVFOP_CURRENT_TIMESTAMP_N",
  "SVFOP_LOCALTIME",
  "SVFOP_LOCALTIME_N",
  "SVFOP_LOCALTIMESTAMP",
  "SVFOP_LOCALTIMESTAMP_N",
]);
const ALLOWED_FUNC_FORMATS = new Set(["COERCE_EXPLICIT_CALL", "COERCE_SQL_SYNTAX"]);
const ALLOWED_CTE_MATERIALIZATION = new Set([
  "CTEMaterializeDefault",
  "CTEMaterializeAlways",
  "CTEMaterializeNever",
]);

interface ColumnInfo {
  readonly class: "allowed" | "masked" | "denied";
  readonly mask?: MaskRule;
  /** Base column a derived-table or CTE column comes from, kept for the L3 origin check. */
  readonly origin?: ColumnOrigin;
}

interface Binding {
  readonly alias: string;
  readonly schema: string | null;
  readonly table: string;
  readonly columns: ReadonlyMap<string, ColumnInfo>;
  readonly hasMaskedOrDenied: boolean;
  readonly isRelation: boolean;
}

interface CteBinding {
  readonly columns: ReadonlyMap<string, ColumnInfo>;
}

interface Frame {
  readonly aliases: Map<string, Binding>;
  readonly ctes: Map<string, CteBinding>;
}

interface SelectOutput {
  readonly name: string;
  readonly masked: boolean;
  readonly origin: ColumnOrigin | undefined;
  readonly mask: MaskRule | undefined;
}

interface SelectContext {
  readonly maskedDirectAllowed: boolean;
  readonly isTopLevel: boolean;
}

interface ResolvedColumn {
  readonly columnName: string;
  readonly masked: boolean;
  readonly origin: ColumnOrigin | undefined;
  readonly mask: MaskRule | undefined;
}

function failure(code: ReasonCode, message: string): ValidationFailure {
  return { ok: false, code, message };
}

function toOutputColumn(output: SelectOutput): OutputColumn {
  return {
    name: output.name,
    masked: output.masked,
    ...(output.origin !== undefined ? { origin: output.origin } : {}),
    ...(output.mask !== undefined ? { mask: output.mask } : {}),
  };
}

class Validator {
  private readonly policy: CompiledPolicy;
  private readonly relations = new Map<string, CompiledTable>();
  private readonly allowedFunctions: ReadonlySet<string>;
  private readonly frames: Frame[] = [];
  private readonly referencedRelations = new Set<string>();
  private readonly referencedColumns = new Set<string>();
  private nodeCount = 0;
  private depth = 0;
  private joinCount = 0;
  private subqueryDepth = 0;

  constructor(policy: CompiledPolicy) {
    this.policy = policy;
    this.allowedFunctions = new Set(policy.policy.allowedFunctions);
    for (const schema of policy.policy.schemas) {
      for (const table of schema.tables) {
        this.relations.set(`${schema.name}.${table.name}`, table);
      }
    }
  }

  run(stmt: unknown): {
    outputs: SelectOutput[];
    referencedRelations: string[];
    referencedColumns: string[];
  } {
    const wrapped = wrapOf(stmt);
    if (wrapped === undefined) reject("UNKNOWN_NODE", "invalid statement node");
    if (wrapped.type !== "SelectStmt")
      reject("NOT_SELECT", "only a single SELECT statement is allowed");
    const outputs = this.visitSelect(wrapped.payload, {
      maskedDirectAllowed: true,
      isTopLevel: true,
    });
    return {
      outputs,
      referencedRelations: [...this.referencedRelations].sort(),
      referencedColumns: [...this.referencedColumns].sort(),
    };
  }

  private withDepth<T>(fn: () => T): T {
    this.nodeCount += 1;
    if (this.nodeCount > VALIDATOR_LIMITS.maxNodeCount) {
      reject("COMPLEXITY_LIMIT", "query has too many nodes");
    }
    this.depth += 1;
    if (this.depth > VALIDATOR_LIMITS.maxAstDepth) {
      reject("COMPLEXITY_LIMIT", "query is nested too deeply");
    }
    try {
      return fn();
    } finally {
      this.depth -= 1;
    }
  }

  private assertFields(type: string, payload: JsonObject, allowed: readonly string[]): void {
    for (const key of Object.keys(payload)) {
      if (key === "location") continue;
      if (!allowed.includes(key)) {
        reject("UNKNOWN_NODE", `field "${key}" is not allowed on ${type}`);
      }
    }
  }

  private enterSubquery(): void {
    this.subqueryDepth += 1;
    if (this.subqueryDepth > VALIDATOR_LIMITS.maxSubqueryDepth) {
      reject("COMPLEXITY_LIMIT", "subquery nesting is too deep");
    }
  }

  private leaveSubquery(): void {
    this.subqueryDepth -= 1;
  }

  private readString(value: unknown): string {
    const wrapped = wrapOf(value);
    if (wrapped === undefined || wrapped.type !== "String") {
      reject("UNKNOWN_NODE", "expected a string node");
    }
    this.assertFields("String", wrapped.payload, ["sval"]);
    const sval = wrapped.payload.sval;
    if (typeof sval !== "string") reject("UNKNOWN_NODE", "expected a string node");
    return sval;
  }

  private readStringArray(value: unknown): string[] {
    if (!isArray(value)) reject("UNKNOWN_NODE", "expected a list of strings");
    return value.map((item) => this.readString(item));
  }

  private readAlias(
    value: unknown,
    allowColnames: boolean,
  ): { aliasname: string; colnames: string[] | undefined } {
    if (!isRecord(value)) reject("UNKNOWN_NODE", "invalid alias");
    this.assertFields("Alias", value, ["aliasname", "colnames"]);
    const aliasname = value.aliasname;
    if (typeof aliasname !== "string" || aliasname.length === 0) {
      reject("UNKNOWN_NODE", "invalid alias name");
    }
    let colnames: string[] | undefined;
    if (value.colnames !== undefined) {
      const names = this.readStringArray(value.colnames);
      if (!allowColnames) {
        reject("ALIAS_NOT_ALLOWED", "column alias lists are not allowed on a table");
      }
      colnames = names.length > 0 ? names : undefined;
    }
    return { aliasname, colnames };
  }

  private addBinding(frame: Frame, binding: Binding): Binding {
    if (frame.aliases.has(binding.alias)) {
      reject("COLUMN_DENIED", "duplicate table alias");
    }
    frame.aliases.set(binding.alias, binding);
    return binding;
  }

  private findCte(name: string): CteBinding | undefined {
    for (let i = this.frames.length - 1; i >= 0; i -= 1) {
      const cte = this.frames[i]?.ctes.get(name);
      if (cte !== undefined) return cte;
    }
    return undefined;
  }

  private findAlias(name: string): Binding | undefined {
    for (let i = this.frames.length - 1; i >= 0; i -= 1) {
      const binding = this.frames[i]?.aliases.get(name);
      if (binding !== undefined) return binding;
    }
    return undefined;
  }

  private hasAlias(name: string): boolean {
    return this.findAlias(name) !== undefined;
  }

  private checkColumn(binding: Binding, columnName: string, allowMasked: boolean): ResolvedColumn {
    const column = binding.columns.get(columnName);
    if (column === undefined) {
      if (SYSTEM_COLUMNS.has(columnName.toLowerCase())) {
        reject("COLUMN_DENIED", "system columns are not allowed");
      }
      reject("COLUMN_DENIED", "column is not allowed");
    }
    if (column.class === "denied") reject("COLUMN_DENIED", "column is not allowed");
    if (column.class === "masked" && !allowMasked) {
      reject("MASKED_COLUMN_MISUSE", "masked columns can only be selected directly");
    }
    let origin: ColumnOrigin | undefined;
    if (binding.schema !== null) {
      origin = { schema: binding.schema, table: binding.table, column: columnName };
      this.referencedColumns.add(`${binding.schema}.${binding.table}.${columnName}`);
    } else if (column.origin !== undefined) {
      // PostgreSQL reports the base table column for a plain column carried through a
      // derived table or CTE, so the validator predicts the same origin (L3 check).
      origin = column.origin;
      this.referencedColumns.add(`${origin.schema}.${origin.table}.${origin.column}`);
    }
    return {
      columnName,
      masked: column.class === "masked",
      origin,
      mask: column.mask,
    };
  }

  private resolveColumnFields(fields: unknown, allowMasked: boolean): ResolvedColumn {
    if (!isArray(fields) || fields.length === 0) {
      reject("UNKNOWN_NODE", "invalid column reference");
    }
    const parts: string[] = [];
    for (const item of fields) {
      const wrapped = wrapOf(item);
      if (wrapped === undefined) reject("UNKNOWN_NODE", "invalid column reference");
      if (wrapped.type === "A_Star")
        reject("STAR_NOT_ALLOWED", "star is not allowed; name columns");
      if (wrapped.type !== "String") reject("UNKNOWN_NODE", "invalid column reference");
      this.assertFields("String", wrapped.payload, ["sval"]);
      const sval = wrapped.payload.sval;
      if (typeof sval !== "string") reject("UNKNOWN_NODE", "invalid column reference");
      parts.push(sval);
    }

    if (parts.length === 1) {
      const single = parts[0] as string;
      for (let i = this.frames.length - 1; i >= 0; i -= 1) {
        const frame = this.frames[i] as Frame;
        const matches: Binding[] = [];
        for (const binding of frame.aliases.values()) {
          if (binding.columns.has(single)) matches.push(binding);
        }
        if (matches.length === 1) {
          return this.checkColumn(matches[0] as Binding, single, allowMasked);
        }
        if (matches.length > 1) reject("COLUMN_DENIED", "column is ambiguous");
      }
      if (this.hasAlias(single))
        reject("WHOLE_ROW_REFERENCE", "whole-row references are not allowed");
      if (SYSTEM_COLUMNS.has(single.toLowerCase())) {
        reject("COLUMN_DENIED", "system columns are not allowed");
      }
      reject("COLUMN_DENIED", "column is not allowed");
    }

    if (parts.length === 2) {
      const alias = parts[0] as string;
      const column = parts[1] as string;
      if (SYSTEM_COLUMNS.has(column.toLowerCase())) {
        reject("COLUMN_DENIED", "system columns are not allowed");
      }
      const binding = this.findAlias(alias);
      if (binding === undefined) reject("RELATION_NOT_ALLOWED", "relation alias is not allowed");
      return this.checkColumn(binding, column, allowMasked);
    }

    if (parts.length === 3) {
      const schema = parts[0] as string;
      const table = parts[1] as string;
      const column = parts[2] as string;
      if (SYSTEM_COLUMNS.has(column.toLowerCase())) {
        reject("COLUMN_DENIED", "system columns are not allowed");
      }
      for (let i = this.frames.length - 1; i >= 0; i -= 1) {
        const frame = this.frames[i] as Frame;
        for (const binding of frame.aliases.values()) {
          if (binding.isRelation && binding.schema === schema && binding.alias === table) {
            return this.checkColumn(binding, column, allowMasked);
          }
        }
      }
      reject("RELATION_NOT_ALLOWED", "relation is not allowed");
    }

    reject("COLUMN_DENIED", "cross-database references are not allowed");
  }

  private visitColumnRef(payload: JsonObject, allowMasked: boolean): ResolvedColumn {
    this.assertFields("ColumnRef", payload, ["fields"]);
    return this.resolveColumnFields(payload.fields, allowMasked);
  }

  // ---------- SELECT ----------

  private visitSelect(payload: JsonObject, ctx: SelectContext): SelectOutput[] {
    return this.withDepth(() => {
      this.assertFields("SelectStmt", payload, SELECT_FIELDS);
      if (payload.intoClause !== undefined) reject("INTO_CLAUSE", "SELECT INTO is not allowed");
      if (payload.lockingClause !== undefined) {
        reject("LOCKING_CLAUSE", "locking clauses are not allowed");
      }
      if (payload.groupDistinct !== undefined) {
        if (typeof payload.groupDistinct !== "boolean")
          reject("UNKNOWN_NODE", "invalid groupDistinct");
        if (payload.groupDistinct)
          reject("GROUPING_NOT_ALLOWED", "GROUP BY DISTINCT is not allowed");
      }
      if (payload.limitOption !== undefined) {
        if (
          payload.limitOption !== "LIMIT_OPTION_DEFAULT" &&
          payload.limitOption !== "LIMIT_OPTION_COUNT"
        ) {
          reject("UNKNOWN_NODE", "limit option is not allowed");
        }
      }

      const op = payload.op === undefined ? "SETOP_NONE" : payload.op;
      if (typeof op !== "string" || !SET_OP_TYPES.has(op))
        reject("UNKNOWN_NODE", "set operation is not allowed");

      const frame: Frame = { aliases: new Map(), ctes: new Map() };
      this.frames.push(frame);
      try {
        if (payload.withClause !== undefined) this.visitWithClause(payload.withClause, frame);
        if (op !== "SETOP_NONE") {
          return this.visitSetOp(payload);
        }

        if (payload.larg !== undefined || payload.rarg !== undefined) {
          reject("UNKNOWN_NODE", "unexpected set operation fields");
        }
        if (payload.all !== undefined && typeof payload.all !== "boolean") {
          reject("UNKNOWN_NODE", "invalid set operation flag");
        }

        if (payload.valuesLists !== undefined) {
          for (const key of [
            "targetList",
            "fromClause",
            "whereClause",
            "groupClause",
            "havingClause",
            "sortClause",
            "windowClause",
          ]) {
            if (payload[key] !== undefined)
              reject("UNKNOWN_NODE", "VALUES does not allow this clause");
          }
          if (ctx.isTopLevel) reject("NOT_SELECT", "VALUES is not a SELECT statement");
          if (payload.limitCount !== undefined) this.visitExpr(payload.limitCount);
          if (payload.limitOffset !== undefined) this.visitExpr(payload.limitOffset);
          return this.visitValues(payload.valuesLists);
        }

        if (payload.targetList === undefined) {
          reject("UNKNOWN_NODE", "SELECT needs a target list");
        }
        if (!isArray(payload.targetList) || payload.targetList.length === 0) {
          reject("UNKNOWN_NODE", "SELECT needs a target list");
        }

        if (payload.fromClause !== undefined) {
          if (!isArray(payload.fromClause)) reject("UNKNOWN_NODE", "invalid FROM clause");
          for (const item of payload.fromClause) this.visitFromItem(item, frame);
        }

        const outputs: SelectOutput[] = [];
        const outputNames = new Map<string, boolean>();
        for (const item of payload.targetList) {
          outputs.push(this.visitTarget(item, ctx, outputNames));
        }

        if (payload.windowClause !== undefined) {
          reject("WINDOW_NOT_ALLOWED", "named windows are not allowed");
        }
        if (payload.distinctClause !== undefined) {
          this.visitDistinct(payload.distinctClause, outputs);
        }
        if (payload.whereClause !== undefined) this.visitExpr(payload.whereClause);
        if (payload.groupClause !== undefined) {
          this.visitGroupClause(payload.groupClause, outputs, outputNames);
        }
        if (payload.havingClause !== undefined) this.visitExpr(payload.havingClause);
        if (payload.sortClause !== undefined) {
          this.visitSortClause(payload.sortClause, outputs, outputNames, "select");
        }
        if (payload.limitCount !== undefined) this.visitExpr(payload.limitCount);
        if (payload.limitOffset !== undefined) this.visitExpr(payload.limitOffset);
        return outputs;
      } finally {
        this.frames.pop();
      }
    });
  }

  private visitValues(valuesLists: unknown): SelectOutput[] {
    if (!isArray(valuesLists) || valuesLists.length === 0) {
      reject("UNKNOWN_NODE", "invalid VALUES list");
    }
    if (valuesLists.length > VALIDATOR_LIMITS.maxValuesRows) {
      reject("COMPLEXITY_LIMIT", "too many VALUES rows");
    }
    let width = -1;
    for (const row of valuesLists) {
      const wrapped = wrapOf(row);
      if (wrapped === undefined || wrapped.type !== "List") {
        reject("UNKNOWN_NODE", "invalid VALUES row");
      }
      this.assertFields("List", wrapped.payload, ["items"]);
      const items = wrapped.payload.items;
      if (!isArray(items) || items.length === 0) reject("UNKNOWN_NODE", "invalid VALUES row");
      if (items.length > VALIDATOR_LIMITS.maxValuesRowWidth) {
        reject("COMPLEXITY_LIMIT", "VALUES row is too wide");
      }
      if (width === -1) width = items.length;
      else if (width !== items.length) {
        reject("UNKNOWN_NODE", "VALUES rows must have the same width");
      }
      for (const item of items) this.visitExpr(item);
    }
    const count = width;
    const outputs: SelectOutput[] = [];
    for (let i = 1; i <= count; i += 1) {
      outputs.push({
        name: `column${String(i)}`,
        masked: false,
        origin: undefined,
        mask: undefined,
      });
    }
    return outputs;
  }

  private visitSetOp(payload: JsonObject): SelectOutput[] {
    for (const key of [
      "targetList",
      "fromClause",
      "whereClause",
      "groupClause",
      "havingClause",
      "windowClause",
      "valuesLists",
      "groupDistinct",
    ]) {
      if (payload[key] !== undefined)
        reject("UNKNOWN_NODE", "clause is not allowed with a set operation");
    }
    if (payload.all !== undefined && typeof payload.all !== "boolean") {
      reject("UNKNOWN_NODE", "invalid set operation flag");
    }
    if (!isRecord(payload.larg) || !isRecord(payload.rarg)) {
      reject("UNKNOWN_NODE", "set operation needs two SELECT branches");
    }
    const nested: SelectContext = { maskedDirectAllowed: false, isTopLevel: false };
    const left = this.visitSelect(payload.larg, nested);
    const right = this.visitSelect(payload.rarg, nested);
    if (left.length !== right.length) {
      reject("COLUMN_DENIED", "set operation columns do not match");
    }
    const outputs: SelectOutput[] = left.map((o) => ({
      name: o.name,
      masked: false,
      origin: undefined,
      mask: undefined,
    }));
    const outputNames = new Map<string, boolean>();
    for (const output of outputs) outputNames.set(output.name, false);
    if (payload.distinctClause !== undefined) {
      this.visitDistinct(payload.distinctClause, outputs);
    }
    if (payload.sortClause !== undefined) {
      this.visitSortClause(payload.sortClause, outputs, outputNames, "setop");
    }
    if (payload.limitCount !== undefined) this.visitExpr(payload.limitCount);
    if (payload.limitOffset !== undefined) this.visitExpr(payload.limitOffset);
    return outputs;
  }

  private visitWithClause(value: unknown, frame: Frame): void {
    if (!isRecord(value)) reject("UNKNOWN_NODE", "invalid WITH clause");
    this.assertFields("WithClause", value, ["ctes", "recursive"]);
    if (value.recursive !== undefined) {
      if (typeof value.recursive !== "boolean") reject("UNKNOWN_NODE", "invalid WITH clause");
      if (value.recursive) reject("RECURSIVE_CTE_NOT_ALLOWED", "recursive CTEs are not allowed");
    }
    if (!isArray(value.ctes) || value.ctes.length === 0) {
      reject("UNKNOWN_NODE", "WITH needs at least one CTE");
    }
    for (const item of value.ctes) {
      const wrapped = wrapOf(item);
      if (wrapped === undefined || wrapped.type !== "CommonTableExpr") {
        reject("UNKNOWN_NODE", "invalid CTE node");
      }
      this.visitCte(wrapped.payload, frame);
    }
  }

  private visitCte(payload: JsonObject, frame: Frame): void {
    this.assertFields("CommonTableExpr", payload, [
      "ctename",
      "aliascolnames",
      "ctematerialized",
      "ctequery",
      "search_clause",
      "cycle_clause",
    ]);
    if (payload.search_clause !== undefined || payload.cycle_clause !== undefined) {
      reject("RECURSIVE_CTE_NOT_ALLOWED", "recursive CTE options are not allowed");
    }
    const ctename = payload.ctename;
    if (typeof ctename !== "string" || ctename.length === 0) {
      reject("UNKNOWN_NODE", "invalid CTE name");
    }
    if (frame.ctes.has(ctename)) reject("UNKNOWN_NODE", "duplicate CTE name");
    if (payload.ctematerialized !== undefined) {
      if (
        typeof payload.ctematerialized !== "string" ||
        !ALLOWED_CTE_MATERIALIZATION.has(payload.ctematerialized)
      ) {
        reject("UNKNOWN_NODE", "invalid CTE materialization");
      }
    }
    let aliasColnames: string[] | undefined;
    if (payload.aliascolnames !== undefined) {
      const names = this.readStringArray(payload.aliascolnames);
      aliasColnames = names.length > 0 ? names : undefined;
    }
    const query = wrapOf(payload.ctequery);
    if (query === undefined || query.type !== "SelectStmt") {
      reject("NOT_SELECT", "a CTE query must be a SELECT");
    }
    this.enterSubquery();
    let outputs: SelectOutput[];
    try {
      outputs = this.visitSelect(query.payload, { maskedDirectAllowed: false, isTopLevel: false });
    } finally {
      this.leaveSubquery();
    }
    const names = aliasColnames ?? outputs.map((o) => o.name);
    if (names.length !== outputs.length) {
      reject("COLUMN_DENIED", "CTE column alias count does not match the query output");
    }
    const columns = new Map<string, ColumnInfo>();
    for (const [index, name] of names.entries()) {
      if (columns.has(name)) reject("COLUMN_DENIED", "duplicate CTE column name");
      const origin = outputs[index]?.origin;
      columns.set(name, origin === undefined ? { class: "allowed" } : { class: "allowed", origin });
    }
    frame.ctes.set(ctename, { columns });
  }

  private visitTarget(
    item: unknown,
    ctx: SelectContext,
    outputNames: Map<string, boolean>,
  ): SelectOutput {
    return this.withDepth(() => {
      const wrapped = wrapOf(item);
      if (wrapped === undefined || wrapped.type !== "ResTarget") {
        reject("UNKNOWN_NODE", "invalid select item");
      }
      const payload = wrapped.payload;
      this.assertFields("ResTarget", payload, ["name", "indirection", "val"]);
      if (payload.indirection !== undefined) {
        reject("UNKNOWN_NODE", "indirection in a select item is not allowed");
      }
      if (payload.name !== undefined && typeof payload.name !== "string") {
        reject("UNKNOWN_NODE", "invalid output alias");
      }
      const val = payload.val;
      if (val === undefined) reject("UNKNOWN_NODE", "select item has no value");

      const valWrapped = wrapOf(val);
      let output: SelectOutput;
      if (valWrapped !== undefined && valWrapped.type === "ColumnRef") {
        const resolved = this.visitColumnRef(valWrapped.payload, ctx.maskedDirectAllowed);
        const name = payload.name ?? resolved.columnName;
        output = {
          name,
          masked: resolved.masked,
          origin: resolved.origin,
          mask: resolved.mask,
        };
      } else {
        this.visitExpr(val);
        output = {
          name: payload.name ?? this.figureOutputName(val),
          masked: false,
          origin: undefined,
          mask: undefined,
        };
      }
      const previous = outputNames.get(output.name);
      outputNames.set(output.name, (previous ?? false) || output.masked);
      return output;
    });
  }

  private visitDistinct(distinctClause: unknown, outputs: readonly SelectOutput[]): void {
    if (!isArray(distinctClause) || distinctClause.length === 0) {
      reject("UNKNOWN_NODE", "invalid DISTINCT clause");
    }
    for (const item of distinctClause) {
      if (!isRecord(item) || Object.keys(item).length !== 0) {
        reject("DISTINCT_ON_NOT_ALLOWED", "DISTINCT ON is not allowed");
      }
    }
    if (outputs.some((o) => o.masked)) {
      reject("MASKED_COLUMN_MISUSE", "masked columns cannot be used with DISTINCT");
    }
  }

  private visitGroupClause(
    groupClause: unknown,
    outputs: readonly SelectOutput[],
    outputNames: ReadonlyMap<string, boolean>,
  ): void {
    if (!isArray(groupClause)) reject("UNKNOWN_NODE", "invalid GROUP BY clause");
    for (const item of groupClause) {
      const wrapped = wrapOf(item);
      if (wrapped?.type === "GroupingSet") {
        reject("GROUPING_NOT_ALLOWED", "GROUPING SETS, CUBE and ROLLUP are not allowed");
      }
      if (wrapped?.type === "A_Const") {
        const position = this.integerConstValue(wrapped.payload);
        if (position !== undefined) {
          this.checkOutputPosition(position, outputs, "GROUP BY");
          continue;
        }
      }
      if (wrapped?.type === "ColumnRef") {
        const single = this.singleColumnName(wrapped.payload);
        // PostgreSQL gives an input column priority over an output alias in GROUP BY.
        // Only treat the name as an output alias when no visible input column has that name.
        if (single !== undefined && outputNames.has(single) && !this.hasInputColumn(single)) {
          if (outputNames.get(single) === true) {
            reject("MASKED_COLUMN_MISUSE", "masked columns cannot be used in GROUP BY");
          }
          continue;
        }
      }
      this.visitExpr(item);
    }
  }

  private visitSortClause(
    sortClause: unknown,
    outputs: readonly SelectOutput[],
    outputNames: ReadonlyMap<string, boolean>,
    mode: "select" | "setop",
  ): void {
    if (!isArray(sortClause)) reject("UNKNOWN_NODE", "invalid ORDER BY clause");
    for (const item of sortClause) {
      this.visitSortBy(item, outputs, outputNames, mode);
    }
  }

  private visitSortBy(
    item: unknown,
    outputs: readonly SelectOutput[] | undefined,
    outputNames: ReadonlyMap<string, boolean> | undefined,
    mode: "select" | "setop" | "expr",
  ): void {
    const wrapped = wrapOf(item);
    if (wrapped === undefined || wrapped.type !== "SortBy") {
      reject("UNKNOWN_NODE", "invalid sort item");
    }
    const payload = wrapped.payload;
    this.assertFields("SortBy", payload, ["node", "sortby_dir", "sortby_nulls", "useOp"]);
    if (payload.useOp !== undefined || payload.sortby_dir === "SORTBY_USING") {
      reject("OPERATOR_NOT_ALLOWED", "ORDER BY ... USING is not allowed");
    }
    if (payload.sortby_dir !== undefined) {
      if (typeof payload.sortby_dir !== "string" || !SORT_DIRECTIONS.has(payload.sortby_dir)) {
        reject("UNKNOWN_NODE", "invalid sort direction");
      }
    }
    if (payload.sortby_nulls !== undefined) {
      if (typeof payload.sortby_nulls !== "string" || !SORT_NULLS.has(payload.sortby_nulls)) {
        reject("UNKNOWN_NODE", "invalid NULLS order");
      }
    }
    const node = payload.node;
    if (node === undefined) reject("UNKNOWN_NODE", "sort item has no expression");

    if (mode === "expr" || outputs === undefined || outputNames === undefined) {
      this.visitExpr(node);
      return;
    }

    const nodeWrapped = wrapOf(node);
    if (nodeWrapped?.type === "A_Const") {
      const position = this.integerConstValue(nodeWrapped.payload);
      if (position !== undefined) {
        this.checkOutputPosition(position, outputs, "ORDER BY");
        return;
      }
      if (mode === "setop")
        reject("UNKNOWN_NODE", "ORDER BY in a set operation needs a position or output column");
      this.visitExpr(node);
      return;
    }
    if (nodeWrapped?.type === "ColumnRef") {
      const single = this.singleColumnName(nodeWrapped.payload);
      if (single !== undefined) {
        if (outputNames.has(single)) {
          if (outputNames.get(single) === true) {
            reject("MASKED_COLUMN_MISUSE", "masked columns cannot be used in ORDER BY");
          }
          return;
        }
        if (mode === "setop") {
          reject("COLUMN_DENIED", "ORDER BY must name an output column");
        }
      }
    }
    if (mode === "setop") {
      reject("UNKNOWN_NODE", "ORDER BY in a set operation needs a position or output column");
    }
    this.visitExpr(node);
  }

  private integerConstValue(payload: JsonObject): number | undefined {
    const ival = payload.ival;
    if (!isRecord(ival)) return undefined;
    this.assertFields("Integer", ival, ["ival"]);
    const value = ival.ival;
    if (value === undefined) return 0;
    return typeof value === "number" && Number.isInteger(value) ? value : undefined;
  }

  private checkOutputPosition(
    position: number,
    outputs: readonly SelectOutput[],
    clause: string,
  ): void {
    if (position < 1 || position > outputs.length) {
      reject("COLUMN_DENIED", `${clause} position is out of range`);
    }
    const output = outputs[position - 1];
    if (output?.masked === true) {
      reject("MASKED_COLUMN_MISUSE", "masked columns cannot be used by position");
    }
  }

  /** True when a bare name matches a column of any relation in scope (PostgreSQL resolves input columns first in GROUP BY). */
  private hasInputColumn(name: string): boolean {
    for (const frame of this.frames) {
      for (const binding of frame.aliases.values()) {
        if (binding.columns.has(name)) return true;
      }
    }
    return false;
  }

  private singleColumnName(payload: JsonObject): string | undefined {
    this.assertFields("ColumnRef", payload, ["fields"]);
    const fields = payload.fields;
    if (!isArray(fields) || fields.length !== 1) return undefined;
    const first = fields[0];
    const wrapped = wrapOf(first);
    if (wrapped?.type !== "String") return undefined;
    this.assertFields("String", wrapped.payload, ["sval"]);
    return typeof wrapped.payload.sval === "string" ? wrapped.payload.sval : undefined;
  }

  /**
   * Default output column name of an expression without an alias (PostgreSQL FigureColname).
   * The L3 origin check compares predicted names with the result field names, so an
   * allowed expression must get the same name the server reports.
   */
  private figureOutputName(node: unknown): string {
    return this.figureExpressionName(node) ?? "?column?";
  }

  /** Name PostgreSQL derives from an expression, or undefined when it uses "?column?". */
  private figureExpressionName(node: unknown): string | undefined {
    const wrapped = wrapOf(node);
    if (wrapped === undefined) return undefined;
    const { type, payload } = wrapped;
    switch (type) {
      case "ColumnRef": {
        const fields = payload.fields;
        if (!isArray(fields) || fields.length === 0) return undefined;
        const last = wrapOf(fields[fields.length - 1]);
        return last?.type === "String" && typeof last.payload.sval === "string"
          ? last.payload.sval
          : undefined;
      }
      case "FuncCall": {
        const funcname = payload.funcname;
        if (!isArray(funcname) || funcname.length === 0) return undefined;
        const last = wrapOf(funcname[funcname.length - 1]);
        return last?.type === "String" && typeof last.payload.sval === "string"
          ? last.payload.sval
          : undefined;
      }
      case "TypeCast": {
        const inner = this.figureExpressionName(payload.arg);
        if (inner !== undefined) return inner;
        const typeName = payload.typeName;
        if (!isRecord(typeName) || !isArray(typeName.names) || typeName.names.length === 0) {
          return undefined;
        }
        const last = wrapOf(typeName.names[typeName.names.length - 1]);
        return last?.type === "String" && typeof last.payload.sval === "string"
          ? last.payload.sval
          : undefined;
      }
      case "CaseExpr":
        return "case";
      case "CoalesceExpr":
        return "coalesce";
      case "MinMaxExpr":
        return payload.op === "IS_GREATEST" ? "greatest" : "least";
      case "A_Expr":
        return payload.kind === "AEXPR_NULLIF" ? "nullif" : undefined;
      case "SQLValueFunction": {
        const op = payload.op;
        if (typeof op !== "string" || !op.startsWith("SVFOP_")) return undefined;
        const name = op.slice("SVFOP_".length).toLowerCase();
        return name.endsWith("_n") ? name.slice(0, -2) : name;
      }
      case "SubLink": {
        const kind = payload.subLinkType;
        if (kind === "EXISTS_SUBLINK") return "exists";
        if (kind !== "EXPR_SUBLINK") return undefined;
        const query = wrapOf(payload.subselect);
        if (query?.type !== "SelectStmt") return undefined;
        const targets = query.payload.targetList;
        if (!isArray(targets) || targets.length !== 1) return undefined;
        const target = wrapOf(targets[0]);
        if (target?.type !== "ResTarget") return undefined;
        if (typeof target.payload.name === "string") return target.payload.name;
        return this.figureExpressionName(target.payload.val);
      }
      case "A_ArrayExpr":
        return "array";
      case "A_Indirection":
        return this.figureExpressionName(payload.arg);
      default:
        return undefined;
    }
  }

  // ---------- FROM ----------

  private visitFromItem(item: unknown, frame: Frame): Binding[] {
    return this.withDepth(() => {
      const wrapped = wrapOf(item);
      if (wrapped === undefined) reject("UNKNOWN_NODE", "invalid FROM item");
      switch (wrapped.type) {
        case "RangeVar":
          return this.visitRangeVar(wrapped.payload, frame);
        case "JoinExpr":
          return this.visitJoinExpr(wrapped.payload, frame);
        case "RangeSubselect":
          return this.visitRangeSubselect(wrapped.payload, frame);
        case "RangeFunction":
          return reject("FUNCTION_NOT_ALLOWED", "functions in FROM are not allowed");
        case "RangeTableSample":
          return reject("TABLESAMPLE_NOT_ALLOWED", "TABLESAMPLE is not allowed");
        default:
          return reject("UNKNOWN_NODE", `FROM item ${wrapped.type} is not allowed`);
      }
    });
  }

  private visitRangeVar(payload: JsonObject, frame: Frame): Binding[] {
    this.assertFields("RangeVar", payload, [
      "relname",
      "schemaname",
      "inh",
      "relpersistence",
      "alias",
    ]);
    const relname = payload.relname;
    if (typeof relname !== "string" || relname.length === 0) {
      reject("UNKNOWN_NODE", "invalid relation name");
    }
    const schemaname = payload.schemaname;
    if (schemaname !== undefined && typeof schemaname !== "string") {
      reject("UNKNOWN_NODE", "invalid schema name");
    }
    if (payload.relpersistence !== undefined && payload.relpersistence !== "p") {
      reject("RELATION_NOT_ALLOWED", "only permanent relations are allowed");
    }
    if (payload.inh !== undefined && typeof payload.inh !== "boolean") {
      reject("UNKNOWN_NODE", "invalid inheritance flag");
    }
    let aliasName = relname;
    if (payload.alias !== undefined) {
      aliasName = this.readAlias(payload.alias, false).aliasname;
    }

    if (schemaname === undefined) {
      const cte = this.findCte(relname);
      if (cte !== undefined) {
        const binding = this.addBinding(frame, {
          alias: aliasName,
          schema: null,
          table: relname,
          columns: cte.columns,
          hasMaskedOrDenied: false,
          isRelation: false,
        });
        return [binding];
      }
    }

    const schema = schemaname ?? this.policy.policy.defaultSchema;
    const key = `${schema}.${relname}`;
    const table = this.relations.get(key);
    if (table === undefined) reject("RELATION_NOT_ALLOWED", "relation is not allowed");
    this.referencedRelations.add(`${table.schema}.${table.name}`);
    const columns = new Map<string, ColumnInfo>();
    let hasMaskedOrDenied = false;
    for (const column of table.columns) {
      if (column.class === "masked") {
        columns.set(column.name, { class: "masked", mask: column.mask });
        hasMaskedOrDenied = true;
      } else {
        columns.set(column.name, { class: column.class });
        if (column.class === "denied") hasMaskedOrDenied = true;
      }
    }
    const binding = this.addBinding(frame, {
      alias: aliasName,
      schema: table.schema,
      table: table.name,
      columns,
      hasMaskedOrDenied,
      isRelation: true,
    });
    return [binding];
  }

  private visitJoinExpr(payload: JsonObject, frame: Frame): Binding[] {
    this.assertFields("JoinExpr", payload, [
      "jointype",
      "isNatural",
      "larg",
      "rarg",
      "usingClause",
      "quals",
    ]);
    const jointype = payload.jointype;
    if (typeof jointype !== "string" || !JOIN_TYPES.has(jointype)) {
      reject("UNKNOWN_NODE", "join type is not allowed");
    }
    if (payload.isNatural !== undefined && typeof payload.isNatural !== "boolean") {
      reject("UNKNOWN_NODE", "invalid NATURAL flag");
    }
    this.joinCount += 1;
    if (this.joinCount > VALIDATOR_LIMITS.maxJoins) {
      reject("COMPLEXITY_LIMIT", "too many joins");
    }
    const left = this.visitFromItem(payload.larg, frame);
    const right = this.visitFromItem(payload.rarg, frame);
    const both = [...left, ...right];

    let usingNames: string[] | undefined;
    if (payload.usingClause !== undefined) {
      usingNames = this.readStringArray(payload.usingClause);
    }
    const isNatural = payload.isNatural === true;
    if (isNatural || (usingNames !== undefined && usingNames.length > 0)) {
      if (both.some((binding) => binding.hasMaskedOrDenied)) {
        reject(
          "MASKED_COLUMN_MISUSE",
          "NATURAL or USING joins are not allowed with masked or denied columns",
        );
      }
      if (usingNames !== undefined) {
        for (const name of usingNames) {
          if (SYSTEM_COLUMNS.has(name.toLowerCase())) {
            reject("COLUMN_DENIED", "system columns are not allowed");
          }
          const leftMatch = left.some((binding) => binding.columns.has(name));
          const rightMatch = right.some((binding) => binding.columns.has(name));
          if (!leftMatch || !rightMatch) {
            reject("COLUMN_DENIED", "USING column must exist on both join sides");
          }
          for (const binding of both) {
            if (binding.columns.has(name) && binding.schema !== null && binding.isRelation) {
              this.referencedColumns.add(`${binding.schema}.${binding.table}.${name}`);
            }
          }
        }
      }
    }
    if (payload.quals !== undefined) this.visitExpr(payload.quals);
    return both;
  }

  private visitRangeSubselect(payload: JsonObject, frame: Frame): Binding[] {
    this.assertFields("RangeSubselect", payload, ["lateral", "subquery", "alias"]);
    if (payload.lateral !== undefined && typeof payload.lateral !== "boolean") {
      reject("UNKNOWN_NODE", "invalid LATERAL flag");
    }
    if (payload.alias === undefined) {
      reject("RELATION_NOT_ALLOWED", "a subquery in FROM needs an alias");
    }
    const alias = this.readAlias(payload.alias, true);
    const query = wrapOf(payload.subquery);
    if (query === undefined || query.type !== "SelectStmt") {
      reject("NOT_SELECT", "a subquery must be a SELECT");
    }
    this.enterSubquery();
    let outputs: SelectOutput[];
    try {
      outputs = this.visitSelect(query.payload, { maskedDirectAllowed: false, isTopLevel: false });
    } finally {
      this.leaveSubquery();
    }
    const names = alias.colnames ?? outputs.map((o) => o.name);
    if (names.length !== outputs.length) {
      reject("COLUMN_DENIED", "alias column count does not match the subquery output");
    }
    const columns = new Map<string, ColumnInfo>();
    for (const [index, name] of names.entries()) {
      if (columns.has(name)) reject("COLUMN_DENIED", "duplicate column name in a derived table");
      const origin = outputs[index]?.origin;
      columns.set(name, origin === undefined ? { class: "allowed" } : { class: "allowed", origin });
    }
    const binding = this.addBinding(frame, {
      alias: alias.aliasname,
      schema: null,
      table: alias.aliasname,
      columns,
      hasMaskedOrDenied: false,
      isRelation: false,
    });
    return [binding];
  }

  // ---------- expressions ----------

  private visitExpr(node: unknown): void {
    const wrapped = wrapOf(node);
    if (wrapped === undefined) reject("UNKNOWN_NODE", "unexpected expression node");
    this.withDepth(() => {
      const { type, payload } = wrapped;
      switch (type) {
        case "ColumnRef":
          this.visitColumnRef(payload, false);
          return;
        case "A_Const":
          this.visitConst(payload);
          return;
        case "A_Expr":
          this.visitAExpr(payload);
          return;
        case "BoolExpr":
          this.visitBoolExpr(payload);
          return;
        case "NullTest":
          this.visitNullTest(payload);
          return;
        case "BooleanTest":
          this.visitBooleanTest(payload);
          return;
        case "TypeCast":
          this.visitTypeCast(payload);
          return;
        case "FuncCall":
          this.visitFuncCall(payload);
          return;
        case "CoalesceExpr":
          this.visitCoalesceExpr(payload);
          return;
        case "MinMaxExpr":
          this.visitMinMaxExpr(payload);
          return;
        case "CaseExpr":
          this.visitCaseExpr(payload);
          return;
        case "SQLValueFunction":
          this.visitSqlValueFunction(payload);
          return;
        case "SubLink":
          this.visitSubLink(payload);
          return;
        case "A_ArrayExpr":
          this.visitArrayExpr(payload);
          return;
        case "A_Indirection":
          this.visitIndirection(payload);
          return;
        case "RowExpr":
          this.visitRowExpr(payload);
          return;
        case "ParamRef":
          return reject("PARAM_NOT_ALLOWED", "parameter placeholders are not allowed");
        case "A_Star":
          return reject("STAR_NOT_ALLOWED", "star is not allowed; name columns");
        case "GroupingSet":
          return reject("GROUPING_NOT_ALLOWED", "GROUPING SETS, CUBE and ROLLUP are not allowed");
        default:
          return reject("UNKNOWN_NODE", `node type ${type} is not allowed`);
      }
    });
  }

  private visitConst(payload: JsonObject): void {
    this.assertFields("A_Const", payload, ["ival", "sval", "fval", "boolval", "isnull"]);
    const valueKeys = ["ival", "sval", "fval", "boolval"].filter(
      (key) => payload[key] !== undefined,
    );
    if (payload.isnull !== undefined && typeof payload.isnull !== "boolean") {
      reject("UNKNOWN_NODE", "invalid NULL constant");
    }
    if (payload.isnull === true) {
      if (valueKeys.length !== 0) reject("UNKNOWN_NODE", "invalid constant");
      return;
    }
    if (payload.isnull === false) reject("UNKNOWN_NODE", "invalid constant");
    if (valueKeys.length !== 1) reject("UNKNOWN_NODE", "invalid constant");
    const key = valueKeys[0];
    const value = key === undefined ? undefined : payload[key];
    if (!isRecord(value)) reject("UNKNOWN_NODE", "invalid constant value");
    // Protobuf JSON omits default scalar values: Integer 0 and Boolean false arrive as {}.
    if (key === "ival") {
      this.assertFields("Integer", value, ["ival"]);
      if (value.ival !== undefined && typeof value.ival !== "number") {
        reject("UNKNOWN_NODE", "invalid integer constant");
      }
    } else if (key === "fval") {
      this.assertFields("Float", value, ["fval"]);
      if (value.fval !== undefined && typeof value.fval !== "string") {
        reject("UNKNOWN_NODE", "invalid float constant");
      }
    } else if (key === "sval") {
      this.assertFields("String", value, ["sval"]);
      if (value.sval !== undefined && typeof value.sval !== "string") {
        reject("UNKNOWN_NODE", "invalid string constant");
      }
    } else if (key === "boolval") {
      this.assertFields("Boolean", value, ["boolval"]);
      if (value.boolval !== undefined && typeof value.boolval !== "boolean") {
        reject("UNKNOWN_NODE", "invalid boolean constant");
      }
    } else {
      reject("UNKNOWN_NODE", "invalid constant");
    }
  }

  private readSingleName(value: unknown): string {
    const parts = this.readStringArray(value);
    if (parts.length !== 1) reject("UNKNOWN_NODE", "invalid operator name");
    return parts[0] as string;
  }

  private readOperatorName(value: unknown): string {
    const parts = this.readStringArray(value);
    if (parts.length !== 1) {
      reject("OPERATOR_NOT_ALLOWED", "schema-qualified operators are not allowed");
    }
    return parts[0] as string;
  }

  private readListItems(value: unknown): unknown[] {
    const wrapped = wrapOf(value);
    if (wrapped === undefined || wrapped.type !== "List") {
      reject("UNKNOWN_NODE", "expected a list");
    }
    this.assertFields("List", wrapped.payload, ["items"]);
    const items = wrapped.payload.items;
    if (!isArray(items)) reject("UNKNOWN_NODE", "expected a list");
    return items;
  }

  private visitAExpr(payload: JsonObject): void {
    this.assertFields("A_Expr", payload, [
      "kind",
      "name",
      "lexpr",
      "rexpr",
      "rexpr_list_start",
      "rexpr_list_end",
    ]);
    const kind = payload.kind;
    if (typeof kind !== "string") reject("UNKNOWN_NODE", "invalid expression");
    switch (kind) {
      case "AEXPR_OP": {
        const op = this.readOperatorName(payload.name);
        if (!ALLOWED_OPERATORS.has(op)) reject("OPERATOR_NOT_ALLOWED", "operator is not allowed");
        if (payload.lexpr === undefined) {
          if (op !== "+" && op !== "-") {
            reject("OPERATOR_NOT_ALLOWED", "unary operator is not allowed");
          }
          if (payload.rexpr === undefined) reject("UNKNOWN_NODE", "invalid expression");
          this.visitExpr(payload.rexpr);
          return;
        }
        if (payload.rexpr === undefined) reject("UNKNOWN_NODE", "invalid expression");
        this.visitExpr(payload.lexpr);
        this.visitExpr(payload.rexpr);
        return;
      }
      case "AEXPR_OP_ANY":
      case "AEXPR_OP_ALL": {
        const op = this.readOperatorName(payload.name);
        if (!COMPARISON_OPERATORS.has(op)) {
          reject("OPERATOR_NOT_ALLOWED", "operator is not allowed");
        }
        if (payload.lexpr === undefined || payload.rexpr === undefined) {
          reject("UNKNOWN_NODE", "invalid expression");
        }
        this.visitExpr(payload.lexpr);
        this.visitExpr(payload.rexpr);
        return;
      }
      case "AEXPR_LIKE":
      case "AEXPR_ILIKE": {
        const op = this.readOperatorName(payload.name);
        if (!LIKE_OPERATORS.has(op)) reject("OPERATOR_NOT_ALLOWED", "operator is not allowed");
        if (payload.lexpr === undefined || payload.rexpr === undefined) {
          reject("UNKNOWN_NODE", "invalid expression");
        }
        this.visitExpr(payload.lexpr);
        this.visitExpr(payload.rexpr);
        return;
      }
      case "AEXPR_IN": {
        const op = this.readSingleName(payload.name);
        if (op !== "=" && op !== "<>") reject("OPERATOR_NOT_ALLOWED", "operator is not allowed");
        if (payload.lexpr === undefined || payload.rexpr === undefined) {
          reject("UNKNOWN_NODE", "invalid expression");
        }
        const items = this.readListItems(payload.rexpr);
        if (items.length > VALIDATOR_LIMITS.maxInListLength) {
          reject("COMPLEXITY_LIMIT", "IN list is too long");
        }
        this.visitExpr(payload.lexpr);
        for (const item of items) this.visitExpr(item);
        return;
      }
      case "AEXPR_BETWEEN":
      case "AEXPR_BETWEEN_SYM":
      case "AEXPR_NOT_BETWEEN":
      case "AEXPR_NOT_BETWEEN_SYM": {
        this.readSingleName(payload.name);
        if (payload.lexpr === undefined || payload.rexpr === undefined) {
          reject("UNKNOWN_NODE", "invalid expression");
        }
        const items = this.readListItems(payload.rexpr);
        if (items.length !== 2) reject("UNKNOWN_NODE", "BETWEEN needs two bounds");
        this.visitExpr(payload.lexpr);
        for (const item of items) this.visitExpr(item);
        return;
      }
      case "AEXPR_DISTINCT":
      case "AEXPR_NOT_DISTINCT": {
        const op = this.readSingleName(payload.name);
        if (op !== "=") reject("OPERATOR_NOT_ALLOWED", "operator is not allowed");
        if (payload.lexpr === undefined || payload.rexpr === undefined) {
          reject("UNKNOWN_NODE", "invalid expression");
        }
        this.visitExpr(payload.lexpr);
        this.visitExpr(payload.rexpr);
        return;
      }
      case "AEXPR_NULLIF": {
        this.readSingleName(payload.name);
        if (payload.lexpr === undefined || payload.rexpr === undefined) {
          reject("UNKNOWN_NODE", "invalid expression");
        }
        this.visitExpr(payload.lexpr);
        this.visitExpr(payload.rexpr);
        return;
      }
      default:
        return reject("OPERATOR_NOT_ALLOWED", "operator expression is not allowed");
    }
  }

  private visitBoolExpr(payload: JsonObject): void {
    this.assertFields("BoolExpr", payload, ["args", "boolop"]);
    const boolop = payload.boolop;
    if (typeof boolop !== "string" || !BOOL_OPS.has(boolop)) {
      reject("UNKNOWN_NODE", "boolean operator is not allowed");
    }
    if (!isArray(payload.args) || payload.args.length === 0) {
      reject("UNKNOWN_NODE", "invalid boolean expression");
    }
    for (const arg of payload.args) this.visitExpr(arg);
  }

  private visitNullTest(payload: JsonObject): void {
    this.assertFields("NullTest", payload, ["arg", "nulltesttype", "argisrow"]);
    if (payload.argisrow !== undefined && typeof payload.argisrow !== "boolean") {
      reject("UNKNOWN_NODE", "invalid NULL test");
    }
    if (payload.argisrow === true) {
      reject("WHOLE_ROW_REFERENCE", "row-valued NULL tests are not allowed");
    }
    if (typeof payload.nulltesttype !== "string" || !NULL_TESTS.has(payload.nulltesttype)) {
      reject("UNKNOWN_NODE", "invalid NULL test");
    }
    if (payload.arg === undefined) reject("UNKNOWN_NODE", "invalid NULL test");
    this.visitExpr(payload.arg);
  }

  private visitBooleanTest(payload: JsonObject): void {
    this.assertFields("BooleanTest", payload, ["arg", "booltesttype"]);
    if (typeof payload.booltesttype !== "string" || !BOOL_TESTS.has(payload.booltesttype)) {
      reject("UNKNOWN_NODE", "invalid boolean test");
    }
    if (payload.arg === undefined) reject("UNKNOWN_NODE", "invalid boolean test");
    this.visitExpr(payload.arg);
  }

  private validateTypeName(value: unknown): void {
    if (!isRecord(value)) reject("UNKNOWN_NODE", "invalid type name");
    this.assertFields("TypeName", value, [
      "names",
      "typemod",
      "typmods",
      "arrayBounds",
      "setof",
      "pct_type",
    ]);
    if (value.setof !== undefined) {
      if (typeof value.setof !== "boolean") reject("UNKNOWN_NODE", "invalid type name");
      if (value.setof) reject("TYPE_NOT_ALLOWED", "SETOF types are not allowed");
    }
    if (value.pct_type !== undefined) {
      if (typeof value.pct_type !== "boolean") reject("UNKNOWN_NODE", "invalid type name");
      if (value.pct_type) reject("TYPE_NOT_ALLOWED", "table column types are not allowed");
    }
    if (value.arrayBounds !== undefined) reject("TYPE_NOT_ALLOWED", "array types are not allowed");
    if (value.typemod !== undefined && typeof value.typemod !== "number") {
      reject("UNKNOWN_NODE", "invalid type modifier");
    }
    if (value.typmods !== undefined) {
      if (!isArray(value.typmods)) reject("UNKNOWN_NODE", "invalid type modifiers");
      for (const mod of value.typmods) this.visitExpr(mod);
    }
    const names = this.readStringArray(value.names);
    if (names.length === 1) {
      const base = names[0];
      if (base !== undefined && ALLOWED_TYPES.has(base)) return;
      if (base !== undefined && this.relations.has(`${this.policy.policy.defaultSchema}.${base}`)) {
        reject("WHOLE_ROW_REFERENCE", "casts to row types are not allowed");
      }
      reject("TYPE_NOT_ALLOWED", "type is not allowed");
    }
    if (names.length === 2) {
      const [schema, base] = names;
      if (schema === "pg_catalog" && base !== undefined && ALLOWED_TYPES.has(base)) return;
      if (schema !== undefined && base !== undefined && this.relations.has(`${schema}.${base}`)) {
        reject("WHOLE_ROW_REFERENCE", "casts to row types are not allowed");
      }
      reject("TYPE_NOT_ALLOWED", "type is not allowed");
    }
    reject("TYPE_NOT_ALLOWED", "type is not allowed");
  }

  private visitTypeCast(payload: JsonObject): void {
    this.assertFields("TypeCast", payload, ["arg", "typeName"]);
    if (payload.typeName === undefined) reject("UNKNOWN_NODE", "cast has no type");
    this.validateTypeName(payload.typeName);
    if (payload.arg === undefined) reject("UNKNOWN_NODE", "cast has no expression");
    this.visitExpr(payload.arg);
  }

  private visitFuncCall(payload: JsonObject): void {
    this.assertFields("FuncCall", payload, [
      "funcname",
      "args",
      "agg_order",
      "agg_filter",
      "over",
      "agg_within_group",
      "agg_star",
      "agg_distinct",
      "func_variadic",
      "funcformat",
    ]);
    const funcname = this.readStringArray(payload.funcname);
    let name: string | undefined;
    if (funcname.length === 1) name = funcname[0];
    else if (funcname.length === 2 && funcname[0] === "pg_catalog") name = funcname[1];
    if (name === undefined) {
      reject("FUNCTION_NOT_ALLOWED", "only pg_catalog functions are allowed");
    }
    if (!this.allowedFunctions.has(name)) {
      reject("FUNCTION_NOT_ALLOWED", "function is not allowed");
    }
    if (payload.agg_star === true) reject("STAR_NOT_ALLOWED", "star is not allowed; name columns");
    if (payload.agg_star !== undefined && typeof payload.agg_star !== "boolean") {
      reject("UNKNOWN_NODE", "invalid function call");
    }
    for (const flag of ["agg_distinct", "agg_within_group", "func_variadic"] as const) {
      if (payload[flag] !== undefined && typeof payload[flag] !== "boolean") {
        reject("UNKNOWN_NODE", "invalid function call");
      }
    }
    if (payload.func_variadic === true) {
      reject("FUNCTION_NOT_ALLOWED", "variadic function calls are not allowed");
    }
    if (payload.funcformat !== undefined) {
      if (typeof payload.funcformat !== "string" || !ALLOWED_FUNC_FORMATS.has(payload.funcformat)) {
        reject("FUNCTION_NOT_ALLOWED", "function call form is not allowed");
      }
    }
    if (payload.args !== undefined) {
      if (!isArray(payload.args)) reject("UNKNOWN_NODE", "invalid function arguments");
      for (const arg of payload.args) this.visitExpr(arg);
    }
    if (payload.agg_order !== undefined) {
      if (!isArray(payload.agg_order)) reject("UNKNOWN_NODE", "invalid aggregate ORDER BY");
      for (const item of payload.agg_order) {
        this.visitSortBy(item, undefined, undefined, "expr");
      }
    }
    if (payload.agg_filter !== undefined) this.visitExpr(payload.agg_filter);
    if (payload.over !== undefined) this.visitWindowDef(payload.over);
  }

  private visitWindowDef(value: unknown): void {
    if (!isRecord(value)) reject("UNKNOWN_NODE", "invalid window definition");
    this.assertFields("WindowDef", value, [
      "name",
      "refname",
      "partitionClause",
      "orderClause",
      "frameOptions",
      "startOffset",
      "endOffset",
      "run_condition",
    ]);
    if (
      value.name !== undefined ||
      value.refname !== undefined ||
      value.startOffset !== undefined ||
      value.endOffset !== undefined ||
      value.run_condition !== undefined
    ) {
      reject("WINDOW_NOT_ALLOWED", "named windows and frame clauses are not allowed");
    }
    if (value.frameOptions !== undefined) {
      if (typeof value.frameOptions !== "number") reject("UNKNOWN_NODE", "invalid window frame");
      if (value.frameOptions !== DEFAULT_WINDOW_FRAME_OPTIONS) {
        reject("WINDOW_NOT_ALLOWED", "window frame clauses are not allowed");
      }
    }
    if (value.partitionClause !== undefined) {
      if (!isArray(value.partitionClause)) reject("UNKNOWN_NODE", "invalid PARTITION BY");
      for (const item of value.partitionClause) this.visitExpr(item);
    }
    if (value.orderClause !== undefined) {
      if (!isArray(value.orderClause)) reject("UNKNOWN_NODE", "invalid window ORDER BY");
      for (const item of value.orderClause) {
        this.visitSortBy(item, undefined, undefined, "expr");
      }
    }
  }

  private visitCoalesceExpr(payload: JsonObject): void {
    this.assertFields("CoalesceExpr", payload, ["args"]);
    if (!isArray(payload.args) || payload.args.length === 0) {
      reject("UNKNOWN_NODE", "invalid COALESCE");
    }
    for (const arg of payload.args) this.visitExpr(arg);
  }

  private visitMinMaxExpr(payload: JsonObject): void {
    this.assertFields("MinMaxExpr", payload, ["op", "args"]);
    if (payload.op !== "IS_GREATEST" && payload.op !== "IS_LEAST") {
      reject("UNKNOWN_NODE", "invalid GREATEST/LEAST");
    }
    if (!isArray(payload.args) || payload.args.length === 0) {
      reject("UNKNOWN_NODE", "invalid GREATEST/LEAST");
    }
    for (const arg of payload.args) this.visitExpr(arg);
  }

  private visitCaseExpr(payload: JsonObject): void {
    this.assertFields("CaseExpr", payload, ["arg", "args", "defresult"]);
    if (payload.arg !== undefined) this.visitExpr(payload.arg);
    if (!isArray(payload.args)) reject("UNKNOWN_NODE", "invalid CASE");
    for (const item of payload.args) {
      const wrapped = wrapOf(item);
      if (wrapped === undefined || wrapped.type !== "CaseWhen") {
        reject("UNKNOWN_NODE", "invalid CASE branch");
      }
      this.assertFields("CaseWhen", wrapped.payload, ["expr", "result"]);
      if (wrapped.payload.expr === undefined || wrapped.payload.result === undefined) {
        reject("UNKNOWN_NODE", "invalid CASE branch");
      }
      this.visitExpr(wrapped.payload.expr);
      this.visitExpr(wrapped.payload.result);
    }
    if (payload.defresult !== undefined) this.visitExpr(payload.defresult);
  }

  private visitSqlValueFunction(payload: JsonObject): void {
    this.assertFields("SQLValueFunction", payload, ["op", "typmod"]);
    if (typeof payload.op !== "string" || !ALLOWED_SQL_VALUE_FUNCTIONS.has(payload.op)) {
      reject("FUNCTION_NOT_ALLOWED", "keyword value is not allowed");
    }
    if (payload.typmod !== undefined && typeof payload.typmod !== "number") {
      reject("UNKNOWN_NODE", "invalid keyword value");
    }
  }

  private visitSubLink(payload: JsonObject): void {
    this.assertFields("SubLink", payload, [
      "subLinkType",
      "subLinkId",
      "testexpr",
      "operName",
      "subselect",
    ]);
    if (typeof payload.subLinkType !== "string" || !SUBQUERY_TYPES.has(payload.subLinkType)) {
      reject("UNKNOWN_NODE", "subquery type is not allowed");
    }
    if (payload.subLinkId !== undefined && typeof payload.subLinkId !== "number") {
      reject("UNKNOWN_NODE", "invalid subquery");
    }
    if (payload.operName !== undefined) {
      const op = this.readSingleName(payload.operName);
      if (!COMPARISON_OPERATORS.has(op)) {
        reject("OPERATOR_NOT_ALLOWED", "operator is not allowed");
      }
    }
    if (payload.testexpr !== undefined) this.visitExpr(payload.testexpr);
    const query = wrapOf(payload.subselect);
    if (query === undefined || query.type !== "SelectStmt") {
      reject("NOT_SELECT", "a subquery must be a SELECT");
    }
    this.enterSubquery();
    try {
      this.visitSelect(query.payload, { maskedDirectAllowed: false, isTopLevel: false });
    } finally {
      this.leaveSubquery();
    }
  }

  private visitArrayExpr(payload: JsonObject): void {
    this.assertFields("A_ArrayExpr", payload, ["elements", "list_start", "list_end"]);
    if (!isArray(payload.elements)) reject("UNKNOWN_NODE", "invalid array");
    if (payload.elements.length > VALIDATOR_LIMITS.maxArrayElements) {
      reject("COMPLEXITY_LIMIT", "array literal is too large");
    }
    for (const element of payload.elements) this.visitExpr(element);
  }

  private visitIndirection(payload: JsonObject): void {
    this.assertFields("A_Indirection", payload, ["arg", "indirection"]);
    if (payload.arg === undefined) reject("UNKNOWN_NODE", "invalid indirection");
    this.visitExpr(payload.arg);
    if (!isArray(payload.indirection) || payload.indirection.length === 0) {
      reject("UNKNOWN_NODE", "invalid indirection");
    }
    for (const item of payload.indirection) {
      const wrapped = wrapOf(item);
      if (wrapped === undefined) reject("UNKNOWN_NODE", "invalid indirection");
      if (wrapped.type === "String") {
        reject("WHOLE_ROW_REFERENCE", "field selection is not allowed");
      }
      if (wrapped.type !== "A_Indices") {
        reject("UNKNOWN_NODE", "invalid indirection");
      }
      this.assertFields("A_Indices", wrapped.payload, ["uidx", "lidx", "is_slice"]);
      if (wrapped.payload.is_slice !== undefined) {
        if (typeof wrapped.payload.is_slice !== "boolean") {
          reject("UNKNOWN_NODE", "invalid subscript");
        }
        if (wrapped.payload.is_slice) reject("UNKNOWN_NODE", "array slices are not allowed");
      }
      if (wrapped.payload.uidx === undefined && wrapped.payload.lidx === undefined) {
        reject("UNKNOWN_NODE", "invalid subscript");
      }
      if (wrapped.payload.uidx !== undefined) this.visitExpr(wrapped.payload.uidx);
      if (wrapped.payload.lidx !== undefined) this.visitExpr(wrapped.payload.lidx);
    }
  }

  private visitRowExpr(payload: JsonObject): void {
    this.assertFields("RowExpr", payload, ["args", "row_format", "colnames"]);
    if (payload.colnames !== undefined) reject("UNKNOWN_NODE", "ROW column names are not allowed");
    if (payload.row_format !== undefined && typeof payload.row_format !== "string") {
      reject("UNKNOWN_NODE", "invalid row expression");
    }
    if (!isArray(payload.args)) reject("UNKNOWN_NODE", "invalid row expression");
    for (const arg of payload.args) this.visitExpr(arg);
    reject("TYPE_NOT_ALLOWED", "row constructors are not allowed");
  }
}

/** Validate one wrapped statement AST against a compiled policy. */
export function validateAst(stmt: unknown, policy: CompiledPolicy): ValidationResult {
  try {
    const validator = new Validator(policy);
    const result = validator.run(stmt);
    return {
      ok: true,
      referencedRelations: result.referencedRelations,
      referencedColumns: result.referencedColumns,
      outputColumns: result.outputs.map(toOutputColumn),
      fingerprint: fingerprintStatement(stmt),
    };
  } catch (error) {
    if (error instanceof RejectError) {
      return failure(error.code, error.message);
    }
    return failure("UNKNOWN_NODE", "query could not be validated");
  }
}

/** Validate one SQL string against a compiled policy. The SQL text is never changed. */
export function validateSql(sql: string, policy: CompiledPolicy): ValidationResult {
  if (typeof sql !== "string") return failure("PARSE_ERROR", "query text must be a string");
  if (sql.trim().length === 0) return failure("EMPTY_QUERY", "query text is empty");
  if (sql.length > policy.limits.maxQueryChars) {
    return failure("QUERY_TOO_LONG", "query text is too long");
  }
  if (sql.includes("\u0000")) return failure("NUL_BYTE", "query text contains a NUL byte");
  if (!sql.isWellFormed())
    return failure("INVALID_UNICODE", "query text is not well-formed Unicode");

  let parsed: unknown;
  try {
    parsed = parseSqlAst(sql);
  } catch {
    return failure("PARSE_ERROR", "query could not be parsed");
  }
  if (!isRecord(parsed)) return failure("PARSE_ERROR", "query could not be parsed");
  const stmts = parsed.stmts;
  if (!isArray(stmts)) return failure("PARSE_ERROR", "query could not be parsed");
  if (stmts.length === 0) return failure("PARSE_ERROR", "no statement found");
  if (stmts.length > 1) return failure("MULTI_STATEMENT", "only one statement is allowed");
  const rawStmt = stmts[0];
  if (!isRecord(rawStmt)) return failure("PARSE_ERROR", "query could not be parsed");
  for (const key of Object.keys(rawStmt)) {
    if (key !== "stmt" && key !== "stmt_location" && key !== "stmt_len") {
      return failure("UNKNOWN_NODE", `field "${key}" is not allowed on RawStmt`);
    }
  }
  return validateAst(rawStmt.stmt, policy);
}
