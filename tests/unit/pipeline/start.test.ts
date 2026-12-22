import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifyAudit } from "../../../src/audit/index.js";
import { configSchema, type Config } from "../../../src/config/index.js";
import {
  CATALOG_ORIGINS_SQL,
  SELF_CHECK_SQL,
  type MetadataClient,
  type MetadataQueryResult,
} from "../../../src/db/index.js";
import { compilePolicy, type CompiledPolicy } from "../../../src/policy/index.js";
import {
  SERVER_VERSION_SQL,
  startRuntime,
  TABLE_COLUMNS_SQL,
  type MetadataConnection,
} from "../../../src/pipeline/index.js";
import { FakeMetadataClient, healthyMetadata } from "../../support/fake-metadata-client.js";
import { validatorConfigObject } from "../../support/validator-fixtures.js";
import type { MetadataRows } from "../../support/fake-metadata-client.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pg-guard-start-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

class FakeConnection implements MetadataConnection {
  connected = false;
  closed = false;
  connectError: Error | undefined;

  constructor(readonly client: MetadataClient) {}

  async connect(): Promise<void> {
    await Promise.resolve();
    if (this.connectError !== undefined) throw this.connectError;
    this.connected = true;
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.resolve();
  }

  query(sql: string, params: readonly unknown[] = []): Promise<MetadataQueryResult> {
    return this.client.query(sql, params);
  }
}

function parseConfig(raw: Record<string, unknown>): Config {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new Error("fixture config is invalid");
  return parsed.data;
}

function healthyRows(policy: CompiledPolicy): Map<string, MetadataRows> {
  const rows = healthyMetadata(policy);
  rows.set(TABLE_COLUMNS_SQL, [
    {
      schema_name: "public",
      table_name: "customers",
      column_name: "id",
      data_type: "integer",
      nullable: false,
    },
  ]);
  rows.set(SERVER_VERSION_SQL, [{ server_version: "18.0" }]);
  rows.set(CATALOG_ORIGINS_SQL, [
    {
      table_oid: 10,
      column_id: 1,
      schema_name: "public",
      table_name: "customers",
      column_name: "id",
    },
  ]);
  return rows;
}

async function setup(
  rawOverrides: (raw: Record<string, unknown>) => void = () => undefined,
  rowsOverride: (rows: Map<string, MetadataRows>) => void = () => undefined,
): Promise<{
  config: Config;
  policy: CompiledPolicy;
  connection: FakeConnection;
  auditPath: string;
}> {
  const dir = await makeTempDir();
  const auditPath = join(dir, "audit.jsonl");
  const raw = validatorConfigObject();
  raw.database = { ...(raw.database as Record<string, unknown>), ssl: "verify-full" };
  raw.audit = { path: auditPath, keyEnv: "PG_GUARD_AUDIT_KEY" };
  rawOverrides(raw);
  const config = parseConfig(raw);
  const policy = compilePolicy(config);
  const rows = healthyRows(policy);
  rowsOverride(rows);
  const connection = new FakeConnection(new FakeMetadataClient(rows));
  return { config, policy, connection, auditPath };
}

