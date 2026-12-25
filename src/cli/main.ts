import type { Config } from "../config/index.js";
import { formatAuditSummary, readAuditFile, summarizeAudit, verifyAudit } from "../audit/index.js";
import { ConfigLoadError, loadAuditKey, loadConfig, loadSecrets } from "../loader/index.js";
import { createLogger } from "../logging/index.js";
import { serveOnStdio } from "../mcp/index.js";
import { startRuntime } from "../pipeline/index.js";
import { compilePolicy, generateGrantsSql, type CompiledPolicy } from "../policy/index.js";

export const PROGRAM_NAME = "pg-guard-mcp";

const USAGE = `Usage: ${PROGRAM_NAME} <command>

Commands:
  config check [path]     Validate the config file and secret sources
  generate-grants [path]  Print the SQL script for the restricted database role
  audit verify <file>     Check the audit chain and report the first bad record
  audit summary <file>    Print record counts per phase and reason code
  start [path]            Run the MCP server on stdio (runs the startup self-checks first)
  help                    Show this help
`;

export interface CliContext {
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

interface Writers {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

function writeProcessStdout(text: string): void {
  process.stdout.write(text);
}

function writeProcessStderr(text: string): void {
  process.stderr.write(text);
}

function policiesSummary(policy: CompiledPolicy): string {
  let tables = 0;
  let allowed = 0;
  let masked = 0;
  let denied = 0;
  for (const schema of policy.policy.schemas) {
    for (const table of schema.tables) {
      tables += 1;
      for (const column of table.columns) {
        if (column.class === "allowed") allowed += 1;
        else if (column.class === "masked") masked += 1;
        else denied += 1;
      }
    }
  }
  const schemas = policy.policy.schemas.length;
  const columns = allowed + masked + denied;
  return `${String(schemas)} schema(s), ${String(tables)} table(s), ${String(columns)} column(s) (${String(allowed)} allowed, ${String(masked)} masked, ${String(denied)} denied)`;
}

function configWarnings(config: Config): string[] {
  const warnings: string[] = [];
  if (config.database.ssl === "insecure") {
    warnings.push('database.ssl is "insecure": TLS certificate and hostname checks are off');
  }
  if (config.audit.keyEnv === undefined && config.audit.keyFile === undefined) {
    warnings.push("audit has no keyEnv or keyFile: the audit chain will be unkeyed");
  }
  return warnings;
}

function buildConfigReport(path: string, config: Config, policy: CompiledPolicy): string {
  const limits = policy.limits;
  const keySource =
    config.audit.keyEnv !== undefined
      ? "env"
      : config.audit.keyFile !== undefined
        ? "file"
        : "none";
  const lines = [
    `Config OK: ${path}`,
    `Database: ${policy.database.user}@${policy.database.host}:${String(policy.database.port)}/${policy.database.database} (ssl: ${policy.database.ssl})`,
    `Limits: maxRows=${String(limits.maxRows)} maxBytes=${String(limits.maxBytes)} maxCellChars=${String(limits.maxCellChars)} statementTimeoutMs=${String(limits.statementTimeoutMs)} requestDeadlineMs=${String(limits.requestDeadlineMs)} maxQueryChars=${String(limits.maxQueryChars)} maxConcurrent=${String(limits.maxConcurrent)}`,
    `Policy: defaultSchema=${policy.policy.defaultSchema}; ${policiesSummary(policy)}; extraAllowedFunctions=${String(policy.policy.extraAllowedFunctions.length)}`,
    `Audit: sqlText=${policy.audit.sqlText}, failurePolicy=${policy.audit.failurePolicy}, checkpointEvery=${String(policy.audit.checkpointEvery)}, key=${keySource}`,
  ];
  for (const warning of configWarnings(config)) {
    lines.push(`Warning: ${warning}`);
  }
  return `${lines.join("\n")}\n`;
}

function reportError(error: unknown, writers: Writers): number {
  if (error instanceof ConfigLoadError) {
    writers.err(`${PROGRAM_NAME}: ${error.message}\n`);
    return 1;
  }
  if (error instanceof Error) {
    writers.err(`${PROGRAM_NAME}: ${error.message}\n`);
    return 1;
  }
  writers.err(`${PROGRAM_NAME}: unexpected error\n`);
  return 1;
}

async function runConfigCheck(
  args: readonly string[],
  context: CliContext,
  writers: Writers,
): Promise<number> {
  const pathArg = args[0];
  const loaded = await loadConfig(pathArg, {
    ...(context.cwd !== undefined ? { cwd: context.cwd } : {}),
    ...(context.platform !== undefined ? { platform: context.platform } : {}),
  });
  await loadSecrets(loaded.config, {
    ...(context.env !== undefined ? { env: context.env } : {}),
    ...(context.platform !== undefined ? { platform: context.platform } : {}),
  });
  const policy = compilePolicy(loaded.config);
  writers.out(buildConfigReport(loaded.path, loaded.config, policy));
  return 0;
}

async function runGenerateGrants(
  args: readonly string[],
  context: CliContext,
  writers: Writers,
): Promise<number> {
  const pathArg = args[0];
  const loaded = await loadConfig(pathArg, {
    ...(context.cwd !== undefined ? { cwd: context.cwd } : {}),
    ...(context.platform !== undefined ? { platform: context.platform } : {}),
  });
  const policy = compilePolicy(loaded.config);
  writers.out(generateGrantsSql(policy));
  return 0;
}

async function runStart(
  args: readonly string[],
  context: CliContext,
  writers: Writers,
): Promise<number> {
  const pathArg = args[0];
  const loaded = await loadConfig(pathArg, {
    ...(context.cwd !== undefined ? { cwd: context.cwd } : {}),
    ...(context.platform !== undefined ? { platform: context.platform } : {}),
  });
  const secrets = await loadSecrets(loaded.config, {
    ...(context.env !== undefined ? { env: context.env } : {}),
    ...(context.platform !== undefined ? { platform: context.platform } : {}),
  });
  // Server logs are pino JSON lines on stderr; stdout stays protocol-only.
  const logger =
    context.stderr === undefined
      ? createLogger()
      : createLogger({
          stream: {
            write: (text) => {
              writers.err(text);
            },
          },
        });
  const started = await startRuntime(loaded.config, secrets, { logger });
  if (started.report.length > 0) logger.info(started.report.trimEnd());
  for (const warning of started.warnings) {
    logger.warn(warning);
  }
  if (!started.ok) {
    logger.error(started.error);
    return 1;
  }
  const handle = serveOnStdio(started.runtime, {
    onError: (text) => {
      logger.error(text.trimEnd());
    },
  });
  const shutdown = (): void => {
    void handle.close().finally(() => {
      void started.runtime.close();
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  logger.info("MCP server is listening on stdio");
  return 0;
}

async function runAuditVerifyKey(context: CliContext): Promise<string | undefined> {
  const env = context.env ?? process.env;
  const direct = env.PG_GUARD_AUDIT_KEY;
  if (direct !== undefined && direct.length > 0) return direct;
  try {
    const loaded = await loadConfig(undefined, {
      ...(context.cwd !== undefined ? { cwd: context.cwd } : {}),
      ...(context.platform !== undefined ? { platform: context.platform } : {}),
    });
    return await loadAuditKey(loaded.config, {
      env,
      ...(context.platform !== undefined ? { platform: context.platform } : {}),
    });
  } catch {
    // No usable config in the working directory: verify without a key and tell the user.
    return undefined;
  }
}

function auditFileArg(args: readonly string[], command: string, writers: Writers): string | null {
  const file = args[0];
  if (file === undefined) {
    writers.err(`${PROGRAM_NAME}: usage: ${PROGRAM_NAME} audit ${command} <file>\n`);
    return null;
  }
  return file;
}

async function runAuditVerify(
  args: readonly string[],
  context: CliContext,
  writers: Writers,
): Promise<number> {
  const file = auditFileArg(args, "verify", writers);
  if (file === null) return 1;
  const text = await readAuditFile(file);
  const key = await runAuditVerifyKey(context);
  const result = verifyAudit(text, key === undefined ? {} : { key });
  if (!result.ok) {
    writers.err(
      `${PROGRAM_NAME}: audit FAILED at record ${String(result.index)}: ${result.reason}\n`,
    );
    return 1;
  }
  const mode = key === undefined ? "unkeyed" : "keyed";
  writers.out(`Audit OK: ${String(result.records.length)} records, chain intact (${mode})\n`);
  if (key === undefined) {
    writers.err(
      `${PROGRAM_NAME}: warning: no audit key found (PG_GUARD_AUDIT_KEY or config); an unkeyed check finds accidental damage only\n`,
    );
  }
  return 0;
}

async function runAuditSummary(
  args: readonly string[],
  context: CliContext,
  writers: Writers,
): Promise<number> {
  const file = auditFileArg(args, "summary", writers);
  if (file === null) return 1;
  const text = await readAuditFile(file);
  const key = await runAuditVerifyKey(context);
  const result = verifyAudit(text, key === undefined ? {} : { key });
  if (!result.ok) {
    writers.err(
      `${PROGRAM_NAME}: audit FAILED at record ${String(result.index)}: ${result.reason}\n`,
    );
    return 1;
  }
  writers.out(formatAuditSummary(summarizeAudit(result.records)));
  return 0;
}

export async function main(argv: readonly string[], context: CliContext = {}): Promise<number> {
  const writers: Writers = {
    out: context.stdout ?? writeProcessStdout,
    err: context.stderr ?? writeProcessStderr,
  };
  const [command, subcommand, ...rest] = argv;

  if (command === "help" || command === "--help" || command === "-h") {
    writers.out(USAGE);
    return 0;
  }

  try {
    if (command === "config" && subcommand === "check") {
      return await runConfigCheck(rest, context, writers);
    }
    if (command === "generate-grants") {
      const args = subcommand === undefined ? [] : [subcommand, ...rest];
      return await runGenerateGrants(args, context, writers);
    }
    if (command === "audit" && subcommand === "verify") {
      return await runAuditVerify(rest, context, writers);
    }
    if (command === "audit" && subcommand === "summary") {
      return await runAuditSummary(rest, context, writers);
    }
    if (command === "start") {
      const args = subcommand === undefined ? [] : [subcommand, ...rest];
      return await runStart(args, context, writers);
    }
  } catch (error) {
    return reportError(error, writers);
  }

  if (command === "audit" || command === "config") {
    writers.err(
      `${PROGRAM_NAME}: the command "${command}${subcommand !== undefined ? ` ${subcommand}` : ""}" is not available yet. Run "${PROGRAM_NAME} help".\n`,
    );
    return 1;
  }

  writers.err(
    `${PROGRAM_NAME}: the command "${command ?? ""}" is not available. Run "${PROGRAM_NAME} help".\n`,
  );
  return 1;
}
