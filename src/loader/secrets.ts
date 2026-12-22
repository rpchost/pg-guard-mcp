import { readFile, stat } from "node:fs/promises";
import type { Config } from "../config/index.js";
import { ConfigLoadError } from "./errors.js";
import { MAX_SECRET_BYTES, secretModeViolation } from "./file-guard.js";

export interface SecretSources {
  readonly password: string | undefined;
  readonly auditKey: string | undefined;
}

export interface SecretLoadOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

async function readSecretFile(
  filePath: string,
  label: string,
  platform: NodeJS.Platform,
): Promise<string> {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    throw new ConfigLoadError(
      "SECRET_MISSING",
      `${label} file not found or not readable: ${filePath}`,
    );
  }
  if (!info.isFile()) {
    throw new ConfigLoadError("SECRET_UNREADABLE", `${label} path is not a file: ${filePath}`);
  }
  const violation = secretModeViolation(info.mode, platform);
  if (violation !== null) {
    throw new ConfigLoadError(
      "SECRET_PERMISSIONS",
      `${label} file refused: ${violation}: ${filePath}`,
    );
  }
  if (info.size > MAX_SECRET_BYTES) {
    throw new ConfigLoadError(
      "SECRET_TOO_LARGE",
      `${label} file is larger than ${String(MAX_SECRET_BYTES)} bytes: ${filePath}`,
    );
  }
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    throw new ConfigLoadError("SECRET_UNREADABLE", `cannot read ${label} file: ${filePath}`);
  }
  const value = text.replace(/\r?\n$/, "");
  if (value.length === 0) {
    throw new ConfigLoadError("SECRET_EMPTY", `${label} file is empty: ${filePath}`);
  }
  return value;
}

function readEnvSecret(env: NodeJS.ProcessEnv, name: string, label: string): string {
  const value = env[name];
  if (value === undefined) {
    throw new ConfigLoadError(
      "SECRET_MISSING",
      `${label} environment variable is not set: ${name}`,
    );
  }
  if (value.length === 0) {
    throw new ConfigLoadError("SECRET_EMPTY", `${label} environment variable is empty: ${name}`);
  }
  return value;
}

/** Resolve only the audit key. `audit verify` needs no database password. */
export async function loadAuditKey(
  config: Config,
  options: SecretLoadOptions = {},
): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (config.audit.keyEnv !== undefined) {
    return readEnvSecret(env, config.audit.keyEnv, "audit key");
  }
  if (config.audit.keyFile !== undefined) {
    return readSecretFile(config.audit.keyFile, "audit key", platform);
  }
  return undefined;
}

/** Resolve secret references from env or files. Error messages never contain secret values. */
export async function loadSecrets(
  config: Config,
  options: SecretLoadOptions = {},
): Promise<SecretSources> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  let password: string | undefined;
  if (config.database.passwordEnv !== undefined) {
    password = readEnvSecret(env, config.database.passwordEnv, "database password");
  } else if (config.database.passwordFile !== undefined) {
    password = await readSecretFile(config.database.passwordFile, "database password", platform);
  }

  const auditKey = await loadAuditKey(config, options);

  return { password, auditKey };
}
