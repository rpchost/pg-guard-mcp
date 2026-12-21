import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigLoadError,
  loadConfig,
  loadConfigFile,
  loadSecrets,
  MAX_CONFIG_BYTES,
  MAX_SECRET_BYTES,
  modeViolation,
  secretModeViolation,
} from "../../../src/loader/index.js";
import { configSchema, type Config } from "../../../src/config/index.js";
import {
  FULL_CONFIG_YAML,
  fullConfigObject,
  minimalConfigObject,
} from "../../support/config-fixtures.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pg-guard-loader-"));
  tempDirs.push(dir);
  return dir;
}

/** Write a file with owner-only mode, so POSIX secret-file checks accept it. */
async function writeSecretFile(filePath: string, text: string): Promise<void> {
  await writeFile(filePath, text, "utf8");
  if (process.platform !== "win32") await chmod(filePath, 0o600);
}

async function expectLoadError(promise: Promise<unknown>, code: string): Promise<ConfigLoadError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigLoadError);
    const loadError = error as ConfigLoadError;
    expect(loadError.code).toBe(code);
    return loadError;
  }
  throw new Error(`expected ConfigLoadError ${code}`);
}

function makeConfig(patch: (config: Record<string, any>) => void): Config {
  const raw = JSON.parse(JSON.stringify(minimalConfigObject())) as Record<string, any>;
  patch(raw);
  const result = configSchema.safeParse(raw);
  if (!result.success) throw new Error("test config is invalid");
  return result.data;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

describe("modeViolation", () => {
  it("flags group or world write bits on POSIX", () => {
    expect(modeViolation(0o100600, "linux")).toBeNull();
    expect(modeViolation(0o100640, "linux")).toBeNull();
    expect(modeViolation(0o100644, "linux")).toBeNull();
    expect(modeViolation(0o100660, "linux")).not.toBeNull();
    expect(modeViolation(0o100620, "linux")).not.toBeNull();
    expect(modeViolation(0o100602, "linux")).not.toBeNull();
    expect(modeViolation(0o100666, "darwin")).not.toBeNull();
    expect(modeViolation(0o100777, "linux")).not.toBeNull();
  });

  it("skips the check on Windows", () => {
    expect(modeViolation(0o100666, "win32")).toBeNull();
    expect(modeViolation(0o100777, "win32")).toBeNull();
  });

  it("allows world-readable config files", () => {
    expect(modeViolation(0o100644, "linux")).toBeNull();
  });
});

describe("secretModeViolation", () => {
  it("refuses world-readable secret files on POSIX", () => {
    expect(secretModeViolation(0o100600, "linux")).toBeNull();
    expect(secretModeViolation(0o100640, "linux")).toBeNull();
    expect(secretModeViolation(0o100644, "linux")).not.toBeNull();
    expect(secretModeViolation(0o100604, "darwin")).not.toBeNull();
  });

  it("keeps the write-bit rule", () => {
    expect(secretModeViolation(0o100660, "linux")).not.toBeNull();
    expect(secretModeViolation(0o100622, "linux")).not.toBeNull();
  });

  it("skips the check on Windows", () => {
    expect(secretModeViolation(0o100644, "win32")).toBeNull();
    expect(secretModeViolation(0o100666, "win32")).toBeNull();
  });
});

describe("config loader", () => {
  it("loads a YAML config file", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "pg-guard.config.yaml");
    await writeFile(file, FULL_CONFIG_YAML, "utf8");

    const loaded = await loadConfig(file);

    expect(loaded.path).toBe(file);
    expect(loaded.config.database.host).toBe("db.example.internal");
    expect(loaded.config.limits.maxRows).toBe(50);
    expect(loaded.config.policy.extraAllowedFunctions).toEqual(["lower"]);
    const email = loaded.config.policy.schemas.public?.tables.customers?.columns.email;
    expect(email).toMatchObject({ class: "masked", mask: "partial", keepDomain: true });
  });

  it("loads a JSON config file", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "pg-guard.config.json");
    await writeFile(file, JSON.stringify(fullConfigObject()), "utf8");

    const loaded = await loadConfig(file);

    expect(loaded.config.database.user).toBe("mcp_reader");
    expect(loaded.config.audit.keyEnv).toBe("PG_GUARD_AUDIT_KEY");
  });

  it("finds a default candidate file in cwd", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "pg-guard.config.json"),
      JSON.stringify(minimalConfigObject()),
      "utf8",
    );

    const loaded = await loadConfig(undefined, { cwd: dir });

    expect(loaded.path).toBe(join(dir, "pg-guard.config.json"));
    expect(loaded.config.database.host).toBe("localhost");
  });

  it("reports a missing config file", async () => {
    const dir = await makeTempDir();
    await expectLoadError(loadConfig(undefined, { cwd: dir }), "CONFIG_NOT_FOUND");
    await expectLoadError(loadConfig(join(dir, "missing.yaml")), "CONFIG_NOT_FOUND");
  });

  it("rejects a bad extension", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "config.txt");
    await writeFile(file, "version: 1", "utf8");
    await expectLoadError(loadConfigFile(file), "CONFIG_BAD_EXTENSION");
  });

  it("rejects invalid JSON and invalid YAML", async () => {
    const dir = await makeTempDir();
    const jsonFile = join(dir, "bad.json");
    await writeFile(jsonFile, "{ not json", "utf8");
    await expectLoadError(loadConfigFile(jsonFile), "CONFIG_PARSE");

    const yamlFile = join(dir, "bad.yaml");
    await writeFile(yamlFile, "key: [unclosed", "utf8");
    await expectLoadError(loadConfigFile(yamlFile), "CONFIG_PARSE");
  });

  it("rejects an invalid config and names the bad path", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "pg-guard.config.json");
    const raw = minimalConfigObject();
    raw.unknownKey = true;
    await writeFile(file, JSON.stringify(raw), "utf8");

    const error = await expectLoadError(loadConfigFile(file), "CONFIG_INVALID");
    expect(error.message).toContain(file);
  });

  it("rejects a config file that is too large", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "big.json");
    await writeFile(file, " ".repeat(MAX_CONFIG_BYTES + 1), "utf8");
    await expectLoadError(loadConfigFile(file), "CONFIG_TOO_LARGE");
  });

  it("rejects a path that is not a file", async () => {
    const dir = await makeTempDir();
    await expectLoadError(loadConfigFile(dir), "CONFIG_UNREADABLE");
  });

  it.skipIf(process.platform === "win32")(
    "refuses a group- or world-writable config file",
    async () => {
      const dir = await makeTempDir();
      const file = join(dir, "open.json");
      await writeFile(file, JSON.stringify(minimalConfigObject()), "utf8");
      await chmod(file, 0o600);
      expect((await loadConfigFile(file, { platform: "linux" })).version).toBe(1);

      await chmod(file, 0o666);
      await expectLoadError(loadConfigFile(file, { platform: "linux" }), "CONFIG_PERMISSIONS");
    },
  );
});

