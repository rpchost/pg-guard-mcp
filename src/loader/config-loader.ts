import { open, type FileHandle } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { configSchema, formatIssues, type Config } from "../config/index.js";
import { ConfigLoadError, type LoadErrorCode } from "./errors.js";
import { MAX_CONFIG_BYTES, modeViolation } from "./file-guard.js";

export const DEFAULT_CONFIG_CANDIDATES = [
  "pg-guard.config.yaml",
  "pg-guard.config.yml",
  "pg-guard.config.json",
] as const;

export interface ConfigLoadOptions {
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
}

export interface LoadedConfig {
  readonly path: string;
  readonly config: Config;
}

/**
 * Read a config file through one open handle: check the mode and size on that same handle,
 * then read from it. A path swap between a separate stat and read cannot change the file.
 */
async function readConfigText(filePath: string, platform: NodeJS.Platform): Promise<string> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ConfigLoadError("CONFIG_NOT_FOUND", `config file not found: ${filePath}`);
    }
    throw new ConfigLoadError("CONFIG_UNREADABLE", `cannot read config file: ${filePath}`);
  }
  try {
    let info;
    try {
      info = await handle.stat();
    } catch {
      throw new ConfigLoadError("CONFIG_UNREADABLE", `cannot read config file: ${filePath}`);
    }
    if (!info.isFile()) {
      throw new ConfigLoadError("CONFIG_UNREADABLE", `config path is not a file: ${filePath}`);
    }
    const violation = modeViolation(info.mode, platform);
    if (violation !== null) {
      throw new ConfigLoadError(
        "CONFIG_PERMISSIONS",
        `config file refused: ${violation}: ${filePath}`,
      );
    }
    if (info.size > MAX_CONFIG_BYTES) {
      throw new ConfigLoadError(
        "CONFIG_TOO_LARGE",
        `config file is larger than ${String(MAX_CONFIG_BYTES)} bytes: ${filePath}`,
      );
    }
    let text: string;
    try {
      text = await handle.readFile("utf8");
    } catch {
      throw new ConfigLoadError("CONFIG_UNREADABLE", `cannot read config file: ${filePath}`);
    }
    // The file can grow after the stat. Check the bytes actually read too.
    if (Buffer.byteLength(text, "utf8") > MAX_CONFIG_BYTES) {
      throw new ConfigLoadError(
        "CONFIG_TOO_LARGE",
        `config file is larger than ${String(MAX_CONFIG_BYTES)} bytes: ${filePath}`,
      );
    }
    return text;
  } finally {
    try {
      await handle.close();
    } catch {
      // Closing a read handle must not change the load result.
    }
  }
}

function parseConfigText(text: string, filePath: string): unknown {
  const extension = extname(filePath).toLowerCase();
  if (extension === ".json") {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ConfigLoadError("CONFIG_PARSE", `config file is not valid JSON: ${filePath}`);
    }
  }
  if (extension === ".yaml" || extension === ".yml") {
    try {
      return parseYaml(text, { maxAliasCount: 10 }) as unknown;
    } catch {
      throw new ConfigLoadError("CONFIG_PARSE", `config file is not valid YAML: ${filePath}`);
    }
  }
  throw new ConfigLoadError(
    "CONFIG_BAD_EXTENSION",
    `config file must end with .yaml, .yml or .json: ${filePath}`,
  );
}

export async function loadConfigFile(
  filePath: string,
  options: ConfigLoadOptions = {},
): Promise<Config> {
  const platform = options.platform ?? process.platform;
  const text = await readConfigText(filePath, platform);
  const raw = parseConfigText(text, filePath);
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    const lines = formatIssues(result.error);
    throw new ConfigLoadError(
      "CONFIG_INVALID",
      `config file is invalid: ${filePath}\n${lines.join("\n")}`,
    );
  }
  return result.data;
}

export async function loadConfig(
  explicitPath: string | undefined,
  options: ConfigLoadOptions = {},
): Promise<LoadedConfig> {
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  if (explicitPath !== undefined) {
    const path = resolve(cwd, explicitPath);
    return { path, config: await loadConfigFile(path, { platform }) };
  }
  for (const candidate of DEFAULT_CONFIG_CANDIDATES) {
    const path = join(cwd, candidate);
    try {
      const config = await loadConfigFile(path, { platform });
      return { path, config };
    } catch (error) {
      if (error instanceof ConfigLoadError && error.code === "CONFIG_NOT_FOUND") {
        continue;
      }
      throw error;
    }
  }
  throw new ConfigLoadError(
    "CONFIG_NOT_FOUND",
    `no config file found in ${cwd} (tried ${DEFAULT_CONFIG_CANDIDATES.join(", ")})`,
  );
}

export type { LoadErrorCode };
