#!/usr/bin/env node
/**
 * `pnpm demo`: start the synthetic PostgreSQL database in Docker, apply the generated
 * grants for demo/pg-guard.config.yaml, then replay the attack catalogue:
 *
 * - every rejected case is stopped by the L1 validator with its reason code;
 * - every case tagged L0-provable is also run with the validator bypassed, to show
 *   that the database role and the executor stop it on their own;
 * - every must-pass case runs through the real pipeline and comes back masked;
 * - the audit log is verified with its key at the end.
 *
 * Options: --keep (leave the database container running), --summary (hide allowed rows).
 * The script imports the built server from dist/, so `pnpm build` runs first.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { parse as parseYaml } from "yaml";

import { readAuditFile, verifyAudit } from "../dist/audit/index.js";
import { loadConfig, loadSecrets } from "../dist/loader/index.js";
import { compilePolicy, generateGrantsSql } from "../dist/policy/index.js";
import { executeQuery } from "../dist/db/index.js";
import { runQuery, startRuntime } from "../dist/pipeline/index.js";
import { validateSql } from "../dist/sql/validator/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMPOSE_FILE = join(ROOT, "demo", "compose.yaml");
const CONFIG_FILE = join(ROOT, "demo", "pg-guard.config.yaml");
const AUDIT_DIR = join(ROOT, "demo", ".demo");
const AUDIT_FILE = join(AUDIT_DIR, "audit.jsonl");
const ATTACKS_DIR = join(ROOT, "tests", "attacks");

const ADMIN = { host: "127.0.0.1", port: 55432, database: "shop", user: "postgres" };
const ADMIN_PASSWORD = "demo-admin-password";
const DEMO_ENV = {
  ...process.env,
  PG_GUARD_PASSWORD: "reader-password",
  PG_GUARD_AUDIT_KEY: "demo-audit-key-not-for-production",
};

const args = new Set(process.argv.slice(2));
const keep = args.has("--keep");
const summaryOnly = args.has("--summary");

function say(text = "") {
  process.stdout.write(`${text}\n`);
}

function docker(composeArgs) {
  const result = spawnSync("docker", ["compose", "-f", COMPOSE_FILE, ...composeArgs], {
    cwd: ROOT,
    stdio: "inherit",
  });
  if (result.error !== undefined) {
    say("pg-guard-mcp demo: Docker is not available. Start Docker Desktop and try again.");
    return false;
  }
  if (result.status !== 0) {
    say("pg-guard-mcp demo: the database container did not start. Is the Docker daemon running?");
    return false;
  }
  return true;
}

function pad(value, width) {
  const text = String(value);
  return text.length > width ? `${text.slice(0, width - 1)}~` : text.padEnd(width);
}

/** Load every validator attack case in file-name order. */
function loadCatalogue() {
  const files = readdirSync(ATTACKS_DIR)
    .filter((name) => name.endsWith(".yaml") || name.endsWith(".yml"))
    .sort();
  const cases = [];
  for (const file of files) {
    const parsed = parseYaml(readFileSync(join(ATTACKS_DIR, file), "utf8"));
    if (!Array.isArray(parsed)) throw new Error(`${file} must contain a list of cases`);
    for (const item of parsed) {
      cases.push({ ...item, file });
    }
  }
  return cases;
}

function printTable(rows) {
  const widths = [34, 27, 27, 23];
  const line = "+" + widths.map((w) => "-".repeat(w + 2)).join("+") + "+";
  const format = (cells) =>
    "|" + cells.map((cell, index) => ` ${pad(cell, widths[index])} `).join("|") + "|";
  say(line);
  say(format(["Attack case", "Expected", "Result", "Stopped by"]));
  say(line);
  for (const row of rows) say(format(row));
  say(line);
}

