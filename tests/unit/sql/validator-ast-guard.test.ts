import { describe, expect, it } from "vitest";

import type { CompiledPolicy } from "../../../src/policy/index.js";
import { validateAst, validateSql } from "../../../src/sql/validator/index.js";
import { validatorPolicy } from "../../support/validator-fixtures.js";

const policy = validatorPolicy();

const str = (value: string): unknown => ({ String: { sval: value } });
const int = (value: number): unknown => ({ A_Const: { ival: value === 0 ? {} : { ival: value } } });
const text = (value: string): unknown => ({ A_Const: { sval: { sval: value } } });
const list = (items: unknown[]): unknown => ({ List: { items } });

const selectPayload = (extra: Record<string, unknown>): Record<string, unknown> => ({
  targetList: [{ ResTarget: { val: text("x") } }],
  op: "SETOP_NONE",
  limitOption: "LIMIT_OPTION_DEFAULT",
  ...extra,
});
const select = (extra: Record<string, unknown>): unknown => ({ SelectStmt: selectPayload(extra) });
const asExpr = (val: unknown): unknown => select({ targetList: [{ ResTarget: { val } }] });

const rv = (relname: string, extra: Record<string, unknown> = {}): unknown => ({
  RangeVar: { relname, ...extra },
});

const derived = (subquery: Record<string, unknown>): unknown =>
  select({
    targetList: [{ ResTarget: { val: { ColumnRef: { fields: [str("v"), str("column1")] } } } }],
    fromClause: [
      {
        RangeSubselect: {
          alias: { aliasname: "v" },
          subquery: { SelectStmt: subquery },
        },
      },
    ],
  });

function expectReject(stmt: unknown, code: string): void {
  const result = validateAst(stmt, policy);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected rejection");
  expect(result.code, JSON.stringify(stmt)).toBe(code);
}

function expectOk(stmt: unknown): void {
  const result = validateAst(stmt, policy);
  expect(result.ok).toBe(true);
}

function expectSql(sql: string, code: string): void {
  const result = validateSql(sql, policy);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected rejection");
  expect(result.code, sql).toBe(code);
}

function expectSqlOk(sql: string): void {
  const result = validateSql(sql, policy);
  expect(result.ok).toBe(true);
}

