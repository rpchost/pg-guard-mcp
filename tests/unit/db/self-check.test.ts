import { describe, expect, it } from "vitest";

import {
  buildMetadataClientConfig,
  formatSelfCheckReport,
  runStartupSelfChecks,
  SELF_CHECK_SQL,
  type SelfCheckReport,
} from "../../../src/db/index.js";
import { FakeMetadataClient, healthyMetadata, rowAt } from "../../support/fake-metadata-client.js";
import type { MetadataRows } from "../../support/fake-metadata-client.js";
import { validatorPolicy } from "../../support/validator-fixtures.js";

const basePolicy = validatorPolicy();

function failedIds(report: SelfCheckReport): string[] {
  return report.results.filter((result) => result.status === "fail").map((result) => result.id);
}

async function runWith(
  mutate: (rows: Map<string, MetadataRows>) => void,
): Promise<SelfCheckReport> {
  const rows = healthyMetadata(basePolicy);
  mutate(rows);
  return runStartupSelfChecks(new FakeMetadataClient(rows), basePolicy);
}

describe("startup self-checks", () => {
  it("passes on a database that matches the policy", async () => {
    const client = new FakeMetadataClient(healthyMetadata(basePolicy));
    const report = await runStartupSelfChecks(client, basePolicy);

    expect(report.ok).toBe(true);
    expect(failedIds(report)).toEqual([]);
    expect(report.results.map((result) => result.id)).toEqual([
      "role.attributes",
      "role.memberships",
      "session.settings",
      "server.version",
      "connection.tls",
      "relations.present",
      "relations.kind",
      "grants.columns",
      "grants.write",
      "schema.create",
      "functions.allowlist",
    ]);

    const membershipCall = client.calls.find((call) => call.sql === SELF_CHECK_SQL.memberships);
    expect(membershipCall?.params[0]).toContain("pg_read_all_data");

    const functionCall = client.calls.find((call) => call.sql === SELF_CHECK_SQL.functions);
    expect(functionCall?.params[0]).toEqual(basePolicy.policy.allowedFunctions);

    const relationCall = client.calls.find((call) => call.sql === SELF_CHECK_SQL.relations);
    const [schemas, tables] = relationCall?.params ?? [];
    expect(schemas).toEqual(["public", "sales"]);
    const tableNames = [...(tables as string[])].sort();
    expect(tableNames).toEqual(["customers", "line_items", "orders", "products", "regions"]);
  });

  it("refuses a superuser role", async () => {
    const report = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.role).rolsuper = true;
    });
    expect(report.ok).toBe(false);
    expect(failedIds(report)).toEqual(["role.attributes"]);
    expect(formatSelfCheckReport(report)).toContain("superuser");
  });

  it("refuses when the role is missing from pg_roles", async () => {
    const report = await runWith((rows) => {
      rows.set(SELF_CHECK_SQL.role, []);
    });
    expect(failedIds(report)).toEqual(["role.attributes"]);
    expect(formatSelfCheckReport(report)).toContain("not found in pg_roles");
  });

  it("reads a raw text role flag", async () => {
    const report = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.role).rolsuper = "t";
    });
    expect(failedIds(report)).toEqual(["role.attributes"]);
  });

  it("refuses a role that inherits privileges", async () => {
    const report = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.role).rolinherit = true;
    });
    expect(failedIds(report)).toEqual(["role.attributes"]);
  });

  it("refuses membership in a predefined data role", async () => {
    const report = await runWith((rows) => {
      rows.set(SELF_CHECK_SQL.memberships, [{ rolname: "pg_read_all_data" }]);
    });
    expect(failedIds(report)).toEqual(["role.memberships"]);
    expect(formatSelfCheckReport(report)).toContain("pg_read_all_data");
  });

  it("refuses unsafe session settings", async () => {
    const readWrite = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.settings).read_only = "off";
    });
    expect(failedIds(readWrite)).toEqual(["session.settings"]);
    expect(formatSelfCheckReport(readWrite)).toContain("default_transaction_read_only");

    const badEncoding = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.settings).server_encoding = "LATIN1";
    });
    expect(failedIds(badEncoding)).toEqual(["session.settings"]);
    expect(formatSelfCheckReport(badEncoding)).toContain("server_encoding");

    const badStrings = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.settings).standard_conforming_strings = "off";
    });
    expect(failedIds(badStrings)).toEqual(["session.settings"]);
    expect(formatSelfCheckReport(badStrings)).toContain("standard_conforming_strings");
  });

  it("refuses when the settings row is missing", async () => {
    const report = await runWith((rows) => {
      rows.set(SELF_CHECK_SQL.settings, []);
    });
    expect(failedIds(report)).toEqual(["session.settings"]);
  });

  it("accepts server major 16 to 18 and refuses other majors", async () => {
    for (const major of ["160000", "170000", "180000"]) {
      const report = await runWith((rows) => {
        rowAt(rows, SELF_CHECK_SQL.version).server_version_num = major;
      });
      expect(report.ok, major).toBe(true);
    }

    const newer = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.version).server_version_num = "190000";
    });
    expect(failedIds(newer)).toEqual(["server.version"]);
    expect(formatSelfCheckReport(newer)).toContain("newer than the parser");

    const older = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.version).server_version_num = "150000";
    });
    expect(failedIds(older)).toEqual(["server.version"]);
    expect(formatSelfCheckReport(older)).toContain("not supported");

    const unknown = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.version).server_version_num = "not a version";
    });
    expect(failedIds(unknown)).toEqual(["server.version"]);

    const noRow = await runWith((rows) => {
      rows.set(SELF_CHECK_SQL.version, []);
    });
    expect(failedIds(noRow)).toEqual(["server.version"]);
  });

  it("refuses a connection without TLS and warns on insecure config", async () => {
    const noTls = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.tls).ssl = false;
    });
    expect(failedIds(noTls)).toEqual(["connection.tls"]);

    const noRow = await runWith((rows) => {
      rows.set(SELF_CHECK_SQL.tls, []);
    });
    expect(failedIds(noRow)).toEqual(["connection.tls"]);

    const insecurePolicy = {
      ...basePolicy,
      database: { ...basePolicy.database, ssl: "insecure" as const },
    };
    const report = await runStartupSelfChecks(
      new FakeMetadataClient(healthyMetadata(insecurePolicy)),
      insecurePolicy,
    );
    expect(report.ok).toBe(true);
    expect(report.results.find((result) => result.id === "connection.tls")?.status).toBe("warn");
  });

  it("refuses missing relations and unsafe relation kinds", async () => {
    const missing = await runWith((rows) => {
      rows.set(
        SELF_CHECK_SQL.relations,
        (rows.get(SELF_CHECK_SQL.relations) ?? []).filter((row) => row.table_name !== "customers"),
      );
    });
    expect(failedIds(missing)).toEqual(["relations.present"]);

    const foreign = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.relations).relkind = "f";
    });
    expect(failedIds(foreign)).toEqual(["relations.kind"]);
    expect(formatSelfCheckReport(foreign)).toContain("unsupported kind");
  });

  it("warns about a view without security_invoker", async () => {
    const report = await runWith((rows) => {
      const view = rowAt(rows, SELF_CHECK_SQL.relations);
      view.relkind = "v";
      view.reloptions = [];
    });
    expect(report.ok).toBe(true);
    const warning = report.results.find((result) => result.id === "relations.view_security");
    expect(warning?.status).toBe("warn");
    expect(warning?.message).toContain("public.customers");

    const safeView = await runWith((rows) => {
      const view = rowAt(rows, SELF_CHECK_SQL.relations);
      view.relkind = "v";
      view.reloptions = ["security_invoker=true"];
    });
    expect(
      safeView.results.find((result) => result.id === "relations.view_security"),
    ).toBeUndefined();

    const explicitOff = await runWith((rows) => {
      const view = rowAt(rows, SELF_CHECK_SQL.relations);
      view.relkind = "v";
      view.reloptions = ["security_invoker=false"];
    });
    expect(
      explicitOff.results.find((result) => result.id === "relations.view_security")?.status,
    ).toBe("warn");
  });

  it("warns when a view owner has broader rights than the policy role", async () => {
    const rows = healthyMetadata(basePolicy);
    const view = rowAt(rows, SELF_CHECK_SQL.relations);
    view.relkind = "v";
    view.owner_name = "analyst_owner";
    rows.set(SELF_CHECK_SQL.ownerRights, [{ owner_name: "analyst_owner", can_write: true }]);
    const client = new FakeMetadataClient(rows);

    const report = await runStartupSelfChecks(client, basePolicy);

    expect(report.ok).toBe(true);
    const warning = report.results.find((result) => result.id === "relations.view_owner");
    expect(warning?.status).toBe("warn");
    expect(warning?.message).toContain("public.customers");

    const call = client.calls.find((entry) => entry.sql === SELF_CHECK_SQL.ownerRights);
    expect(call?.params[0]).toEqual(["analyst_owner"]);
    expect(call?.params[2]).toContain("customers");
    expect(call?.params[3]).toContain("email");
    expect(call?.params[3]).not.toContain("ssn");
  });

  it("warns when a view owner is a superuser", async () => {
    const report = await runWith((rows) => {
      const view = rowAt(rows, SELF_CHECK_SQL.relations);
      view.relkind = "v";
      view.owner_name = "postgres";
      rows.set(SELF_CHECK_SQL.ownerRights, [{ owner_name: "postgres", is_superuser: true }]);
    });
    expect(report.ok).toBe(true);
    expect(report.results.find((result) => result.id === "relations.view_owner")?.status).toBe(
      "warn",
    );
  });

  it("does not warn when the view owner has no broader rights", async () => {
    const report = await runWith((rows) => {
      const view = rowAt(rows, SELF_CHECK_SQL.relations);
      view.relkind = "v";
      view.owner_name = "clean_owner";
      rows.set(SELF_CHECK_SQL.ownerRights, [
        {
          owner_name: "clean_owner",
          is_superuser: false,
          bypass_rls: false,
          can_create_role: false,
          can_create_db: false,
          can_replicate: false,
          can_write: false,
          can_read_outside: false,
        },
      ]);
    });
    expect(report.ok).toBe(true);
    expect(report.results.find((result) => result.id === "relations.view_owner")).toBeUndefined();
  });

  it("does not check owner rights for a security_invoker view", async () => {
    const rows = healthyMetadata(basePolicy);
    const view = rowAt(rows, SELF_CHECK_SQL.relations);
    view.relkind = "v";
    view.reloptions = ["security_invoker=true"];
    view.owner_name = "postgres";
    const client = new FakeMetadataClient(rows);

    const report = await runStartupSelfChecks(client, basePolicy);

    expect(report.ok).toBe(true);
    expect(client.calls.some((call) => call.sql === SELF_CHECK_SQL.ownerRights)).toBe(false);
    expect(report.results.find((result) => result.id === "relations.view_owner")).toBeUndefined();
  });

  it("refuses a readable denied column", async () => {
    const report = await runWith((rows) => {
      const ssn = (rows.get(SELF_CHECK_SQL.grants) ?? []).find(
        (row) => row.table_name === "customers" && row.column_name === "ssn",
      );
      if (ssn === undefined) throw new Error("test fixture is missing the ssn column");
      ssn.can_select = true;
    });
    expect(failedIds(report)).toEqual(["grants.columns"]);
    expect(formatSelfCheckReport(report)).toContain("public.customers.ssn");
    expect(formatSelfCheckReport(report)).toContain("columns outside the policy are readable");
  });

  it("refuses a readable column that is not granted", async () => {
    const report = await runWith((rows) => {
      const id = (rows.get(SELF_CHECK_SQL.grants) ?? []).find(
        (row) => row.table_name === "orders" && row.column_name === "id",
      );
      if (id === undefined) throw new Error("test fixture is missing the orders id column");
      id.can_select = false;
    });
    expect(failedIds(report)).toEqual(["grants.columns"]);
    expect(formatSelfCheckReport(report)).toContain("missing SELECT privileges");
  });

  it("refuses a readable column that the policy does not know", async () => {
    const report = await runWith((rows) => {
      rows.set(SELF_CHECK_SQL.grants, [
        ...(rows.get(SELF_CHECK_SQL.grants) ?? []),
        {
          schema_name: "public",
          table_name: "customers",
          column_name: "internal_note",
          can_select: true,
          can_insert: false,
          can_update: false,
          can_delete: false,
          can_truncate: false,
          can_reference: false,
          can_trigger: false,
        },
      ]);
    });
    expect(failedIds(report)).toEqual(["grants.columns"]);
    expect(formatSelfCheckReport(report)).toContain("public.customers.internal_note");
  });

  it("refuses a readable table that is outside the policy", async () => {
    const report = await runWith((rows) => {
      rows.set(SELF_CHECK_SQL.grants, [
        ...(rows.get(SELF_CHECK_SQL.grants) ?? []),
        {
          schema_name: "public",
          table_name: "audit_log",
          column_name: "id",
          can_select: true,
          can_insert: false,
          can_update: false,
          can_delete: false,
          can_truncate: false,
          can_reference: false,
          can_trigger: false,
        },
      ]);
    });
    expect(failedIds(report)).toEqual(["grants.columns"]);
    expect(formatSelfCheckReport(report)).toContain("tables outside the policy are readable");
  });

  it("refuses any write privilege", async () => {
    const report = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.grants).can_update = true;
    });
    expect(failedIds(report)).toEqual(["grants.write"]);
    expect(formatSelfCheckReport(report)).toContain("public.customers");

    const deletePrivilege = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.grants).can_delete = "t";
    });
    expect(failedIds(deletePrivilege)).toEqual(["grants.write"]);
  });

  it("refuses CREATE privilege on a schema", async () => {
    const report = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.schemaCreate).can_create = true;
    });
    expect(failedIds(report)).toEqual(["schema.create"]);
    expect(formatSelfCheckReport(report)).toContain("public");
  });

  it("refuses unsafe or missing allowlisted functions", async () => {
    const volatile = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.functions).volatility = "v";
    });
    expect(failedIds(volatile)).toEqual(["functions.allowlist"]);
    expect(formatSelfCheckReport(volatile)).toContain("volatile functions");

    const definer = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.functions).security_definer = true;
    });
    expect(failedIds(definer)).toEqual(["functions.allowlist"]);
    expect(formatSelfCheckReport(definer)).toContain("SECURITY DEFINER");

    const setReturning = await runWith((rows) => {
      rowAt(rows, SELF_CHECK_SQL.functions).returns_set = true;
    });
    expect(failedIds(setReturning)).toEqual(["functions.allowlist"]);
    expect(formatSelfCheckReport(setReturning)).toContain("set-returning");

    const missing = await runWith((rows) => {
      rows.set(SELF_CHECK_SQL.functions, []);
    });
    expect(failedIds(missing)).toEqual(["functions.allowlist"]);
    expect(formatSelfCheckReport(missing)).toContain("no pg_catalog function");
  });

  it("passes the function check when no functions are allowed", async () => {
    const noFunctionsPolicy = {
      ...basePolicy,
      policy: { ...basePolicy.policy, allowedFunctions: [] },
    };
    const report = await runStartupSelfChecks(
      new FakeMetadataClient(healthyMetadata(noFunctionsPolicy)),
      noFunctionsPolicy,
    );
    expect(report.ok).toBe(true);
    expect(report.results.find((result) => result.id === "functions.allowlist")?.status).toBe(
      "pass",
    );
  });

  it("fails closed when a check query throws and does not echo the error text", async () => {
    const client = new FakeMetadataClient(healthyMetadata(basePolicy));
    client.errorFor = SELF_CHECK_SQL.settings;
    const report = await runStartupSelfChecks(client, basePolicy);

    expect(report.ok).toBe(false);
    expect(failedIds(report)).toEqual(["session.settings"]);
    const text = formatSelfCheckReport(report);
    expect(text).toContain("SQLSTATE 42501");
    expect(text).not.toContain("secret value leaked");
  });

  it("formats a refused report with one line per check", () => {
    const report: SelfCheckReport = {
      ok: false,
      results: [
        {
          id: "role.attributes",
          status: "fail",
          message: "the database user has unsafe role attributes: superuser",
        },
        {
          id: "connection.tls",
          status: "warn",
          message: "TLS is disabled by configuration (insecure)",
        },
      ],
    };
    const text = formatSelfCheckReport(report);
    expect(text.startsWith("startup self-checks: refused")).toBe(true);
    expect(text).toContain("\nFAIL role.attributes:");
    expect(text).toContain("\nWARN connection.tls:");
  });
});

describe("pg metadata client config", () => {
  it("keeps the driver's typed parsers and verify-full TLS", () => {
    const config = buildMetadataClientConfig(
      {
        host: "db.example.internal",
        port: 5432,
        database: "appdb",
        user: "mcp_reader",
        ssl: "verify-full",
      },
      "secret",
    );
    expect(config.ssl).toEqual({ rejectUnauthorized: true });
    expect(config.application_name).toBe("pg-guard-mcp-self-check");
    expect(config.password).toBe("secret");
    // The self-checks compare booleans and numbers, so raw text parsers must not be used here.
    expect(Object.hasOwn(config, "types")).toBe(false);
  });

  it("supports insecure mode and no password", () => {
    const config = buildMetadataClientConfig(
      {
        host: "localhost",
        port: 5432,
        database: "appdb",
        user: "mcp_reader",
        ssl: "insecure",
      },
      undefined,
    );
    expect(config.ssl).toBe(false);
    expect(Object.hasOwn(config, "password")).toBe(false);
  });
});
