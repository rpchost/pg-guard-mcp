import { describe, expect, it } from "vitest";
import { CATALOG_ORIGINS_SQL, loadCatalogOrigins, originKey } from "../../../src/db/index.js";
import { FakeMetadataClient } from "../../support/fake-metadata-client.js";

describe("catalog origins", () => {
  it("maps table and column ids to policy names", async () => {
    const client = new FakeMetadataClient(
      new Map([
        [
          CATALOG_ORIGINS_SQL,
          [
            {
              table_oid: 16400,
              column_id: 1,
              schema_name: "public",
              table_name: "customers",
              column_name: "id",
            },
            {
              table_oid: 16400,
              column_id: 4,
              schema_name: "public",
              table_name: "customers",
              column_name: "email",
            },
          ],
        ],
      ]),
    );
    const origins = await loadCatalogOrigins(client, ["public", "sales"]);
    expect(origins.get(originKey(16400, 4))).toEqual({
      schema: "public",
      table: "customers",
      column: "email",
    });
    expect(client.calls).toEqual([{ sql: CATALOG_ORIGINS_SQL, params: [["public", "sales"]] }]);
  });

  it("rejects a malformed metadata row", async () => {
    const client = new FakeMetadataClient(
      new Map([
        [
          CATALOG_ORIGINS_SQL,
          [
            {
              table_oid: "not-a-number",
              column_id: 1,
              schema_name: "public",
              table_name: "t",
              column_name: "c",
            },
          ],
        ],
      ]),
    );
    await expect(loadCatalogOrigins(client, ["public"])).rejects.toThrow("unexpected row");
  });
});
