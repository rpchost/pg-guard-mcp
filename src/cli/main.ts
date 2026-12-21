import type { Config } from "../config/index.js";
import { ConfigLoadError, loadConfig, loadSecrets } from "../loader/index.js";
import { compilePolicy, generateGrantsSql, type CompiledPolicy } from "../policy/index.js";

export const PROGRAM_NAME = "pg-guard-mcp";

const USAGE = `Usage: ${PROGRAM_NAME} <command>

Commands:
  config check [path]     Validate the config file and secret sources
  generate-grants [path]  Print the SQL script for the restricted database role
  help                    Show this help

Later milestones:
  start, audit verify, audit summary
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
  } catch (error) {
    return reportError(error, writers);
  }

  if (command === "start" || command === "audit" || command === "config") {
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
