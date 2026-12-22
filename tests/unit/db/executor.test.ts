import { describe, expect, it } from "vitest";

import {
  buildClientConfig,
  BYTE_OVERHEAD,
  executeQuery,
  RAW_TYPES,
  type QueryExecutionOutcome,
} from "../../../src/db/index.js";
import type { CompiledPolicy } from "../../../src/policy/index.js";
import { FakeSession, FakeSessionFactory } from "../../support/fake-db-session.js";
import { validatorPolicy } from "../../support/validator-fixtures.js";

const basePolicy = validatorPolicy();
const SQL = "SELECT id FROM customers";

function pgError(code: string, message = "database error"): Error {
  return Object.assign(new Error(message), { code });
}

function withLimits(limits: Partial<CompiledPolicy["limits"]>): CompiledPolicy {
  return { ...basePolicy, limits: { ...basePolicy.limits, ...limits } };
}

function expectSuccess(outcome: QueryExecutionOutcome) {
  if (!outcome.ok) throw new Error(`expected success, got ${outcome.code}`);
  return outcome;
}

function expectFailure(outcome: QueryExecutionOutcome) {
  if (outcome.ok) throw new Error("expected failure");
  return outcome;
}

describe("query executor", () => {
  it("runs fixed transaction commands in order and returns raw rows", async () => {
    const factory = new FakeSessionFactory({
      rows: [
        ["1", "alice@example.com"],
        ["2", null],
      ],
      columns: ["id", "email"],
    });
    const outcome = await executeQuery(SQL, basePolicy, "secret-password", { factory });
    const success = expectSuccess(outcome);

    expect(success.rows).toEqual([
      ["1", "alice@example.com"],
      ["2", null],
    ]);
    expect(success.columns).toEqual(["id", "email"]);
    expect(success.fields).toEqual([
      { name: "id", tableId: 0, columnId: 0 },
      { name: "email", tableId: 0, columnId: 0 },
    ]);
    expect(success.rowCount).toBe(2);
    expect(success.truncated).toBe(false);

    const session = factory.sessions[0];
    expect(session).toBeDefined();
    if (session === undefined) return;
    expect(session.settings).toEqual({
      host: basePolicy.database.host,
      port: basePolicy.database.port,
      database: basePolicy.database.database,
      user: basePolicy.database.user,
      ssl: basePolicy.database.ssl,
    });
    expect(session.password).toBe("secret-password");
    expect(session.fetchCalls).toEqual([{ sql: SQL, maxRows: basePolicy.limits.maxRows + 1 }]);
    expect(session.commands).toEqual([
      "BEGIN READ ONLY",
      'SET LOCAL search_path = "pg_catalog", "public", "pg_temp"',
      "SET LOCAL statement_timeout = 5000",
      "SET LOCAL lock_timeout = 5000",
      "SET LOCAL idle_in_transaction_session_timeout = 10000",
      "ROLLBACK",
      "END",
    ]);
    expect(session.closed).toBe(true);
    expect(session.destroyed).toBe(false);
  });

  it("stops at maxRows and marks the result truncated", async () => {
    const policy = withLimits({ maxRows: 2 });
    const factory = new FakeSessionFactory({
      rows: [["1"], ["2"], ["3"]],
      columns: ["id"],
    });
    const success = expectSuccess(await executeQuery(SQL, policy, undefined, { factory }));
    expect(success.truncated).toBe(true);
    expect(success.rowCount).toBe(2);
    expect(success.rows).toEqual([["1"], ["2"]]);
    expect(factory.sessions[0]?.fetchCalls[0]?.maxRows).toBe(3);
  });

  it("uses the configured statement timeout values in SET LOCAL", async () => {
    const policy = withLimits({ statementTimeoutMs: 1234, requestDeadlineMs: 5678 });
    const factory = new FakeSessionFactory();
    expectSuccess(await executeQuery(SQL, policy, undefined, { factory }));
    const commands = factory.sessions[0]?.commands ?? [];
    expect(commands).toContain("SET LOCAL statement_timeout = 1234");
    expect(commands).toContain("SET LOCAL lock_timeout = 1234");
    expect(commands).toContain("SET LOCAL idle_in_transaction_session_timeout = 5678");
  });

  it("pins search_path from the compiled policy, never from the role setting", async () => {
    const policy: CompiledPolicy = {
      ...basePolicy,
      policy: {
        ...basePolicy.policy,
        defaultSchema: "sales",
        searchPath: ["pg_catalog", "sales", "pg_temp"],
      },
    };
    const factory = new FakeSessionFactory();
    expectSuccess(await executeQuery(SQL, policy, undefined, { factory }));
    const commands = factory.sessions[0]?.commands ?? [];
    expect(commands).toContain('SET LOCAL search_path = "pg_catalog", "sales", "pg_temp"');
    const begin = commands.indexOf("BEGIN READ ONLY");
    const searchPath = commands.indexOf('SET LOCAL search_path = "pg_catalog", "sales", "pg_temp"');
    const fetchIndex = commands.length;
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(searchPath).toBeGreaterThan(begin);
    expect(searchPath).toBeLessThan(fetchIndex);
  });

  it("returns QUERY_TIMEOUT when connect hangs past the Node deadline", async () => {
    const policy = withLimits({ requestDeadlineMs: 15 });
    const factory = new FakeSessionFactory({ connectHanging: true });
    const started = Date.now();
    const failure = expectFailure(await executeQuery(SQL, policy, undefined, { factory }));
    expect(failure.code).toBe("QUERY_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(2000);
    const session = factory.sessions[0];
    expect(session?.destroyed).toBe(true);
    expect(session?.closed).toBe(true);
    expect(session?.fetchCalls).toEqual([]);
  });

  it("maps a fetch error to a safe failure and still rolls back", async () => {
    const factory = new FakeSessionFactory({
      fetchError: pgError("42501", "permission denied for table customers"),
    });
    const failure = expectFailure(await executeQuery(SQL, basePolicy, "pw", { factory }));
    expect(failure.code).toBe("PERMISSION_DENIED");
    expect(failure.message).not.toContain("customers");
    expect(failure.message).not.toContain(SQL);
    const session = factory.sessions[0];
    expect(session?.rollbackCount).toBe(1);
    expect(session?.closed).toBe(true);
  });

  it("maps a connect error and does not run ROLLBACK before BEGIN", async () => {
    const factory = new FakeSessionFactory({ connectError: pgError("ECONNREFUSED") });
    const failure = expectFailure(await executeQuery(SQL, basePolicy, undefined, { factory }));
    expect(failure.code).toBe("DATABASE_UNAVAILABLE");
    const session = factory.sessions[0];
    expect(session?.commands).toEqual(["ROLLBACK"]);
    expect(session?.fetchCalls).toEqual([]);
    expect(session?.closed).toBe(true);
  });

  it("destroys the session and returns QUERY_TIMEOUT when the Node deadline fires", async () => {
    const policy = withLimits({ requestDeadlineMs: 15 });
    const factory = new FakeSessionFactory({ hanging: true });
    const failure = expectFailure(await executeQuery(SQL, policy, undefined, { factory }));
    expect(failure.code).toBe("QUERY_TIMEOUT");
    const session = factory.sessions[0];
    expect(session?.destroyed).toBe(true);
    expect(session?.closed).toBe(true);
    expect(session?.rollbackCount).toBe(1);
  });

  it("destroys the session when received bytes pass maxBytes plus overhead", async () => {
    const policy = withLimits({ maxBytes: 1024 });
    const factory = new FakeSessionFactory();
    const baseCreate = factory.create.bind(factory);
    factory.create = (settings, password) => {
      const session = baseCreate(settings, password);
      if (!(session instanceof FakeSession)) throw new Error("expected a fake session");
      session.fetchRows = () => {
        session.bytesListener?.(1024 + BYTE_OVERHEAD + 1);
        return Promise.resolve({
          rows: [["big"]],
          columns: ["v"],
          fields: [{ name: "v", tableId: 0, columnId: 0 }],
        });
      };
      return session;
    };
    const failure = expectFailure(await executeQuery(SQL, policy, undefined, { factory }));
    expect(failure.code).toBe("RESULT_TOO_LARGE");
    expect(factory.sessions[0]?.destroyed).toBe(true);
    expect(factory.sessions[0]?.closed).toBe(true);
  });

  it("stops at once when the byte limit fires during a hanging fetch", async () => {
    const policy = withLimits({ maxBytes: 1024, requestDeadlineMs: 10_000 });
    const factory = new FakeSessionFactory();
    const baseCreate = factory.create.bind(factory);
    factory.create = (settings, password) => {
      const session = baseCreate(settings, password);
      if (!(session instanceof FakeSession)) throw new Error("expected a fake session");
      session.fetchRows = () => {
        session.bytesListener?.(1024 + BYTE_OVERHEAD + 1);
        return new Promise(() => {
          // The socket is destroyed, so the cursor read never settles.
        });
      };
      return session;
    };
    const started = Date.now();
    const failure = expectFailure(await executeQuery(SQL, policy, undefined, { factory }));
    expect(failure.code).toBe("RESULT_TOO_LARGE");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("measures duration with the injected clock", async () => {
    let time = 1000;
    const factory = new FakeSessionFactory();
    const success = expectSuccess(
      await executeQuery(SQL, basePolicy, undefined, {
        factory,
        now: () => {
          time += 25;
          return time;
        },
      }),
    );
    expect(success.durationMs).toBeGreaterThan(0);
  });
});

describe("pg client config", () => {
  it("uses verify-full TLS, raw text parsers and an application name", () => {
    const config = buildClientConfig(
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
    expect(config.application_name).toBe("pg-guard-mcp");
    expect(config.password).toBe("secret");
    expect(config.types).toBe(RAW_TYPES);
  });

  it("supports explicit insecure mode and no password", () => {
    const config = buildClientConfig(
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

  it("keeps all values as raw strings", () => {
    const getParser = RAW_TYPES.getTypeParser as (oid: number) => (value: unknown) => unknown;
    const parser = getParser(114);
    expect(parser('{"a":1}')).toBe('{"a":1}');
    expect(parser("123")).toBe("123");
    expect(parser(null)).toBeNull();
  });
});
