import { describe, expect, it } from "vitest";
import {
  columnKey,
  describeTable,
  listTables,
  loadColumnMetadata,
  TABLE_COLUMNS_SQL,
} from "../../../src/pipeline/index.js";
import { FakeMetadataClient } from "../../support/fake-metadata-client.js";
import { fixtureColumns } from "../../support/mcp-fixtures.js";
import { validatorPolicy } from "../../support/validator-fixtures.js";

const policy = validatorPolicy();

describe("listTables", () => {
  it("lists allowed schemas and tables in deterministic order with descriptions", () => {
    const result = listTables(policy);
    expect("tables" in result).toBe(true);
    if (!("tables" in result)) return;
    expect(result.tables[0]).toEqual({
      schema: "public",
      name: "customers",
      description: "Customer accounts",
    });
    expect(result.tables.map((table) => `${table.schema}.${table.name}`)).toEqual([
      "public.customers",
      "public.line_items",
      "public.orders",
      "public.products",
      "sales.regions",
    ]);
    expect(result.tables.find((table) => table.name === "orders")).toEqual({
      schema: "public",
      name: "orders",
    });
  });

  it("filters by one schema and returns an empty list for an unknown schema", () => {
    const result = listTables(policy, "sales");
    if (!("tables" in result)) throw new Error("expected a table list");
    expect(result.tables).toEqual([{ schema: "sales", name: "regions" }]);
    const none = listTables(policy, "pg_catalog");
    if (!("tables" in none)) throw new Error("expected a table list");
    expect(none.tables).toEqual([]);
  });
});

describe("describeTable", () => {
  it("describes allowed and masked columns with type, nullability and classification", () => {
    const result = describeTable(policy, fixtureColumns(), "public", "customers");
    if ("error" in result) throw new Error(`unexpected error ${result.error.code}`);
    expect(result.schema).toBe("public");
    expect(result.table).toBe("customers");
    expect(result.description).toBe("Customer accounts");
    // Compiled policy order is alphabetical by column name.
    expect(result.columns).toEqual([
      { name: "country", type: "text", nullable: true, classification: "allowed" },
      {
        name: "created_at",
        type: "timestamp with time zone",
        nullable: true,
        classification: "allowed",
      },
      { name: "email", type: "text", nullable: true, classification: "masked" },
      { name: "id", type: "integer", nullable: false, classification: "allowed" },
      { name: "meta", type: "jsonb", nullable: true, classification: "allowed" },
    ]);
    // The denied ssn column is never listed.
    expect(result.columns.map((column) => column.name)).not.toContain("ssn");
  });

  it("refuses schemas and tables outside the policy", () => {
    expect(describeTable(policy, fixtureColumns(), "pg_catalog", "pg_class")).toMatchObject({
      error: { code: "SCHEMA_NOT_ALLOWED" },
    });
    expect(describeTable(policy, fixtureColumns(), "public", "secrets")).toMatchObject({
      error: { code: "TABLE_NOT_ALLOWED" },
    });
  });

  it("fails closed when metadata for a readable column is missing", () => {
    const columns = new Map(fixtureColumns());
    columns.delete(columnKey("public", "customers", "email"));
    expect(describeTable(policy, columns, "public", "customers")).toMatchObject({
      error: { code: "METADATA_UNAVAILABLE" },
    });
  });

  it("omits the description key when the table has none", () => {
    const result = describeTable(policy, fixtureColumns(), "public", "orders");
    if ("error" in result) throw new Error("unexpected error");
    expect(result.description).toBeUndefined();
    expect("description" in result).toBe(false);
  });
});

describe("loadColumnMetadata", () => {
  it("reads the fixed query with policy names and keeps readable columns only", async () => {
    const client = new FakeMetadataClient(
      new Map([
        [
          TABLE_COLUMNS_SQL,
          [
            {
              schema_name: "public",
              table_name: "customers",
              column_name: "id",
              data_type: "integer",
              nullable: false,
            },
            {
              schema_name: "public",
              table_name: "customers",
              column_name: "email",
              data_type: "text",
              nullable: true,
            },
            {
              schema_name: "public",
              table_name: "customers",
              column_name: "ssn",
              data_type: "text",
              nullable: true,
            },
            {
              schema_name: "other",
              table_name: "table",
              column_name: "col",
              data_type: "text",
              nullable: true,
            },
          ],
        ],
      ]),
    );
    const columns = await loadColumnMetadata(client, policy);
    expect(columns.get(columnKey("public", "customers", "id"))).toEqual({
      type: "integer",
      nullable: false,
    });
    expect(columns.get(columnKey("public", "customers", "email"))).toEqual({
      type: "text",
      nullable: true,
    });
    expect(columns.has(columnKey("public", "customers", "ssn"))).toBe(false);
    expect(columns.has(columnKey("other", "table", "col"))).toBe(false);

    const call = client.calls[0];
    expect(call?.sql).toBe(TABLE_COLUMNS_SQL);
    expect(call?.params[0]).toEqual(["public", "sales"]);
    expect(call?.params[1]).toContain("customers");
  });

  it("throws on a row with an unexpected shape", async () => {
    const client = new FakeMetadataClient(
      new Map([[TABLE_COLUMNS_SQL, [{ schema_name: "public", table_name: "customers" }]]]),
    );
    await expect(loadColumnMetadata(client, policy)).rejects.toThrow("unexpected row");
  });
});