describe("validator crafted AST guards", () => {
  it("rejects malformed constants and accepts valid constant forms", () => {
    const bad: [unknown, string][] = [
      [{ A_Const: {} }, "UNKNOWN_NODE"],
      [{ A_Const: { isnull: "x" } }, "UNKNOWN_NODE"],
      [{ A_Const: { isnull: true, ival: { ival: 1 } } }, "UNKNOWN_NODE"],
      [{ A_Const: { isnull: false } }, "UNKNOWN_NODE"],
      [{ A_Const: { sval: "x" } }, "UNKNOWN_NODE"],
      [{ A_Const: { ival: { ival: "x" } } }, "UNKNOWN_NODE"],
      [{ A_Const: { ival: { other: 1 } } }, "UNKNOWN_NODE"],
      [{ A_Const: { fval: { fval: 5 } } }, "UNKNOWN_NODE"],
      [{ A_Const: { fval: { fval: [] } } }, "UNKNOWN_NODE"],
      [{ A_Const: { sval: { sval: 5 } } }, "UNKNOWN_NODE"],
      [{ A_Const: { boolval: { boolval: "x" } } }, "UNKNOWN_NODE"],
      [{ A_Const: { bitstr: {} } }, "UNKNOWN_NODE"],
    ];
    for (const [node, code] of bad) expectReject(asExpr(node), code);

    const good = [
      { A_Const: { isnull: true } },
      { A_Const: { boolval: {} } },
      { A_Const: { fval: {} } },
      { A_Const: { sval: {} } },
      { A_Const: { ival: {} } },
      { A_Const: { sval: { sval: "x" } } },
    ];
    for (const node of good) expectOk(asExpr(node));
  });

  it("handles malformed operator expressions", () => {
    const bad: [unknown, string][] = [
      [{ A_Expr: { kind: "BAD", name: [str("=")] } }, "OPERATOR_NOT_ALLOWED"],
      [{ A_Expr: { kind: 5, name: [str("=")] } }, "UNKNOWN_NODE"],
      [
        { A_Expr: { kind: "AEXPR_OP", name: [str("~")], rexpr: text("x") } },
        "OPERATOR_NOT_ALLOWED",
      ],
      [{ A_Expr: { kind: "AEXPR_OP", name: [str("+")] } }, "UNKNOWN_NODE"],
      [{ A_Expr: { kind: "AEXPR_OP", name: [] } }, "OPERATOR_NOT_ALLOWED"],
      [{ A_Expr: { kind: "AEXPR_OP", name: "=" } }, "UNKNOWN_NODE"],
      [{ A_Expr: { kind: "AEXPR_OP", name: [{ Integer: { ival: 1 } }] } }, "UNKNOWN_NODE"],
      [{ A_Expr: { kind: "AEXPR_OP", name: [{ String: { other: 1 } }] } }, "UNKNOWN_NODE"],
      [{ A_Expr: { kind: "AEXPR_OP", name: [{ String: { sval: 5 } }] } }, "UNKNOWN_NODE"],
      [{ A_Expr: { kind: "AEXPR_OP", name: [str("+")], lexpr: text("1") } }, "UNKNOWN_NODE"],
      [
        { A_Expr: { kind: "AEXPR_OP", name: [str("&")], lexpr: text("a"), rexpr: text("b") } },
        "OPERATOR_NOT_ALLOWED",
      ],
      [{ A_Expr: { kind: "AEXPR_OP_ANY", name: [str("~~")] } }, "OPERATOR_NOT_ALLOWED"],
      [{ A_Expr: { kind: "AEXPR_OP_ANY", name: [str("=")] } }, "UNKNOWN_NODE"],
      [{ A_Expr: { kind: "AEXPR_LIKE", name: [str("+")] } }, "OPERATOR_NOT_ALLOWED"],
      [{ A_Expr: { kind: "AEXPR_LIKE", name: [str("~~")] } }, "UNKNOWN_NODE"],
      [
        { A_Expr: { kind: "AEXPR_IN", name: [str("+")], lexpr: text("a") } },
        "OPERATOR_NOT_ALLOWED",
      ],
      [{ A_Expr: { kind: "AEXPR_IN", name: [] } }, "UNKNOWN_NODE"],
      [{ A_Expr: { kind: "AEXPR_IN", name: [str("=")], rexpr: list([]) } }, "UNKNOWN_NODE"],
      [{ A_Expr: { kind: "AEXPR_IN", name: [str("=")], lexpr: text("a") } }, "UNKNOWN_NODE"],
      [
        { A_Expr: { kind: "AEXPR_IN", name: [str("=")], lexpr: text("a"), rexpr: text("x") } },
        "UNKNOWN_NODE",
      ],
      [{ A_Expr: { kind: "AEXPR_IN", name: [str("=")], rexpr: list([int(1)]) } }, "UNKNOWN_NODE"],
      [
        { A_Expr: { kind: "AEXPR_BETWEEN", name: [str("BETWEEN")], lexpr: text("a") } },
        "UNKNOWN_NODE",
      ],
      [
        {
          A_Expr: {
            kind: "AEXPR_BETWEEN",
            name: [str("BETWEEN")],
            lexpr: text("a"),
            rexpr: list([int(1)]),
          },
        },
        "UNKNOWN_NODE",
      ],
      [
        {
          A_Expr: { kind: "AEXPR_DISTINCT", name: [str("<>")], lexpr: text("a"), rexpr: text("b") },
        },
        "OPERATOR_NOT_ALLOWED",
      ],
      [{ A_Expr: { kind: "AEXPR_DISTINCT", name: [str("=")], lexpr: text("a") } }, "UNKNOWN_NODE"],
      [{ A_Expr: { kind: "AEXPR_NULLIF", name: [str("=")], lexpr: text("a") } }, "UNKNOWN_NODE"],
      [{ A_Expr: { kind: "AEXPR_SIMILAR", name: [str("=")] } }, "OPERATOR_NOT_ALLOWED"],
    ];
    for (const [node, code] of bad) expectReject(asExpr(node), code);

    const good = [
      { A_Expr: { kind: "AEXPR_OP", name: [str("+")], rexpr: text("1") } },
      { A_Expr: { kind: "AEXPR_OP_ANY", name: [str("=")], lexpr: text("a"), rexpr: text("b") } },
      {
        A_Expr: {
          kind: "AEXPR_BETWEEN",
          name: [str("BETWEEN")],
          lexpr: text("a"),
          rexpr: list([int(1), int(2)]),
        },
      },
      {
        A_Expr: {
          kind: "AEXPR_NOT_DISTINCT",
          name: [str("=")],
          lexpr: text("a"),
          rexpr: text("b"),
        },
      },
      { A_Expr: { kind: "AEXPR_NULLIF", name: [str("=")], lexpr: text("a"), rexpr: text("b") } },
      { A_Expr: { kind: "AEXPR_IN", name: [str("=")], lexpr: text("a"), rexpr: list([int(1)]) } },
    ];
    for (const node of good) expectOk(asExpr(node));
  });

  it("handles malformed boolean, null and boolean tests", () => {
    const bad: [unknown, string][] = [
      [{ BoolExpr: { boolop: "BAD", args: [text("x")] } }, "UNKNOWN_NODE"],
      [{ BoolExpr: { boolop: 5, args: [text("x")] } }, "UNKNOWN_NODE"],
      [{ BoolExpr: { boolop: "AND_EXPR" } }, "UNKNOWN_NODE"],
      [{ BoolExpr: { boolop: "AND_EXPR", args: [] } }, "UNKNOWN_NODE"],
      [{ NullTest: { arg: text("x"), nulltesttype: "IS_NULL", argisrow: "x" } }, "UNKNOWN_NODE"],
      [
        { NullTest: { arg: text("x"), nulltesttype: "IS_NULL", argisrow: true } },
        "WHOLE_ROW_REFERENCE",
      ],
      [{ NullTest: { arg: text("x"), nulltesttype: "BAD" } }, "UNKNOWN_NODE"],
      [{ NullTest: { arg: text("x"), nulltesttype: 5 } }, "UNKNOWN_NODE"],
      [{ NullTest: { nulltesttype: "IS_NULL" } }, "UNKNOWN_NODE"],
      [{ BooleanTest: { arg: text("x"), booltesttype: "BAD" } }, "UNKNOWN_NODE"],
      [{ BooleanTest: { arg: text("x"), booltesttype: 5 } }, "UNKNOWN_NODE"],
      [{ BooleanTest: { booltesttype: "IS_TRUE" } }, "UNKNOWN_NODE"],
    ];
    for (const [node, code] of bad) expectReject(asExpr(node), code);

    expectOk(asExpr({ BoolExpr: { boolop: "NOT_EXPR", args: [text("x")] } }));
    expectOk(asExpr({ NullTest: { arg: text("x"), nulltesttype: "IS_NOT_NULL" } }));
    expectOk(asExpr({ BooleanTest: { arg: text("x"), booltesttype: "IS_TRUE" } }));
  });

  it("handles malformed type names and casts", () => {
    const tc = (typeName: unknown, arg: unknown = text("1")): unknown => ({
      TypeCast: { arg, typeName },
    });
    const name = (extra: Record<string, unknown>): unknown => ({ names: [str("text")], ...extra });
    const bad: [unknown, string][] = [
      [{ TypeCast: { arg: text("1") } }, "UNKNOWN_NODE"],
      [{ TypeCast: { typeName: name({}) } }, "UNKNOWN_NODE"],
      [{ TypeCast: { typeName: "text", arg: text("1") } }, "UNKNOWN_NODE"],
      [tc(name({ extra: 1 })), "UNKNOWN_NODE"],
      [tc(name({ setof: "x" })), "UNKNOWN_NODE"],
      [tc(name({ setof: true })), "TYPE_NOT_ALLOWED"],
      [tc(name({ pct_type: "x" })), "UNKNOWN_NODE"],
      [tc(name({ pct_type: true })), "TYPE_NOT_ALLOWED"],
      [tc(name({ arrayBounds: [] })), "TYPE_NOT_ALLOWED"],
      [tc(name({ typemod: "x" })), "UNKNOWN_NODE"],
      [tc(name({ typmods: "x" })), "UNKNOWN_NODE"],
      [tc({ names: [] }), "TYPE_NOT_ALLOWED"],
      [tc({ names: [str("other"), str("customers")] }), "TYPE_NOT_ALLOWED"],
      [tc({ names: [str("public"), str("customers")] }), "WHOLE_ROW_REFERENCE"],
      [tc({ names: [str("text"), str("extra"), str("more")] }), "TYPE_NOT_ALLOWED"],
      [tc({ names: [str("pg_catalog"), str("text"), str("extra")] }), "TYPE_NOT_ALLOWED"],
      [tc({ names: [str("float8")] }), "TYPE_NOT_ALLOWED"],
    ];
    for (const [node, code] of bad) expectReject(asExpr(node), code);

    const good = [
      tc({ names: [str("pg_catalog"), str("text")] }),
      tc(name({ setof: false })),
      tc(name({ typemod: -1 })),
      tc(name({ typmods: [int(10)] })),
      tc(name({})),
    ];
    for (const node of good) expectOk(asExpr(node));
  });

  it("handles malformed function calls and windows", () => {
    const fc = (extra: Record<string, unknown>): unknown => ({
      FuncCall: { funcname: [str("abs")], ...extra },
    });
    const bad: [unknown, string][] = [
      [{ FuncCall: { funcname: [] } }, "FUNCTION_NOT_ALLOWED"],
      [{ FuncCall: { funcname: [str("public"), str("abs")] } }, "FUNCTION_NOT_ALLOWED"],
      [{ FuncCall: { funcname: "abs" } }, "UNKNOWN_NODE"],
      [{ FuncCall: {} }, "UNKNOWN_NODE"],
      [fc({ name: "x" }), "UNKNOWN_NODE"],
      [fc({ agg_star: "x" }), "UNKNOWN_NODE"],
      [fc({ agg_distinct: "x" }), "UNKNOWN_NODE"],
      [fc({ agg_within_group: "x" }), "UNKNOWN_NODE"],
      [fc({ func_variadic: "x" }), "UNKNOWN_NODE"],
      [fc({ func_variadic: true }), "FUNCTION_NOT_ALLOWED"],
      [fc({ funcformat: "BAD" }), "FUNCTION_NOT_ALLOWED"],
      [fc({ funcformat: 5 }), "FUNCTION_NOT_ALLOWED"],
      [fc({ args: "x" }), "UNKNOWN_NODE"],
      [fc({ agg_order: "x" }), "UNKNOWN_NODE"],
      [fc({ agg_order: [text("x")] }), "UNKNOWN_NODE"],
      [fc({ over: "x" }), "UNKNOWN_NODE"],
      [fc({ over: { extra: 1 } }), "UNKNOWN_NODE"],
      [fc({ over: { frameOptions: "x" } }), "UNKNOWN_NODE"],
      [fc({ over: { frameOptions: 0 } }), "WINDOW_NOT_ALLOWED"],
      [fc({ over: { partitionClause: "x" } }), "UNKNOWN_NODE"],
      [fc({ over: { orderClause: "x" } }), "UNKNOWN_NODE"],
      [fc({ over: { name: "w" } }), "WINDOW_NOT_ALLOWED"],
      [fc({ over: { refname: "w" } }), "WINDOW_NOT_ALLOWED"],
      [fc({ over: { startOffset: text("1") } }), "WINDOW_NOT_ALLOWED"],
      [fc({ over: { endOffset: text("1") } }), "WINDOW_NOT_ALLOWED"],
      [fc({ over: { run_condition: {} } }), "WINDOW_NOT_ALLOWED"],
    ];
    for (const [node, code] of bad) expectReject(asExpr(node), code);

    const good = [
      fc({}),
      fc({ funcformat: "COERCE_EXPLICIT_CALL", args: [text("1")] }),
      fc({ agg_order: [] }),
      fc({ agg_order: [{ SortBy: { node: text("a"), sortby_dir: "SORTBY_ASC" } }] }),
      fc({ agg_filter: text("x") }),
      fc({
        over: {
          partitionClause: [text("a")],
          orderClause: [{ SortBy: { node: text("a"), sortby_nulls: "SORTBY_NULLS_LAST" } }],
        },
      }),
    ];
    for (const node of good) expectOk(asExpr(node));
  });

  it("handles malformed COALESCE, GREATEST, CASE and SQL value functions", () => {
    const bad: [unknown, string][] = [
      [{ CoalesceExpr: {} }, "UNKNOWN_NODE"],
      [{ CoalesceExpr: { args: [] } }, "UNKNOWN_NODE"],
      [{ MinMaxExpr: { op: "BAD", args: [text("a")] } }, "UNKNOWN_NODE"],
      [{ MinMaxExpr: { op: "IS_GREATEST", args: "x" } }, "UNKNOWN_NODE"],
      [{ MinMaxExpr: { op: "IS_GREATEST", args: [] } }, "UNKNOWN_NODE"],
      [{ CaseExpr: { args: "x" } }, "UNKNOWN_NODE"],
      [{ CaseExpr: { args: [{}] } }, "UNKNOWN_NODE"],
      [{ CaseExpr: { args: [{ CaseWhen: { expr: text("a") } }] } }, "UNKNOWN_NODE"],
      [
        { CaseExpr: { args: [{ CaseWhen: { expr: text("a"), result: text("b"), extra: 1 } }] } },
        "UNKNOWN_NODE",
      ],
      [{ SQLValueFunction: { op: "BAD" } }, "FUNCTION_NOT_ALLOWED"],
      [{ SQLValueFunction: { op: 5 } }, "FUNCTION_NOT_ALLOWED"],
      [{ SQLValueFunction: { op: "SVFOP_CURRENT_DATE", typmod: "x" } }, "UNKNOWN_NODE"],
    ];
    for (const [node, code] of bad) expectReject(asExpr(node), code);

    const good = [
      { CoalesceExpr: { args: [text("a")] } },
      { MinMaxExpr: { op: "IS_LEAST", args: [text("a")] } },
      { CaseExpr: { args: [{ CaseWhen: { expr: text("a"), result: text("b") } }] } },
      { CaseExpr: { arg: text("a"), args: [] } },
      { SQLValueFunction: { op: "SVFOP_CURRENT_DATE", typmod: 0 } },
    ];
    for (const node of good) expectOk(asExpr(node));
  });

  it("handles malformed subqueries, arrays, indirection and rows", () => {
    const sub = { SelectStmt: selectPayload({}) };
    const sl = (extra: Record<string, unknown>): unknown => ({
      SubLink: { subselect: sub, ...extra },
    });
    const bad: [unknown, string][] = [
      [sl({ subLinkType: "BAD" }), "UNKNOWN_NODE"],
      [sl({ subLinkType: "EXPR_SUBLINK", subLinkId: "x" }), "UNKNOWN_NODE"],
      [sl({ subLinkType: "EXPR_SUBLINK", operName: [str("+")] }), "OPERATOR_NOT_ALLOWED"],
      [sl({ subLinkType: "EXPR_SUBLINK", operName: [str("="), str("x")] }), "UNKNOWN_NODE"],
      [sl({ subLinkType: "EXPR_SUBLINK", operName: "=" }), "UNKNOWN_NODE"],
      [{ SubLink: { subLinkType: "EXPR_SUBLINK" } }, "NOT_SELECT"],
      [{ SubLink: { subLinkType: "EXPR_SUBLINK", subselect: { InsertStmt: {} } } }, "NOT_SELECT"],
      [{ A_ArrayExpr: {} }, "UNKNOWN_NODE"],
      [{ A_ArrayExpr: { elements: "x" } }, "UNKNOWN_NODE"],
      [{ A_Indirection: { indirection: [{ String: { sval: "a" } }] } }, "UNKNOWN_NODE"],
      [{ A_Indirection: { arg: text("a") } }, "UNKNOWN_NODE"],
      [{ A_Indirection: { arg: text("a"), indirection: [] } }, "UNKNOWN_NODE"],
      [{ A_Indirection: { arg: text("a"), indirection: ["x"] } }, "UNKNOWN_NODE"],
      [{ A_Indirection: { arg: text("a"), indirection: [str("foo")] } }, "WHOLE_ROW_REFERENCE"],
      [
        { A_Indirection: { arg: text("a"), indirection: [{ A_Indices: { is_slice: "x" } }] } },
        "UNKNOWN_NODE",
      ],
      [
        { A_Indirection: { arg: text("a"), indirection: [{ A_Indices: { is_slice: true } }] } },
        "UNKNOWN_NODE",
      ],
      [{ A_Indirection: { arg: text("a"), indirection: [{ A_Indices: {} }] } }, "UNKNOWN_NODE"],
      [
        { A_Indirection: { arg: text("a"), indirection: [{ A_Indices: {}, extra: 1 }] } },
        "UNKNOWN_NODE",
      ],
      [{ RowExpr: { args: [text("a")], colnames: [str("x")] } }, "UNKNOWN_NODE"],
      [{ RowExpr: { args: [text("a")], row_format: 5 } }, "UNKNOWN_NODE"],
      [{ RowExpr: { args: "x" } }, "UNKNOWN_NODE"],
      [{ RowExpr: { args: [text("a")] } }, "TYPE_NOT_ALLOWED"],
    ];
    for (const [node, code] of bad) expectReject(asExpr(node), code);

    const good = [
      sl({ subLinkType: "EXPR_SUBLINK" }),
      sl({ subLinkType: "ANY_SUBLINK", operName: [str("=")], testexpr: text("a"), subLinkId: 0 }),
      { A_ArrayExpr: { elements: [text("a")] } },
      {
        A_Indirection: {
          arg: text("a"),
          indirection: [{ A_Indices: { uidx: int(1), lidx: int(0) } }],
        },
      },
    ];
    for (const node of good) expectOk(asExpr(node));
  });

  it("handles malformed SELECT clauses", () => {
    const bad: [unknown, string][] = [
      [{ SelectStmt: {} }, "UNKNOWN_NODE"],
      [{ SelectStmt: { op: "SETOP_NONE", limitOption: "LIMIT_OPTION_DEFAULT" } }, "UNKNOWN_NODE"],
      [select({ targetList: "x" }), "UNKNOWN_NODE"],
      [select({ targetList: [] }), "UNKNOWN_NODE"],
      [select({ fromClause: "x" }), "UNKNOWN_NODE"],
      [select({ windowClause: [] }), "WINDOW_NOT_ALLOWED"],
      [select({ distinctClause: [] }), "UNKNOWN_NODE"],
      [select({ distinctClause: "x" }), "UNKNOWN_NODE"],
      [select({ distinctClause: [text("x")] }), "DISTINCT_ON_NOT_ALLOWED"],
      [select({ groupClause: "x" }), "UNKNOWN_NODE"],
      [select({ groupClause: [{ A_Const: { ival: { ival: "x" } } }] }), "UNKNOWN_NODE"],
      [select({ sortClause: "x" }), "UNKNOWN_NODE"],
      [select({ sortClause: [{ SortBy: {} }] }), "UNKNOWN_NODE"],
      [select({ sortClause: ["x"] }), "UNKNOWN_NODE"],
      [
        select({ sortClause: [{ SortBy: { node: text("a"), sortby_dir: "BAD" } }] }),
        "UNKNOWN_NODE",
      ],
      [select({ sortClause: [{ SortBy: { node: text("a"), sortby_dir: 5 } }] }), "UNKNOWN_NODE"],
      [
        select({ sortClause: [{ SortBy: { node: text("a"), sortby_dir: "SORTBY_USING" } }] }),
        "OPERATOR_NOT_ALLOWED",
      ],
      [
        select({ sortClause: [{ SortBy: { node: text("a"), useOp: [] } }] }),
        "OPERATOR_NOT_ALLOWED",
      ],
      [
        select({ sortClause: [{ SortBy: { node: text("a"), sortby_nulls: "BAD" } }] }),
        "UNKNOWN_NODE",
      ],
      [select({ sortClause: [{ SortBy: { node: text("a"), sortby_nulls: 5 } }] }), "UNKNOWN_NODE"],
      [select({ sortClause: [{ SortBy: { node: text("a"), extra: 1 } }] }), "UNKNOWN_NODE"],
      [select({ limitCount: { A_Star: {} } }), "STAR_NOT_ALLOWED"],
      [select({ limitOffset: { A_Star: {} } }), "STAR_NOT_ALLOWED"],
      [select({ limitOption: "BAD" }), "UNKNOWN_NODE"],
      [select({ limitOption: 5 }), "UNKNOWN_NODE"],
      [{ SelectStmt: { ...selectPayload({}), op: "BAD" } }, "UNKNOWN_NODE"],
      [{ SelectStmt: { ...selectPayload({}), op: 5 } }, "UNKNOWN_NODE"],
      [select({ groupDistinct: "x" }), "UNKNOWN_NODE"],
      [select({ groupDistinct: true }), "GROUPING_NOT_ALLOWED"],
      [select({ larg: text("x") }), "UNKNOWN_NODE"],
      [select({ rarg: text("x") }), "UNKNOWN_NODE"],
      [select({ all: "x" }), "UNKNOWN_NODE"],
      [select({ extra: 1 }), "UNKNOWN_NODE"],
    ];
    for (const [stmt, code] of bad) expectReject(stmt, code);

    const good = [
      select({ distinctClause: [{}] }),
      select({ groupClause: [{ A_Const: { sval: { sval: "x" } } }] }),
      select({ groupClause: [int(1)] }),
      select({ sortClause: [{ SortBy: { node: text("a") } }] }),
      select({ sortClause: [{ SortBy: { node: int(1) } }] }),
      select({ limitOption: "LIMIT_OPTION_COUNT", limitCount: text("1") }),
      select({ all: true }),
      select({
        limitCount: text("1"),
        limitOffset: int(0),
        targetList: [{ ResTarget: { name: "a", val: text("x") } }],
      }),
    ];
    for (const stmt of good) expectOk(stmt);
  });

  it("handles malformed VALUES, set operations, WITH and select items", () => {
    const values = (extra: Record<string, unknown>): Record<string, unknown> => ({
      valuesLists: [list([text("a")])],
      op: "SETOP_NONE",
      limitOption: "LIMIT_OPTION_DEFAULT",
      ...extra,
    });
    const bad: [unknown, string][] = [
      [derived(values({ valuesLists: "x" })), "UNKNOWN_NODE"],
      [derived(values({ valuesLists: [] })), "UNKNOWN_NODE"],
      [derived(values({ valuesLists: ["x"] })), "UNKNOWN_NODE"],
      [derived(values({ valuesLists: [{ List: {} }] })), "UNKNOWN_NODE"],
      [derived(values({ valuesLists: [{ List: { items: [] } }] })), "UNKNOWN_NODE"],
      [derived(values({ valuesLists: [{ List: { items: "x" } }] })), "UNKNOWN_NODE"],
      [
        derived(
          values({
            valuesLists: [list([text("a")]), list([text("a"), text("b")])],
          }),
        ),
        "UNKNOWN_NODE",
      ],
      [derived(values({ targetList: [] })), "UNKNOWN_NODE"],
      [
        derived(values({ valuesLists: [{ List: { items: [text("a")], extra: 1 } }] })),
        "UNKNOWN_NODE",
      ],
      [derived(values({ limitCount: { A_Star: {} } })), "STAR_NOT_ALLOWED"],
      [derived(values({ limitOffset: { A_Star: {} } })), "STAR_NOT_ALLOWED"],
      [derived(values({ valuesLists: [{ List: { items: [text("a")] } }, "x"] })), "UNKNOWN_NODE"],
    ];
    for (const [stmt, code] of bad) expectReject(stmt, code);
    expectOk(derived(values({ limitCount: text("1"), limitOffset: int(0) })));

    const plain = (targetList: unknown[]): Record<string, unknown> => ({
      targetList,
      op: "SETOP_NONE",
      limitOption: "LIMIT_OPTION_DEFAULT",
    });
    const setop = (extra: Record<string, unknown>): unknown => ({
      SelectStmt: {
        op: "SETOP_UNION",
        larg: plain([{ ResTarget: { name: "a", val: text("x") } }]),
        rarg: plain([{ ResTarget: { name: "a", val: text("y") } }]),
        limitOption: "LIMIT_OPTION_DEFAULT",
        ...extra,
      },
    });
    const setBad: [unknown, string][] = [
      [setop({ targetList: [] }), "UNKNOWN_NODE"],
      [setop({ valuesLists: [] }), "UNKNOWN_NODE"],
      [setop({ groupDistinct: false }), "UNKNOWN_NODE"],
      [setop({ all: "x" }), "UNKNOWN_NODE"],
      [setop({ larg: "x" }), "UNKNOWN_NODE"],
      [setop({ rarg: undefined }), "UNKNOWN_NODE"],
      [
        setop({
          rarg: plain([
            { ResTarget: { name: "a", val: text("y") } },
            { ResTarget: { name: "b", val: text("z") } },
          ]),
        }),
        "COLUMN_DENIED",
      ],
      [setop({ distinctClause: [] }), "UNKNOWN_NODE"],
      [setop({ sortClause: "x" }), "UNKNOWN_NODE"],
      [setop({ sortClause: [{ SortBy: { node: text("x") } }] }), "UNKNOWN_NODE"],
      [
        setop({ sortClause: [{ SortBy: { node: text("x"), sortby_dir: "SORTBY_DESC" } }] }),
        "UNKNOWN_NODE",
      ],
      [
        setop({
          sortClause: [{ SortBy: { node: { ColumnRef: { fields: [str("missing")] } } } }],
        }),
        "COLUMN_DENIED",
      ],
      [
        setop({
          sortClause: [{ SortBy: { node: { ColumnRef: { fields: [str("a"), str("b")] } } } }],
        }),
        "UNKNOWN_NODE",
      ],
      [
        setop({ sortClause: [{ SortBy: { node: { FuncCall: { funcname: [str("abs")] } } } }] }),
        "UNKNOWN_NODE",
      ],
      [setop({ limitCount: { A_Star: {} } }), "STAR_NOT_ALLOWED"],
      [setop({ limitOffset: { A_Star: {} } }), "STAR_NOT_ALLOWED"],
    ];
    for (const [stmt, code] of setBad) expectReject(stmt, code);
    expectOk(setop({}));
    expectOk(setop({ distinctClause: [{}] }));
    expectOk(setop({ sortClause: [{ SortBy: { node: int(1) } }] }));
    expectOk(
      setop({
        sortClause: [{ SortBy: { node: { ColumnRef: { fields: [str("a")] } } } }],
        limitCount: text("1"),
        limitOffset: int(0),
      }),
    );

    const sub = { SelectStmt: selectPayload({}) };
    const cte = (payload: Record<string, unknown>): Record<string, unknown> => ({
      CommonTableExpr: { ctename: "x", ctequery: sub, ...payload },
    });
    const withClause = (value: unknown): unknown => select({ withClause: value });
    const withBad: [unknown, string][] = [
      [withClause("x"), "UNKNOWN_NODE"],
      [withClause({}), "UNKNOWN_NODE"],
      [withClause({ ctes: [] }), "UNKNOWN_NODE"],
      [withClause({ ctes: ["x"] }), "UNKNOWN_NODE"],
      [withClause({ recursive: "x", ctes: [cte({})] }), "UNKNOWN_NODE"],
      [withClause({ recursive: true, ctes: [cte({})] }), "RECURSIVE_CTE_NOT_ALLOWED"],
      [withClause({ ctes: [cte({ ctename: "" })] }), "UNKNOWN_NODE"],
      [withClause({ ctes: [cte({ ctename: 5 })] }), "UNKNOWN_NODE"],
      [withClause({ ctes: [cte({}), cte({})] }), "UNKNOWN_NODE"],
      [withClause({ ctes: [cte({ search_clause: {} })] }), "RECURSIVE_CTE_NOT_ALLOWED"],
      [withClause({ ctes: [cte({ cycle_clause: {} })] }), "RECURSIVE_CTE_NOT_ALLOWED"],
      [withClause({ ctes: [cte({ ctematerialized: "BAD" })] }), "UNKNOWN_NODE"],
      [withClause({ ctes: [cte({ ctematerialized: 5 })] }), "UNKNOWN_NODE"],
      [withClause({ ctes: [cte({ aliascolnames: "x" })] }), "UNKNOWN_NODE"],
      [withClause({ ctes: [cte({ aliascolnames: [str("a"), str("b")] })] }), "COLUMN_DENIED"],
      [withClause({ ctes: [cte({ ctequery: undefined })] }), "NOT_SELECT"],
      [withClause({ ctes: [cte({ ctequery: { InsertStmt: {} } })] }), "NOT_SELECT"],
      [
        withClause({
          ctes: [
            cte({
              ctequery: {
                SelectStmt: plain([
                  { ResTarget: { name: "a", val: text("x") } },
                  { ResTarget: { name: "a", val: text("y") } },
                ]),
              },
              aliascolnames: [str("a"), str("a")],
            }),
          ],
        }),
        "COLUMN_DENIED",
      ],
      [select({ targetList: ["x"] }), "UNKNOWN_NODE"],
      [select({ targetList: [{ ResTarget: {} }] }), "UNKNOWN_NODE"],
      [select({ targetList: [{ ResTarget: { name: 5, val: text("x") } }] }), "UNKNOWN_NODE"],
      [
        select({ targetList: [{ ResTarget: { indirection: [], val: text("x") } }] }),
        "UNKNOWN_NODE",
      ],
      [select({ targetList: [{ ResTarget: { val: text("x"), extra: 1 } }] }), "UNKNOWN_NODE"],
    ];
    for (const [stmt, code] of withBad) expectReject(stmt, code);

    expectOk(withClause({ ctes: [cte({})] }));
    expectOk(withClause({ ctes: [cte({ ctematerialized: "CTEMaterializeAlways" })] }));
    expectOk(withClause({ ctes: [cte({ ctematerialized: "CTEMaterializeNever" })] }));
    expectOk(withClause({ ctes: [cte({ aliascolnames: [] })] }));
    expectOk(withClause({ ctes: [cte({ aliascolnames: [str("a")] })] }));
    expectOk(derived(values({ valuesLists: [{ List: { items: [text("a")] } }] })));
  });

  it("handles malformed FROM items and column references", () => {
    const target = [{ ResTarget: { val: text("x") } }];
    const from = (items: unknown[]): unknown => select({ targetList: target, fromClause: items });
    const join = (extra: Record<string, unknown>): unknown => ({
      JoinExpr: {
        jointype: "JOIN_INNER",
        larg: rv("orders"),
        rarg: rv("line_items"),
        ...extra,
      },
    });
    const sub = { SelectStmt: selectPayload({}) };
    const rs = (extra: Record<string, unknown>): unknown => ({
      RangeSubselect: { alias: { aliasname: "s" }, subquery: sub, ...extra },
    });
    const bad: [unknown, string][] = [
      [from(["x"]), "UNKNOWN_NODE"],
      [from([rv("")]), "UNKNOWN_NODE"],
      [from([{ RangeVar: {} }]), "UNKNOWN_NODE"],
      [from([{ RangeVar: { relname: 5 } }]), "UNKNOWN_NODE"],
      [from([rv("customers", { schemaname: 5 })]), "UNKNOWN_NODE"],
      [from([rv("customers", { relpersistence: "t" })]), "RELATION_NOT_ALLOWED"],
      [from([rv("customers", { inh: "x" })]), "UNKNOWN_NODE"],
      [from([rv("customers", { alias: "x" })]), "UNKNOWN_NODE"],
      [from([rv("customers", { alias: {} })]), "UNKNOWN_NODE"],
      [from([rv("customers", { alias: { aliasname: "c", colnames: [] } })]), "ALIAS_NOT_ALLOWED"],
      [
        from([rv("customers", { alias: { aliasname: "c", colnames: [str("x")] } })]),
        "ALIAS_NOT_ALLOWED",
      ],
      [from([rv("customers", { alias: { aliasname: "c", extra: 1 } })]), "UNKNOWN_NODE"],
      [from([rv("customers", { extra: 1 })]), "UNKNOWN_NODE"],
      [from([{ RangeFunction: {} }]), "FUNCTION_NOT_ALLOWED"],
      [from([{ RangeTableSample: {} }]), "TABLESAMPLE_NOT_ALLOWED"],
      [from([{ InsertStmt: {} }]), "UNKNOWN_NODE"],
      [from([join({ jointype: "BAD" })]), "UNKNOWN_NODE"],
      [from([join({ jointype: 5 })]), "UNKNOWN_NODE"],
      [from([join({ isNatural: "x" })]), "UNKNOWN_NODE"],
      [from([join({ larg: "x" })]), "UNKNOWN_NODE"],
      [from([join({ usingClause: "x" })]), "UNKNOWN_NODE"],
      [from([join({ extra: 1 })]), "UNKNOWN_NODE"],
      [from([rs({ lateral: "x" })]), "UNKNOWN_NODE"],
      [from([{ RangeSubselect: { subquery: sub } }]), "RELATION_NOT_ALLOWED"],
      [from([rs({ alias: {} })]), "UNKNOWN_NODE"],
      [from([rs({ subquery: undefined })]), "NOT_SELECT"],
      [from([rs({ subquery: { InsertStmt: {} } })]), "NOT_SELECT"],
      [from([rs({ alias: { aliasname: "s", colnames: "x" } })]), "UNKNOWN_NODE"],
      [from([rs({ alias: { aliasname: "s", colnames: [str("a"), str("b")] } })]), "COLUMN_DENIED"],
      [
        from([
          rs({
            subquery: {
              SelectStmt: selectPayload({
                targetList: [
                  { ResTarget: { name: "a", val: text("x") } },
                  { ResTarget: { name: "b", val: text("y") } },
                ],
              }),
            },
            alias: { aliasname: "s", colnames: [str("a"), str("a")] },
          }),
        ]),
        "COLUMN_DENIED",
      ],
      [
        select({
          targetList: [{ ResTarget: { val: { ColumnRef: {} } } }],
        }),
        "UNKNOWN_NODE",
      ],
      [
        select({
          targetList: [{ ResTarget: { val: { ColumnRef: { fields: [] } } } }],
        }),
        "UNKNOWN_NODE",
      ],
      [
        select({
          targetList: [{ ResTarget: { val: { ColumnRef: { fields: "x" } } } }],
        }),
        "UNKNOWN_NODE",
      ],
      [
        select({
          targetList: [
            { ResTarget: { val: { ColumnRef: { fields: [{ Integer: { ival: 1 } }] } } } },
          ],
        }),
        "UNKNOWN_NODE",
      ],
      [
        select({
          targetList: [
            { ResTarget: { val: { ColumnRef: { fields: [{ String: { other: 1 } }] } } } },
          ],
        }),
        "UNKNOWN_NODE",
      ],
      [
        select({
          targetList: [
            { ResTarget: { val: { ColumnRef: { fields: [{ String: { sval: 5 } }] } } } },
          ],
        }),
        "UNKNOWN_NODE",
      ],
      [
        select({
          targetList: [
            {
              ResTarget: {
                val: {
                  ColumnRef: { fields: [str("a"), str("b"), str("c"), str("d")] },
                },
              },
            },
          ],
        }),
        "COLUMN_DENIED",
      ],
      [
        select({
          targetList: [
            {
              ResTarget: {
                val: { ColumnRef: { fields: [str("public"), str("customers"), str("ctid")] } },
              },
            },
          ],
          fromClause: [rv("customers")],
        }),
        "COLUMN_DENIED",
      ],
      [
        select({
          targetList: [
            {
              ResTarget: {
                val: { ColumnRef: { fields: [str("sales"), str("customers"), str("id")] } },
              },
            },
          ],
          fromClause: [rv("customers")],
        }),
        "RELATION_NOT_ALLOWED",
      ],
    ];
    for (const [stmt, code] of bad) {
      const textStmt = typeof stmt === "string" ? stmt : JSON.stringify(stmt);
      const result = validateAst(stmt, policy);
      expect(result.ok, textStmt).toBe(false);
      if (!result.ok) expect(result.code, `${result.message}: ${textStmt}`).toBe(code);
    }

    expectOk(from([rv("orders")]));
    expectOk(from([rv("orders", { alias: { aliasname: "o" } })]));
    expectOk(from([join({ usingClause: [] })]));
    expectOk(from([join({ usingClause: [str("id")] })]));
    expectOk(from([rs({ alias: { aliasname: "s", colnames: [] } })]));
    expectOk(
      from([
        rs({
          subquery: {
            SelectStmt: selectPayload({
              targetList: [{ ResTarget: { name: "a", val: text("x") } }],
            }),
          },
          alias: { aliasname: "s", colnames: [str("a")] },
        }),
      ]),
    );
    expectOk(
      select({
        targetList: [
          {
            ResTarget: {
              val: { ColumnRef: { fields: [str("public"), str("customers"), str("id")] } },
            },
          },
        ],
        fromClause: [rv("customers")],
      }),
    );
    expectOk(
      select({
        targetList: [{ ResTarget: { val: { ColumnRef: { fields: [str("id")] } } } }],
        fromClause: [rv("customers")],
      }),
    );
  });

  it("fails closed on broken roots and internal errors", () => {
    expectReject(null, "UNKNOWN_NODE");
    expectReject({}, "UNKNOWN_NODE");
    expectReject({ A: {}, B: {} }, "UNKNOWN_NODE");
    expectReject({ InsertStmt: {} }, "NOT_SELECT");
    expectReject("SELECT 1", "UNKNOWN_NODE");

    const broken = {
      ...policy,
      policy: { ...policy.policy, schemas: null },
    } as unknown as CompiledPolicy;
    const result = validateAst(asExpr(text("x")), broken);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("UNKNOWN_NODE");
      expect(result.message).toBe("query could not be validated");
    }
  });
});

