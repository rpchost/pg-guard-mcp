import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { configSchema, type Config } from "../../src/config/index.js";
import { executeQuery } from "../../src/db/index.js";
import { compilePolicy, generateGrantsSql, type CompiledPolicy } from "../../src/policy/index.js";
import { validatorConfigObject } from "../support/validator-fixtures.js";
import {
  adminSettings,
  adminSql,
  DB_NAME,
  FIXTURE_SCHEMA,
  READER_PASSWORD,
  READER_ROLE,
  startPostgres,
  withClient,
} from "./support/database.js";

/**
 * Security review finding: the validator resolves unqualified names as pg_catalog first,
 * then the default schema, but the query session used the role's search_path setting.
 * A schema placed before pg_catalog can shadow an allowlisted function.
 * This test shows the shadow works without the pin and fails with the executor's SET LOCAL.
 */
describe("hardening: the query session pins search_path (PostgreSQL 18)", () => {
  let container: StartedPostgreSqlContainer;
  let config: Config;
  let policy: CompiledPolicy;

  beforeAll(async () => {
    container = await startPostgres(18);
    await adminSql(container, FIXTURE_SCHEMA);
    const settings = adminSettings(container);
    const raw = validatorConfigObject();
    raw.database = {
      host: settings.host,
      port: settings.port,
      database: DB_NAME,
      user: READER_ROLE,
      ssl: "insecure",
    };
    raw.audit = { path: "unused.jsonl", keyEnv: "PG_GUARD_AUDIT_KEY" };
    const parsed = configSchema.safeParse(raw);
    if (!parsed.success) throw new Error("integration config is invalid");
    config = parsed.data;
    policy = compilePolicy(config);
    await adminSql(container, generateGrantsSql(policy));
    await adminSql(container, `ALTER ROLE ${READER_ROLE} PASSWORD '${READER_PASSWORD}'`);

    // Simulate a role setting that puts another schema before pg_catalog and a function
    // there that shadows the allowlisted pg_catalog.lower.
    await adminSql(
      container,
      "CREATE FUNCTION public.lower(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'shadowed'::text $$",
    );
    await adminSql(container, `ALTER ROLE ${READER_ROLE} SET search_path = public, pg_catalog`);
  });

  afterAll(async () => {
    await (container as StartedPostgreSqlContainer | undefined)?.stop();
  });

  it("shows the role search_path can shadow lower() without the pin", async () => {
    const settings = {
      ...policy.database,
      host: adminSettings(container).host,
      port: adminSettings(container).port,
    };
    const rows = await withClient(settings, READER_PASSWORD, async (client) => {
      const result = await client.query("SELECT lower('X') AS v");
      return result.rows as { v: string }[];
    });
    expect(rows[0]?.v).toBe("shadowed");
  });

  it("calls pg_catalog.lower because the executor sets a fixed search_path", async () => {
    const outcome = await executeQuery("SELECT lower('X') AS v", policy, READER_PASSWORD);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.rows).toEqual([["x"]]);
  });
});
