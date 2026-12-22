import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuditWriter } from "../../../src/audit/index.js";
import { main, PROGRAM_NAME } from "../../../src/cli/main.js";
import { FULL_CONFIG_YAML, minimalConfigObject } from "../../support/config-fixtures.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pg-guard-cli-"));
  tempDirs.push(dir);
  return dir;
}

function capture(): {
  out: string[];
  err: string[];
  context: { stdout: (text: string) => void; stderr: (text: string) => void };
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    context: {
      stdout: (text: string) => {
        out.push(text);
      },
      stderr: (text: string) => {
        err.push(text);
      },
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

describe("cli main", () => {
  it("prints usage for help", async () => {
    const { out, context } = capture();

    await expect(main(["help"], context)).resolves.toBe(0);
    expect(out.join("")).toContain(PROGRAM_NAME);
    expect(out.join("")).toContain("config check");
    expect(out.join("")).toContain("generate-grants");
  });

  it("returns 1 for a missing command", async () => {
    const { err, context } = capture();

    await expect(main([], context)).resolves.toBe(1);
    expect(err.join("")).toContain("not available");
  });

  it("returns 1 for an unknown command and names it", async () => {
    const { err, context } = capture();

    await expect(main(["bogus"], context)).resolves.toBe(1);
    expect(err.join("")).toContain('"bogus"');
  });

  it("returns 1 for commands that belong to later milestones", async () => {
    for (const argv of [["audit"], ["audit", "bogus"], ["config"]]) {
      const { err, context } = capture();
      await expect(main(argv, context)).resolves.toBe(1);
      expect(err.join("")).toContain("not available yet");
    }
  });

  it("validates a config file and prints a safe report", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "pg-guard.config.yaml");
    await writeFile(file, FULL_CONFIG_YAML, "utf8");
    const { out, err, context } = capture();

    const code = await main(["config", "check", file], {
      ...context,
      env: { PG_GUARD_PASSWORD: "super-secret-pw", PG_GUARD_AUDIT_KEY: "super-secret-key" },
    });

    expect(code).toBe(0);
    expect(err).toEqual([]);
    const report = out.join("");
    expect(report).toContain("Config OK:");
    expect(report).toContain(
      "1 schema(s), 1 table(s), 3 column(s) (1 allowed, 1 masked, 1 denied)",
    );
    expect(report).toContain("ssl: verify-full");
    expect(report).toContain("key=env");
    expect(report).not.toContain("super-secret-pw");
    expect(report).not.toContain("super-secret-key");
  });

  it("finds a default config in cwd", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "pg-guard.config.json"),
      JSON.stringify(minimalConfigObject()),
      "utf8",
    );
    const { out, context } = capture();

    const code = await main(["config", "check"], { ...context, cwd: dir, env: {} });

    expect(code).toBe(0);
    expect(out.join("")).toContain("Config OK:");
  });

  it("warns for insecure ssl and an unkeyed audit log", async () => {
    const dir = await makeTempDir();
    const raw = minimalConfigObject() as Record<string, any>;
    raw.database.ssl = "insecure";
    const file = join(dir, "pg-guard.config.json");
    await writeFile(file, JSON.stringify(raw), "utf8");
    const { out, context } = capture();

    const code = await main(["config", "check", file], { ...context, env: {} });

    expect(code).toBe(0);
    const report = out.join("");
    expect(report).toContain('database.ssl is "insecure"');
    expect(report).toContain("audit chain will be unkeyed");
    expect(report).toContain("key=none");
  });

  it("fails config check when a required secret is missing", async () => {
    const dir = await makeTempDir();
    const raw = minimalConfigObject() as Record<string, any>;
    raw.database.passwordEnv = "PG_GUARD_PASSWORD";
    const file = join(dir, "pg-guard.config.json");
    await writeFile(file, JSON.stringify(raw), "utf8");
    const { out, err, context } = capture();

    const code = await main(["config", "check", file], { ...context, env: {} });

    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("")).toContain("PG_GUARD_PASSWORD");
  });

  it("fails config check for an invalid config and mentions the bad path", async () => {
    const dir = await makeTempDir();
    const raw = minimalConfigObject();
    raw.extra = true;
    const file = join(dir, "pg-guard.config.json");
    await writeFile(file, JSON.stringify(raw), "utf8");
    const { out, err, context } = capture();

    const code = await main(["config", "check", file], { ...context, env: {} });

    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("")).toContain("config file is invalid");
  });

  it("fails config check when the config file is missing", async () => {
    const dir = await makeTempDir();
    const { err, context } = capture();

    const code = await main(["config", "check", join(dir, "none.yaml")], {
      ...context,
      env: {},
    });

    expect(code).toBe(1);
    expect(err.join("")).toContain("config file not found");
  });

  it("prints the grants SQL without needing secrets", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "pg-guard.config.yaml");
    await writeFile(file, FULL_CONFIG_YAML, "utf8");
    const { out, err, context } = capture();

    const code = await main(["generate-grants", file], { ...context, env: {} });

    expect(code).toBe(0);
    expect(err).toEqual([]);
    const sql = out.join("");
    expect(sql).toContain('CREATE ROLE "mcp_reader"');
    expect(sql).toContain('GRANT SELECT ("email", "id")');
  });

  it("reports a load error for generate-grants", async () => {
    const dir = await makeTempDir();
    const { out, err, context } = capture();

    const code = await main(["generate-grants", join(dir, "missing.yaml")], {
      ...context,
      env: {},
    });

    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("")).toContain("config file not found");
  });

  it("fails start when the config file is missing", async () => {
    const dir = await makeTempDir();
    const { out, err, context } = capture();

    const code = await main(["start", join(dir, "none.yaml")], { ...context, env: {} });

    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("")).toContain("config file not found");
  });

  it("fails start when a required secret is missing", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "pg-guard.config.yaml");
    await writeFile(file, FULL_CONFIG_YAML, "utf8");
    const { out, err, context } = capture();

    const code = await main(["start", file], { ...context, env: {} });

    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("")).toContain("database password environment variable is not set");
  });

  it("mentions start in the help text", async () => {
    const { out, context } = capture();
    await expect(main(["help"], context)).resolves.toBe(0);
    expect(out.join("")).toContain("start [path]");
  });

  it("prints usage when audit verify or summary has no file", async () => {
    for (const argv of [
      ["audit", "verify"],
      ["audit", "summary"],
    ]) {
      const { out, err, context } = capture();
      await expect(main(argv, { ...context, env: {} })).resolves.toBe(1);
      expect(out).toEqual([]);
      expect(err.join("")).toContain("usage");
    }
  });

  it("verifies and summarizes a keyed audit log with the key from the environment", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "audit.jsonl");
    const writer = await AuditWriter.open({
      path: file,
      key: "cli-audit-key",
      sqlText: "full",
      checkpointEvery: 100,
    });
    await writer.reject({
      traceId: "t1",
      tool: "query",
      sql: "SELECT ssn FROM customers",
      reasonCode: "COLUMN_DENIED",
    });
    await writer.reject({
      traceId: "t2",
      tool: "query",
      sql: "SELECT 1",
      reasonCode: "PARSE_ERROR",
    });
    await writer.close();
    const env = { PG_GUARD_AUDIT_KEY: "cli-audit-key" };

    const verify = capture();
    const code = await main(["audit", "verify", file], { ...verify.context, env });
    expect(code).toBe(0);
    expect(verify.err).toEqual([]);
    expect(verify.out.join("")).toContain("Audit OK: 2 records, chain intact (keyed)");

    const summary = capture();
    const summaryCode = await main(["audit", "summary", file], { ...summary.context, env });
    expect(summaryCode).toBe(0);
    expect(summary.out.join("")).toContain("Records: 2");
    expect(summary.out.join("")).toContain("  COLUMN_DENIED: 1");
    expect(summary.out.join("")).not.toContain("SELECT");
  });

  it("fails audit verify and summary for a tampered log", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "audit.jsonl");
    const writer = await AuditWriter.open({
      path: file,
      key: "cli-audit-key",
      sqlText: "full",
      checkpointEvery: 100,
    });
    await writer.reject({
      traceId: "t1",
      tool: "query",
      sql: "SELECT 1",
      reasonCode: "PARSE_ERROR",
    });
    await writer.close();
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replace("PARSE_ERROR", "OK"), "utf8");
    const env = { PG_GUARD_AUDIT_KEY: "cli-audit-key" };

    const verify = capture();
    expect(await main(["audit", "verify", file], { ...verify.context, env })).toBe(1);
    expect(verify.err.join("")).toContain("audit FAILED at record 1: MAC");

    const summary = capture();
    expect(await main(["audit", "summary", file], { ...summary.context, env })).toBe(1);
    expect(summary.out).toEqual([]);
  });

  it("verifies an unkeyed log and warns that the check has no key", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "audit.jsonl");
    const writer = await AuditWriter.open({
      path: file,
      sqlText: "full",
      checkpointEvery: 100,
    });
    await writer.reject({
      traceId: "t1",
      tool: "query",
      sql: "SELECT 1",
      reasonCode: "PARSE_ERROR",
    });
    await writer.close();

    const verify = capture();
    const code = await main(["audit", "verify", file], {
      ...verify.context,
      cwd: dir,
      env: {},
    });
    expect(code).toBe(0);
    expect(verify.out.join("")).toContain("chain intact (unkeyed)");
    expect(verify.err.join("")).toContain("no audit key");
  });

  it("reports a safe error when the audit file is missing", async () => {
    const dir = await makeTempDir();
    const { out, err, context } = capture();
    const code = await main(["audit", "verify", join(dir, "missing.jsonl")], {
      ...context,
      env: {},
    });
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("")).toContain("cannot read the audit log file");
  });
});