describe("validator SQL edge paths", () => {
  it("accepts edge forms of allowed syntax", () => {
    expectSqlOk("SELECT +id FROM customers");
    expectSqlOk("SELECT id FROM customers WHERE id IS NULL");
    expectSqlOk("SELECT id FROM customers WHERE id = ANY(SELECT customer_id FROM orders)");
    expectSqlOk("SELECT id FROM customers UNION SELECT id FROM orders LIMIT 5 OFFSET 1");
    expectSqlOk("WITH x AS MATERIALIZED (SELECT id FROM customers) SELECT id FROM x");
    expectSqlOk("WITH x AS NOT MATERIALIZED (SELECT id FROM customers) SELECT id FROM x");
    expectSqlOk("SELECT o.id FROM orders o NATURAL JOIN line_items li");
    expectSqlOk("SELECT CASE WHEN id > 1 THEN 1 END FROM customers");
    expectSqlOk("SELECT meta[1] FROM customers");
    expectSqlOk("SELECT id::varchar(10) FROM customers");
  });

  it("rejects edge forms with the expected reason code", () => {
    expectSql("SELECT ~id FROM customers", "OPERATOR_NOT_ALLOWED");
    expectSql("SELECT CURRENT_USER FROM customers", "FUNCTION_NOT_ALLOWED");
    expectSql("SELECT 1 FROM customers WINDOW w AS (ORDER BY id)", "WINDOW_NOT_ALLOWED");
    expectSql("WITH x AS (SELECT id, id FROM customers) SELECT id FROM x", "COLUMN_DENIED");
    expectSql("SELECT s.id FROM (SELECT id, id FROM customers) s", "COLUMN_DENIED");
    expectSql("SELECT o.id FROM orders o JOIN line_items li USING (ctid)", "COLUMN_DENIED");
    expectSql("SELECT o.id FROM orders o JOIN line_items li USING (total)", "COLUMN_DENIED");
    expectSql("SELECT (meta).foo FROM customers", "WHOLE_ROW_REFERENCE");
    expectSql("SELECT meta[1:2] FROM customers", "UNKNOWN_NODE");
    expectSql("SELECT concat(VARIADIC ARRAY['a']) FROM customers", "FUNCTION_NOT_ALLOWED");
    expectSql("SELECT id FROM customers WHERE ROW(id) IS NULL", "TYPE_NOT_ALLOWED");
  });
});