describe("secret loader", () => {
  it("resolves secrets from env and leaves missing references undefined", async () => {
    const config = makeConfig((c) => {
      c.database.passwordEnv = "PG_GUARD_PASSWORD";
      c.audit.keyEnv = "PG_GUARD_AUDIT_KEY";
    });

    const secrets = await loadSecrets(config, {
      env: { PG_GUARD_PASSWORD: "pw-value", PG_GUARD_AUDIT_KEY: "key-value" },
    });

    expect(secrets).toEqual({ password: "pw-value", auditKey: "key-value" });
  });

  it("returns undefined when no secret source is configured", async () => {
    const secrets = await loadSecrets(
      makeConfig(() => undefined),
      { env: {} },
    );
    expect(secrets).toEqual({ password: undefined, auditKey: undefined });
  });

  it("fails when an env secret is missing or empty and never echoes values", async () => {
    const config = makeConfig((c) => {
      c.database.passwordEnv = "PG_GUARD_PASSWORD";
      c.audit.keyEnv = "PG_GUARD_AUDIT_KEY";
    });

    await expectLoadError(loadSecrets(config, { env: {} }), "SECRET_MISSING");
    await expectLoadError(
      loadSecrets(config, { env: { PG_GUARD_PASSWORD: "pw-value" } }),
      "SECRET_MISSING",
    );

    const error = await expectLoadError(
      loadSecrets(config, { env: { PG_GUARD_PASSWORD: "", PG_GUARD_AUDIT_KEY: "key-value" } }),
      "SECRET_EMPTY",
    );
    expect(error.message).not.toContain("key-value");

    const missingError = await expectLoadError(
      loadSecrets(config, { env: { PG_GUARD_PASSWORD: "super-secret-pw" } }),
      "SECRET_MISSING",
    );
    expect(missingError.message).not.toContain("super-secret-pw");
  });

  it("reads secrets from files and trims one trailing newline", async () => {
    const dir = await makeTempDir();
    const passwordFile = join(dir, "pw");
    const keyFile = join(dir, "key");
    await writeSecretFile(passwordFile, "file-secret\r\n");
    await writeSecretFile(keyFile, "file-key\n");
    const config = makeConfig((c) => {
      c.database.passwordFile = passwordFile;
      c.audit.keyFile = keyFile;
    });

    const secrets = await loadSecrets(config, { env: {} });

    expect(secrets).toEqual({ password: "file-secret", auditKey: "file-key" });
  });

  it("rejects missing, empty, directory and oversized secret files", async () => {
    const dir = await makeTempDir();
    const missing = join(dir, "missing");
    await expectLoadError(
      loadSecrets(
        makeConfig((c) => (c.database.passwordFile = missing)),
        { env: {} },
      ),
      "SECRET_MISSING",
    );

    const empty = join(dir, "empty");
    await writeSecretFile(empty, "\n");
    const emptyError = await expectLoadError(
      loadSecrets(
        makeConfig((c) => (c.database.passwordFile = empty)),
        { env: {} },
      ),
      "SECRET_EMPTY",
    );
    expect(emptyError.message).toContain(empty);

    await expectLoadError(
      loadSecrets(
        makeConfig((c) => (c.audit.keyFile = dir)),
        { env: {} },
      ),
      "SECRET_UNREADABLE",
    );

    const big = join(dir, "big");
    await writeSecretFile(big, "x".repeat(MAX_SECRET_BYTES + 1));
    await expectLoadError(
      loadSecrets(
        makeConfig((c) => (c.audit.keyFile = big)),
        { env: {} },
      ),
      "SECRET_TOO_LARGE",
    );
  });

  it.skipIf(process.platform === "win32")("refuses a writable secret file on POSIX", async () => {
    const dir = await makeTempDir();
    const pwFile = join(dir, "pw");
    await writeFile(pwFile, "pw-value", "utf8");
    await chmod(pwFile, 0o600);
    const config = makeConfig((c) => {
      c.database.passwordFile = pwFile;
    });

    expect((await loadSecrets(config, { env: {}, platform: "linux" })).password).toBe("pw-value");

    await chmod(pwFile, 0o644);
    await expectLoadError(
      loadSecrets(config, { env: {}, platform: "linux" }),
      "SECRET_PERMISSIONS",
    );
  });
});