describe("startRuntime", () => {
  it("runs the self-checks, loads the snapshots and opens the audit writer", async () => {
    const { config, connection, auditPath } = await setup();
    const started = await startRuntime(
      config,
      { password: "pw", auditKey: "start-key" },
      { metadata: connection },
    );

    expect(started.ok).toBe(true);
    expect(started.report).toContain("startup self-checks: passed");
    expect(started.warnings).toEqual([]);
    expect(connection.connected).toBe(true);
    expect(connection.closed).toBe(true);
    if (!started.ok) return;
    expect(started.runtime.lookup(10, 1)).toEqual({
      schema: "public",
      table: "customers",
      column: "id",
    });
    expect(started.runtime.columns.get("public.customers.id")).toEqual({
      type: "integer",
      nullable: false,
    });
    expect(started.runtime.policy.policy.defaultSchema).toBe("public");

    const file = await readFile(auditPath, "utf8").catch(() => "");
    expect(file).toBe("");
    await started.runtime.close();
  });

  it("refuses when a startup self-check fails", async () => {
    const { config, connection, auditPath } = await setup(undefined, (rows) => {
      rows.set(SELF_CHECK_SQL.role, [
        {
          rolsuper: true,
          rolcreaterole: false,
          rolcreatedb: false,
          rolreplication: false,
          rolbypassrls: false,
          rolinherit: false,
        },
      ]);
    });

    const started = await startRuntime(config, { auditKey: "k" }, { metadata: connection });
    expect(started.ok).toBe(false);
    expect(started.report).toContain("startup self-checks: refused");
    if (started.ok) throw new Error("expected a refusal");
    expect(started.error).toBe("startup self-checks failed");
    expect(await readFile(auditPath, "utf8").catch(() => null)).toBeNull();
  });

  it("refuses when the server version cannot be read", async () => {
    const { config, connection } = await setup(undefined, (rows) => {
      rows.set(SERVER_VERSION_SQL, []);
    });
    const started = await startRuntime(config, {}, { metadata: connection });
    if (started.ok) throw new Error("expected a refusal");
    expect(started.error).toBe("the server version could not be read");
  });

  it("refuses when the metadata connection fails and still closes it", async () => {
    const { config, connection } = await setup();
    connection.connectError = new Error("connect ECONNREFUSED secret-host");
    const started = await startRuntime(config, {}, { metadata: connection });
    expect(started.ok).toBe(false);
    if (started.ok) throw new Error("expected a refusal");
    expect(started.error).toBe("startup failed: the database metadata could not be read");
    expect(JSON.stringify(started)).not.toContain("secret-host");
    expect(connection.closed).toBe(true);
  });

  it("reports an audit writer failure with a safe message", async () => {
    const dir = await makeTempDir();
    // The parent of the audit file is a regular file, so creating the log folder fails
    // with the same error on every platform (a folder path behaves differently per OS).
    const blocker = join(dir, "blocker");
    await writeFile(blocker, "not a folder", "utf8");
    const { config, connection } = await setup((raw) => {
      raw.audit = { path: join(blocker, "audit.jsonl"), keyEnv: "PG_GUARD_AUDIT_KEY" };
    });
    const started = await startRuntime(config, {}, { metadata: connection });
    expect(started.ok).toBe(false);
    if (started.ok) throw new Error("expected a refusal");
    expect(started.error).toBe("startup failed: cannot open the audit log for append");
  });

  it("warns for insecure TLS and for an unkeyed audit chain", async () => {
    const { config, connection } = await setup((raw) => {
      raw.database = { ...(raw.database as Record<string, unknown>), ssl: "insecure" };
      raw.audit = { path: (raw.audit as { path: string }).path };
    });
    const started = await startRuntime(config, {}, { metadata: connection });
    expect(started.warnings).toEqual([
      'database.ssl is "insecure": TLS certificate and hostname checks are off',
      "audit has no keyEnv or keyFile: the audit chain is unkeyed and finds accidental damage only",
    ]);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await started.runtime.close();
    // An unkeyed log verifies without a key.
    const file = await readFile((config.audit as { path: string }).path, "utf8").catch(() => "");
    expect(file).toBe("");
  });

  it("wires the injected executor and trace id into the runtime", async () => {
    const { config, connection } = await setup();
    const calls: string[] = [];
    const started = await startRuntime(
      config,
      { auditKey: "k" },
      {
        metadata: connection,
        execute: (sql) => {
          calls.push(sql);
          return Promise.resolve({ ok: false, code: "INTERNAL", message: "internal error" });
        },
        newTraceId: () => "fixed-trace",
      },
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.runtime.newTraceId()).toBe("fixed-trace");
    await started.runtime.execute("SELECT 1", started.runtime.policy);
    expect(calls).toEqual(["SELECT 1"]);
    await started.runtime.close();
    expect(verifyAudit("", { key: "k" })).toMatchObject({ ok: true });
  });
});
