import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import v8 from "node:v8";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { verifyAudit } from "../../src/audit/index.js";
import { configSchema } from "../../src/config/index.js";
import { compilePolicy, generateGrantsSql } from "../../src/policy/index.js";
import { runQuery, startRuntime, type Runtime } from "../../src/pipeline/index.js";
import { validatorConfigObject } from "../support/validator-fixtures.js";
import {
  ADMIN_PASSWORD,
  ADMIN_USER,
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
 * M7 load smoke test: send many concurrent requests through the real pipeline and
 * check that memory, sockets, database sessions and audit records stay bounded.
 * It is a smoke test, not a benchmark. The limits are generous so the test stays
 * stable on CI runners.
 */

const AUDIT_KEY = "load-smoke-audit-key";
const ALLOWED_SQL = "SELECT id, email AS contact FROM customers WHERE id > 0 ORDER BY id";
const DENIED_SQL = "SELECT ssn FROM customers";
const WARMUP_ALLOWED = 10;
const ROUNDS = 3;
const REQUESTS_PER_ROUND = 100;
const REJECTED_PER_ROUND = 40;
const ALLOWED_PER_ROUND = REQUESTS_PER_ROUND - REJECTED_PER_ROUND;
const EXPECTED_ALLOWED = WARMUP_ALLOWED + ROUNDS * ALLOWED_PER_ROUND;
const EXPECTED_REJECTED = ROUNDS * REJECTED_PER_ROUND;
const EXPECTED_RECORDS = EXPECTED_ALLOWED * 2 + EXPECTED_REJECTED;
const EXPECTED_TRACES = WARMUP_ALLOWED + ROUNDS * REQUESTS_PER_ROUND;
const READER_SESSIONS_SQL =
  "SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = $1 AND application_name = 'pg-guard-mcp'";

const MIB = 1024 * 1024;
const HEAP_GROWTH_LIMIT_MIB = 64;
const RSS_GROWTH_LIMIT_MIB = 192;

function collectGarbage(): void {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc") as (() => void) | undefined;
  gc?.();
}

function tcpSocketCount(): number {
  return process.getActiveResourcesInfo().filter((name) => name === "TCPSocketWrap").length;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(
  condition: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return true;
    if (Date.now() >= deadline) return false;
    await delay(25);
  }
}

async function readerSessionCount(client: Client): Promise<number> {
  const result = await client.query(READER_SESSIONS_SQL, [READER_ROLE]);
  return (result.rows[0] as { n: number } | undefined)?.n ?? 0;
}

async function readerConnectionCount(container: StartedPostgreSqlContainer): Promise<number> {
  return withClient(adminSettings(container), ADMIN_PASSWORD, readerSessionCount);
}

async function runLoadRound(runtime: Runtime, requests: readonly boolean[]): Promise<void> {
  await Promise.all(
    requests.map(async (rejected) => {
      const result = await runQuery({ sql: rejected ? DENIED_SQL : ALLOWED_SQL }, runtime);
      if (rejected) {
        expect(result).toMatchObject({ error: { code: "COLUMN_DENIED" } });
        return;
      }
      if ("error" in result) {
        throw new Error(`allowed query failed: ${JSON.stringify(result)}`);
      }
      expect(result.columns).toEqual(["id", "contact"]);
      expect(result.rowCount).toBe(5);
      expect(result.truncated).toBe(false);
      expect(result.rows.map((row) => row[1])).toEqual(
        Array.from({ length: 5 }, () => "***@example.com"),
      );
      expect(JSON.stringify(result)).not.toContain("a@example.com");
    }),
  );
}

describe("load smoke test on real PostgreSQL 18 (M7)", () => {
  let container: StartedPostgreSqlContainer;
  let runtime: Runtime | undefined;
  let tempDir: string | undefined;
  let auditPath: string;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "pg-guard-load-"));
    auditPath = join(tempDir, "audit.jsonl");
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
    raw.audit = { path: auditPath, keyEnv: "PG_GUARD_AUDIT_KEY" };
    const parsed = configSchema.safeParse(raw);
    if (!parsed.success) throw new Error("integration config is invalid");
    const policy = compilePolicy(parsed.data);
    await adminSql(container, generateGrantsSql(policy));
    await adminSql(container, `ALTER ROLE ${READER_ROLE} PASSWORD '${READER_PASSWORD}'`);

    const started = await startRuntime(parsed.data, {
      password: READER_PASSWORD,
      auditKey: AUDIT_KEY,
    });
    if (!started.ok) {
      throw new Error(`startup refused: ${started.error}\n${started.report}`);
    }
    runtime = started.runtime;
  });

  afterAll(async () => {
    await runtime?.close();
    await (container as StartedPostgreSqlContainer | undefined)?.stop();
    if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true });
  });

  it("keeps memory, sockets, database sessions and audit records bounded under concurrent load", async () => {
    if (runtime === undefined) throw new Error("runtime is not started");
    const activeRuntime = runtime;
    const maxConcurrent = activeRuntime.policy.limits.maxConcurrent;
    const expectedCheckpoints = Math.floor(
      EXPECTED_RECORDS / activeRuntime.policy.audit.checkpointEvery,
    );

    // Warm up the parser and driver, then take a clean baseline.
    {
      const warmup = await Promise.all(
        Array.from({ length: WARMUP_ALLOWED }, () => runQuery({ sql: ALLOWED_SQL }, activeRuntime)),
      );
      expect(warmup.every((result) => !("error" in result))).toBe(true);
    }
    const drainedBefore = await waitFor(async () => (await readerConnectionCount(container)) === 0);
    expect(drainedBefore).toBe(true);
    collectGarbage();
    const baselineMemory = process.memoryUsage();
    const baselineSockets = tcpSocketCount();

    // Sample the server-side session count while the requests run.
    const settings = adminSettings(container);
    const admin = new Client({
      host: settings.host,
      port: settings.port,
      database: DB_NAME,
      user: ADMIN_USER,
      password: ADMIN_PASSWORD,
      ssl: false,
    });
    await admin.connect();
    let peakSessions = 0;
    const sampling = { active: true };
    const sampler = (async () => {
      while (sampling.active) {
        peakSessions = Math.max(peakSessions, await readerSessionCount(admin));
        await delay(10);
      }
    })();

    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const requests = Array.from({ length: REQUESTS_PER_ROUND }, (_, i) => i % 5 < 2);
        await runLoadRound(activeRuntime, requests);
      }
    } finally {
      sampling.active = false;
      await sampler;
      await admin.end();
    }

    // The semaphore must cap concurrent query sessions, and every session must close.
    expect(peakSessions).toBeGreaterThan(0);
    expect(peakSessions).toBeLessThanOrEqual(maxConcurrent);
    const drainedAfter = await waitFor(async () => (await readerConnectionCount(container)) === 0);
    expect(drainedAfter).toBe(true);

    // Node must not keep TCP sockets open after the requests finish.
    const socketsSettled = await waitFor(() => tcpSocketCount() <= baselineSockets);
    expect(socketsSettled).toBe(true);

    // Memory growth after garbage collection must stay under the smoke-test limits.
    collectGarbage();
    const afterMemory = process.memoryUsage();
    const heapGrowthMiB = (afterMemory.heapUsed - baselineMemory.heapUsed) / MIB;
    const rssGrowthMiB = (afterMemory.rss - baselineMemory.rss) / MIB;
    expect(heapGrowthMiB, `heap growth ${heapGrowthMiB.toFixed(1)} MiB`).toBeLessThan(
      HEAP_GROWTH_LIMIT_MIB,
    );
    expect(rssGrowthMiB, `rss growth ${rssGrowthMiB.toFixed(1)} MiB`).toBeLessThan(
      RSS_GROWTH_LIMIT_MIB,
    );

    // Every request must leave exactly its expected audit records, and the chain must verify.
    const text = await readFile(auditPath, "utf8");
    const verified = verifyAudit(text, { key: AUDIT_KEY });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.records).toHaveLength(EXPECTED_RECORDS + expectedCheckpoints);
    const phases: Record<string, number> = {
      started: 0,
      completed: 0,
      rejected: 0,
      error: 0,
      checkpoint: 0,
    };
    for (const record of verified.records) {
      phases[record.phase] = (phases[record.phase] ?? 0) + 1;
    }
    expect(phases).toEqual({
      started: EXPECTED_ALLOWED,
      completed: EXPECTED_ALLOWED,
      rejected: EXPECTED_REJECTED,
      error: 0,
      checkpoint: expectedCheckpoints,
    });
    const requestRecords = verified.records.filter((record) => record.phase !== "checkpoint");
    const rejectedRecords = requestRecords.filter((record) => record.phase === "rejected");
    expect(rejectedRecords.every((record) => record.reasonCode === "COLUMN_DENIED")).toBe(true);
    const completedRecords = requestRecords.filter((record) => record.phase === "completed");
    expect(completedRecords.every((record) => record.rowCount === 5)).toBe(true);
    expect(new Set(requestRecords.map((record) => record.traceId)).size).toBe(EXPECTED_TRACES);
  });
});