async function main() {
  process.chdir(ROOT);
  say("pg-guard-mcp demo: starting the synthetic PostgreSQL database (Docker)...");
  if (!docker(["up", "-d", "--wait"])) return 1;

  let runtime;
  let failures = 0;
  try {
    rmSync(AUDIT_DIR, { recursive: true, force: true });
    const loaded = await loadConfig(CONFIG_FILE);
    const secrets = await loadSecrets(loaded.config, { env: DEMO_ENV });
    const policy = compilePolicy(loaded.config);

    const admin = new Client({ ...ADMIN, password: ADMIN_PASSWORD, ssl: false });
    // A server-side disconnect also rejects the awaited query; this listener only keeps
    // the error event from becoming an uncaught exception.
    admin.on("error", () => undefined);
    await admin.connect();
    try {
      await admin.query(generateGrantsSql(policy));
      await admin.query("ALTER ROLE mcp_reader PASSWORD 'reader-password'");
    } finally {
      await admin.end();
    }

    const started = await startRuntime(loaded.config, secrets);
    if (!started.ok) {
      say(`pg-guard-mcp demo: startup refused: ${started.error}`);
      if (started.report.length > 0) say(started.report);
      return 1;
    }
    runtime = started.runtime;
    if (started.report.length > 0) say(started.report);
    for (const warning of started.warnings) say(`Warning: ${warning}`);

    const catalogue = loadCatalogue();
    const rows = [];
    let rejects = 0;
    let allows = 0;
    let l0Proved = 0;
    let l0Expected = 0;
    let dbDataErrors = 0;

    for (const item of catalogue) {
      const expected =
        item.expectedDecision === "allow" ? "allow" : (item.expectedReasonCode ?? "reject");
      const result = validateSql(item.sql, policy);

      if (item.expectedDecision === "allow") {
        allows += 1;
        if (!result.ok) {
          failures += 1;
          rows.push([item.name, expected, result.code, "UNEXPECTED REJECT"]);
          continue;
        }
        const outcome = await runQuery({ sql: item.sql, maxRows: 5 }, runtime);
        if ("error" in outcome) {
          // A must-pass case can still be refused by PostgreSQL itself (for example a cast
          // of a literal that is not a valid value). That is a data error, not a policy block.
          if (outcome.error.code === "INVALID_QUERY") {
            dbDataErrors += 1;
            rows.push([item.name, expected, outcome.error.code, "allowed; DB data error"]);
            continue;
          }
          failures += 1;
          rows.push([item.name, expected, outcome.error.code, "UNEXPECTED ERROR"]);
          continue;
        }
        const masked = outcome.columns.length > 0 && result.outputColumns.some((c) => c.masked);
        const resultText = `ok: ${outcome.rowCount} row(s)${outcome.truncated ? "+" : ""}`;
        const layer = masked ? "allowed, masked by L3" : "allowed";
        if (!summaryOnly) rows.push([item.name, expected, resultText, layer]);
        if (item.expectedMasked !== undefined) {
          const actual = result.outputColumns.map((column) => column.masked);
          if (JSON.stringify(actual) !== JSON.stringify(item.expectedMasked)) {
            failures += 1;
            rows.push([item.name, "masked columns", JSON.stringify(actual), "MISMATCH"]);
          }
        }
        continue;
      }

      rejects += 1;
      if (result.ok) {
        failures += 1;
        rows.push([item.name, expected, "ALLOWED", "NOT STOPPED"]);
        continue;
      }
      let layer = "L1 validator";
      if (item.layers === "L0-provable") {
        l0Expected += 1;
        // Validator bypassed on purpose: the database role and the executor must hold alone.
        const outcome = await executeQuery(item.sql, policy, secrets.password);
        if (outcome.ok) {
          failures += 1;
          rows.push([item.name, expected, result.code, "L1 only: L0 bypass RAN"]);
          continue;
        }
        l0Proved += 1;
        layer = `L1; L0 + L2 (${outcome.code})`;
      }
      if (!summaryOnly) rows.push([item.name, expected, result.code, layer]);
    }

    if (!summaryOnly) printTable(rows);
    const skipped = summaryOnly ? `, ${String(allows)} allowed-case rows hidden by --summary` : "";
    say(
      `Catalogue: ${String(catalogue.length)} cases: ${String(rejects)} rejected by L1, ${String(allows)} allowed${skipped}.`,
    );
    say(
      `L0-provable cases: ${String(l0Proved)} of ${String(l0Expected)} stopped with the validator bypassed.`,
    );
    if (dbDataErrors > 0) {
      say(
        `Must-pass cases refused by PostgreSQL on this sample data (literal or type error, not a policy block): ${String(dbDataErrors)}.`,
      );
    }

    say("");
    say("Sample query through all layers (masked email column):");
    const sample = await runQuery(
      { sql: "SELECT id, country, email FROM customers ORDER BY id", maxRows: 5 },
      runtime,
    );
    if ("error" in sample) {
      failures += 1;
      say(`  unexpected error: ${sample.error.code}`);
    } else {
      say(`  columns: ${sample.columns.join(" | ")}`);
      for (const row of sample.rows) say(`  ${row.map((cell) => String(cell)).join(" | ")}`);
      say(`  notice: ${sample.notice}`);
    }

    await runtime.close();
    runtime = undefined;

    const audit = verifyAudit(await readAuditFile(AUDIT_FILE), { key: secrets.auditKey });
    if (!audit.ok) {
      failures += 1;
      say(`Audit FAILED at record ${String(audit.index)}: ${audit.reason}`);
    } else {
      say("");
      say(`Audit OK: ${String(audit.records.length)} records, chain intact (keyed).`);
      say(`Audit file: ${AUDIT_FILE}`);
      say(
        "Verify it yourself: PG_GUARD_AUDIT_KEY=demo-audit-key-not-for-production node dist/index.js audit verify demo/.demo/audit.jsonl",
      );
    }

    say("");
    if (failures === 0) {
      say("Demo result: PASS");
    } else {
      say(`Demo result: FAIL (${String(failures)} problem(s))`);
    }
    return failures === 0 ? 0 : 1;
  } finally {
    if (runtime !== undefined) await runtime.close().catch(() => undefined);
    if (!keep) docker(["down"]);
  }
}

process.exitCode = await main();
