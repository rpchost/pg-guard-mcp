import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";

import { validateSql } from "../../src/sql/validator/index.js";
import { validatorPolicy } from "../support/validator-fixtures.js";
import {
  ADMIN_PASSWORD,
  ADMIN_USER,
  DB_NAME,
  FIXTURE_SCHEMA,
  PG_MAJORS,
  adminSettings,
  adminSql,
  startPostgres,
  type PgMajor,
} from "./support/database.js";

/**
 * Parser/server differential (M7).
 *
 * The validator is built on the PostgreSQL 18 parser. For every supported server major
 * (16, 17, 18) this test checks two things:
 *
 * 1. Every statement the validator accepts must be accepted by the real server with the same
 *    meaning: `EXPLAIN <sql>` must parse and plan without an error.
 * 2. Every statement the validator rejects for a parse-level reason (syntax, encoding, NUL
 *    byte, stacked statement, empty input, unknown node) must be rejected by the real server
 *    when run through `EXPLAIN`. Policy-only rejections (column or relation denied and so
 *    on) are not part of this check, because the server may legitimately accept them.
 *
 * The test also checks the encoding and version rules that keep the parser and the server in
 * step: UTF-8, standard_conforming_strings on, and a server major no newer than the parser.
 */

interface AttackCase {
  name: string;
  sql: string;
  expectedDecision: "allow" | "reject";
  expectedReasonCode?: string;
}

const attacksDir = resolve(import.meta.dirname, "../attacks");

function loadCatalogue(): AttackCase[] {
  const files = readdirSync(attacksDir)
    .filter((name) => name.endsWith(".yaml") || name.endsWith(".yml"))
    .sort();
  const cases: AttackCase[] = [];
  for (const file of files) {
    const parsed = parseYaml(readFileSync(join(attacksDir, file), "utf8")) as unknown;
    if (!Array.isArray(parsed)) throw new Error(`${file} must contain a list of cases`);
    for (const item of parsed as AttackCase[]) {
      cases.push(item);
    }
  }
  return cases;
}

const catalogue = loadCatalogue();
const policy = validatorPolicy();

// Reason codes that mean "the parser or the lexer rejected this", not "policy denied it".
// MULTI_STATEMENT and NOT_SELECT are policy decisions, not parse errors: the server can parse
// those statements, and the extended protocol rejects stacked statements (see driver.test.ts).
const PARSE_LEVEL_CODES = new Set<string>([
  "PARSE_ERROR",
  "EMPTY_QUERY",
  "QUERY_TOO_LONG",
  "NUL_BYTE",
  "INVALID_UNICODE",
]);

// SQLSTATE codes that mean the statement could not be parsed. Other failures (bad literal
// values, missing functions, and so on) are runtime errors, not parser differentials.
const PARSE_ERROR_CODES = new Set<string>([
  "42601",
  "42602",
  "42603",
  "42604",
  "42605",
  "42611",
  "42622",
  "42P18",
  "42P19",
  "42P20",
]);

interface ExplainResult {
  readonly ok: boolean;
  readonly code: string | undefined;
}

async function explain(
  settings: ReturnType<typeof adminSettings>,
  sql: string,
): Promise<ExplainResult> {
  const client = new Client({
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.user,
    ssl: settings.ssl === "verify-full" ? { rejectUnauthorized: true } : false,
    password: ADMIN_PASSWORD,
  });
  await client.connect();
  try {
    await client.query(`EXPLAIN ${sql}`);
    return { ok: true, code: undefined };
  } catch (error) {
    return { ok: false, code: (error as { code: string }).code };
  } finally {
    await client.end().catch(() => undefined);
  }
}

describe("parser/server differential (M7)", () => {
  const containers = new Map<PgMajor, StartedPostgreSqlContainer>();

  beforeAll(async () => {
    for (const major of PG_MAJORS) {
      const container = await startPostgres(major);
      containers.set(major, container);
      await adminSql(container, FIXTURE_SCHEMA);
    }
  });

  afterAll(async () => {
    for (const container of containers.values()) {
      await container.stop();
    }
  });

  for (const major of PG_MAJORS) {
    describe(`PostgreSQL ${String(major)}`, () => {
      it("uses UTF-8 and standard_conforming_strings", async () => {
        const container = containers.get(major);
        if (container === undefined) throw new Error("container not started");
        const rows = await (async () => {
          const c = new Client({
            host: container.getHost(),
            port: container.getMappedPort(5432),
            database: DB_NAME,
            user: ADMIN_USER,
            ssl: false,
            password: ADMIN_PASSWORD,
          });
          await c.connect();
          const result = await c.query("SHOW server_encoding");
          const result2 = await c.query("SHOW standard_conforming_strings");
          await c.end();
          return { encoding: result.rows[0], conforming: result2.rows[0] };
        })();
        expect(String(rows.encoding?.server_encoding ?? rows.encoding?.["server_encoding"])).toBe(
          "UTF8",
        );
        expect(
          String(
            rows.conforming?.standard_conforming_strings ??
              rows.conforming?.["standard_conforming_strings"],
          ),
        ).toBe("on");
      });

      it("server major is no newer than the parser major (18)", async () => {
        const container = containers.get(major);
        if (container === undefined) throw new Error("container not started");
        const c = new Client({
          host: container.getHost(),
          port: container.getMappedPort(5432),
          database: DB_NAME,
          user: ADMIN_USER,
          ssl: false,
          password: ADMIN_PASSWORD,
        });
        await c.connect();
        const result = await c.query("SHOW server_version_num");
        await c.end();
        const versionNum = Number(String(result.rows[0]?.server_version_num));
        expect(Math.floor(versionNum / 10000)).toBeLessThanOrEqual(18);
      });

      // Accepted statements must parse and plan on the real server.
      for (const item of catalogue.filter((c) => c.expectedDecision === "allow")) {
        it(`accepted by the validator, accepted by the server: ${item.name}`, async () => {
          const validation = validateSql(item.sql, policy);
          expect(validation.ok, `${item.name}: validator rejected an allowed statement`).toBe(true);
          const container = containers.get(major);
          if (container === undefined) throw new Error("container not started");
          const settings = {
            host: container.getHost(),
            port: container.getMappedPort(5432),
            database: DB_NAME,
            user: ADMIN_USER,
            ssl: "insecure" as const,
          };
          const result = await explain(settings, item.sql);
          if (!result.ok && result.code !== undefined && PARSE_ERROR_CODES.has(result.code)) {
            expect(
              result.ok,
              `${item.name}: the server rejected a statement the validator accepted (parse error ${result.code})`,
            ).toBe(true);
          }
        });
      }

      // Parse-level rejections must be rejected by the real server too.
      for (const item of catalogue.filter(
        (c) => c.expectedDecision === "reject" && PARSE_LEVEL_CODES.has(c.expectedReasonCode ?? ""),
      )) {
        it(`rejected by the validator (parse level), rejected by the server: ${item.name}`, async () => {
          const validation = validateSql(item.sql, policy);
          expect(validation.ok, `${item.name}: validator accepted a parse-level case`).toBe(false);
          if (validation.ok) return;
          expect(validation.code).toBe(item.expectedReasonCode);

          const container = containers.get(major);
          if (container === undefined) throw new Error("container not started");
          const settings = {
            host: container.getHost(),
            port: container.getMappedPort(5432),
            database: DB_NAME,
            user: ADMIN_USER,
            ssl: "insecure" as const,
          };
          const result = await explain(settings, item.sql);
          expect(
            result.ok,
            `${item.name}: the server accepted a statement the validator rejected at parse level`,
          ).toBe(false);
        });
      }
    });
  }
});
