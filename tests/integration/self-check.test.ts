import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { configSchema } from "../../src/config/index.js";
import {
  PgMetadataClient,
  runStartupSelfChecks,
  type SelfCheckReport,
} from "../../src/db/index.js";
import { startRuntime } from "../../src/pipeline/index.js";
import { generateGrantsSql, type CompiledPolicy } from "../../src/policy/index.js";
import { validatorConfigObject } from "../support/validator-fixtures.js";
import {
  DB_NAME,
  FIXTURE_SCHEMA,
  PG_MAJORS,
  READER_PASSWORD,
  READER_ROLE,
  adminRows,
  adminSettings,
  adminSql,
  startPostgres,
  withClient,
  type PgMajor,
} from "./support/database.js";
import { integrationPolicy } from "./support/policies.js";

const VIEW_TABLES = {
  v_orders: { columns: { id: { class: "allowed" }, total: { class: "allowed" } } },
  v_safe: { columns: { id: { class: "allowed" }, total: { class: "allowed" } } },
};

function failedIds(report: SelfCheckReport): string[] {
  return report.results.filter((result) => result.status === "fail").map((result) => result.id);
}

async function errorCode(client: Client, sql: string): Promise<string | undefined> {
  try {
    await client.query(sql);
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe.each(PG_MAJORS)("startup self-checks on real PostgreSQL %i", (major: PgMajor) => {
  let container: StartedPostgreSqlContainer;
  let policy: CompiledPolicy;

  async function runChecks(): Promise<SelfCheckReport> {
    const client = new PgMetadataClient(policy.database, READER_PASSWORD);
    await client.connect();
    try {
      return await runStartupSelfChecks(client, policy);
    } finally {
      await client.close();
    }
  }

  beforeAll(async () => {
    container = await startPostgres(major);
    await adminSql(container, FIXTURE_SCHEMA);
    await adminSql(
      container,
      `CREATE VIEW public.v_orders WITH (security_invoker = false) AS SELECT id, total FROM public.orders;
       CREATE VIEW public.v_safe WITH (security_invoker = true) AS SELECT id, total FROM public.orders;`,
    );

    const settings = adminSettings(container);
    const base = integrationPolicy(VIEW_TABLES);
    policy = {
      ...base,
      database: { ...base.database, host: settings.host, port: settings.port },
    };
    await adminSql(container, generateGrantsSql(policy));
    await adminSql(container, `ALTER ROLE ${READER_ROLE} PASSWORD '${READER_PASSWORD}'`);
  });

  afterAll(async () => {
    await container.stop();
  });

  it("passes on a role created from the generated grants script", async () => {
    const report = await runChecks();
    expect(failedIds(report)).toEqual([]);
    expect(report.ok).toBe(true);

    const byId = new Map(report.results.map((result) => [result.id, result.status]));
    expect(byId.get("role.attributes")).toBe("pass");
    expect(byId.get("role.memberships")).toBe("pass");
    expect(byId.get("session.settings")).toBe("pass");
    expect(byId.get("server.version")).toBe("pass");
    expect(byId.get("relations.present")).toBe("pass");
    expect(byId.get("relations.kind")).toBe("pass");
    expect(byId.get("grants.columns")).toBe("pass");
    expect(byId.get("grants.write")).toBe("pass");
    expect(byId.get("schema.create")).toBe("pass");
    expect(byId.get("functions.allowlist")).toBe("pass");
    // The local container has no TLS, so the policy uses insecure and the check warns.
    expect(byId.get("connection.tls")).toBe("warn");
    expect(report.results.find((result) => result.id === "server.version")?.message).toBe(
      `server major ${String(major)} is supported`,
    );
  });

  it("passes through startRuntime with a supported server version", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pg-guard-self-check-"));
    try {
      const raw = validatorConfigObject(VIEW_TABLES);
      raw.database = {
        host: policy.database.host,
        port: policy.database.port,
        database: DB_NAME,
        user: READER_ROLE,
        ssl: "insecure",
      };
      raw.audit = { path: join(dir, "audit.jsonl"), keyEnv: "PG_GUARD_AUDIT_KEY" };
      const parsed = configSchema.safeParse(raw);
      if (!parsed.success) throw new Error("integration config is invalid");
      const started = await startRuntime(parsed.data, {
        password: READER_PASSWORD,
        auditKey: "self-check-audit-key",
      });
      if (!started.ok) throw new Error(`startup refused: ${started.error}\n${started.report}`);
      try {
        expect(started.report).toContain("startup self-checks: passed");
        expect(started.report).toContain(`server major ${String(major)} is supported`);
      } finally {
        await started.runtime.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("warns about the view owner only for the view without security_invoker", async () => {
    const report = await runChecks();
    const security = report.results.find((result) => result.id === "relations.view_security");
    expect(security?.status).toBe("warn");
    expect(security?.message).toContain("public.v_orders");
    expect(security?.message).not.toContain("v_safe");

    const owner = report.results.find((result) => result.id === "relations.view_owner");
    expect(owner?.status).toBe("warn");
    expect(owner?.message).toContain("public.v_orders");
    expect(owner?.message).not.toContain("v_safe");
  });

  it("refuses a superuser role", async () => {
    await adminSql(container, `ALTER ROLE ${READER_ROLE} SUPERUSER`);
    try {
      const report = await runChecks();
      expect(report.ok).toBe(false);
      expect(failedIds(report)).toContain("role.attributes");
    } finally {
      await adminSql(container, `ALTER ROLE ${READER_ROLE} NOSUPERUSER`);
    }
  });

  it("refuses a grant on a denied column", async () => {
    await adminSql(container, `GRANT SELECT (ssn) ON public.customers TO ${READER_ROLE}`);
    try {
      const report = await runChecks();
      expect(report.ok).toBe(false);
      expect(failedIds(report)).toEqual(["grants.columns"]);
      expect(report.results.find((result) => result.id === "grants.columns")?.message).toContain(
        "public.customers.ssn",
      );
    } finally {
      await adminSql(container, `REVOKE SELECT (ssn) ON public.customers FROM ${READER_ROLE}`);
    }
  });

  it("L0: the role cannot write or read a denied column, and the data stays the same", async () => {
    const checksumSql =
      "SELECT count(*)::int AS n, coalesce(sum(id), 0)::int AS s FROM public.customers";
    const before = await adminRows(container, checksumSql);
    const connection = { ...policy.database, user: READER_ROLE };

    await withClient(connection, READER_PASSWORD, async (client) => {
      const allowed = await client.query("SELECT email FROM public.customers ORDER BY id");
      expect(allowed.rows).toHaveLength(5);

      const view = await client.query("SELECT id, total FROM public.v_safe ORDER BY id");
      expect(view.rows).toHaveLength(2);

      // The self-check TLS query must show the current backend to the reader role.
      const tls = await client.query(
        "SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid = pg_backend_pid()",
      );
      expect(tls.rows).toHaveLength(1);
      expect((tls.rows[0] as { ssl?: unknown }).ssl).toBe(false);

      expect(await errorCode(client, "SELECT ssn FROM public.customers")).toBe("42501");
      expect(await errorCode(client, "DELETE FROM public.customers WHERE id = 1")).toBe("25006");
      expect(
        await errorCode(
          client,
          "INSERT INTO public.orders (id, customer_id, total) VALUES (9, 1, 1)",
        ),
      ).toBe("25006");
    });

    const after = await adminRows(container, checksumSql);
    expect(after).toEqual(before);
  });
});
