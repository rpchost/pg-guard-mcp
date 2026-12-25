import { randomUUID } from "node:crypto";
import {
  AuditIntegrityError,
  AuditIoError,
  AuditUnavailableError,
  AuditWriter,
} from "../audit/index.js";
import type { Config } from "../config/index.js";
import {
  executeQuery,
  formatSelfCheckReport,
  loadCatalogOrigins,
  originKey,
  PgMetadataClient,
  runStartupSelfChecks,
  type MetadataClient,
  type QueryExecutionOutcome,
} from "../db/index.js";
import { createNoopLogger, type Logger } from "../logging/index.js";
import type { CatalogOriginLookup } from "../masking/index.js";
import { compilePolicy, type CompiledPolicy } from "../policy/index.js";
import { loadColumnMetadata, type ColumnMetadataMap } from "./catalog.js";
import { Semaphore } from "./semaphore.js";

/** Fixed metadata query for the audit `serverVersion` field. */
export const SERVER_VERSION_SQL = "SELECT current_setting('server_version') AS server_version";

/** A metadata connection with a lifecycle. `startRuntime` closes it before returning. */
export interface MetadataConnection extends MetadataClient {
  connect(): Promise<void>;
  close(): Promise<void>;
}

/** Everything the MCP tools need. One runtime per server process (single-process assumption). */
export interface Runtime {
  readonly policy: CompiledPolicy;
  readonly audit: AuditWriter;
  readonly lookup: CatalogOriginLookup;
  readonly columns: ColumnMetadataMap;
  readonly slots: Semaphore;
  readonly execute: (sql: string, policy: CompiledPolicy) => Promise<QueryExecutionOutcome>;
  readonly logger: Logger;
  readonly newTraceId: () => string;
  readonly close: () => Promise<void>;
}

export interface RuntimeSecrets {
  readonly password?: string | undefined;
  readonly auditKey?: string | undefined;
}

export interface StartupDeps {
  /** Test seam: a fake metadata connection instead of a real PostgreSQL one. */
  readonly metadata?: MetadataConnection;
  readonly execute?: Runtime["execute"];
  readonly logger?: Logger;
  readonly newTraceId?: () => string;
}

export type RuntimeStart =
  | {
      readonly ok: true;
      readonly runtime: Runtime;
      readonly report: string;
      readonly warnings: string[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly report: string;
      readonly warnings: string[];
    };

function startupWarnings(config: Config): string[] {
  const warnings: string[] = [];
  if (config.database.ssl === "insecure") {
    warnings.push('database.ssl is "insecure": TLS certificate and hostname checks are off');
  }
  if (config.audit.keyEnv === undefined && config.audit.keyFile === undefined) {
    warnings.push(
      "audit has no keyEnv or keyFile: the audit chain is unkeyed and finds accidental damage only",
    );
  }
  return warnings;
}

function startupErrorMessage(error: unknown): string {
  if (
    error instanceof AuditIntegrityError ||
    error instanceof AuditUnavailableError ||
    error instanceof AuditIoError
  ) {
    return error.message;
  }
  return "the database metadata could not be read";
}

/**
 * Prepare the runtime for `start` (source plan sections 9.3 and Appendix A):
 * compile the policy, run the startup self-checks, load the catalog snapshots once,
 * open the audit writer, and build the tool dependencies.
 * Refuses (ok: false) on any self-check failure or metadata failure.
 */
export async function startRuntime(
  config: Config,
  secrets: RuntimeSecrets,
  deps: StartupDeps = {},
): Promise<RuntimeStart> {
  const warnings = startupWarnings(config);

  let policy: CompiledPolicy;
  try {
    policy = compilePolicy(config);
  } catch {
    return {
      ok: false,
      error: "the policy could not be compiled",
      report: "",
      warnings,
    };
  }

  const metadata: MetadataConnection =
    deps.metadata ??
    new PgMetadataClient(
      {
        host: policy.database.host,
        port: policy.database.port,
        database: policy.database.database,
        user: policy.database.user,
        ssl: policy.database.ssl,
      },
      secrets.password,
    );

  let report = "";
  try {
    await metadata.connect();
    const checks = await runStartupSelfChecks(metadata, policy);
    report = formatSelfCheckReport(checks);
    if (!checks.ok) {
      return { ok: false, error: "startup self-checks failed", report, warnings };
    }

    const versionResult = await metadata.query(SERVER_VERSION_SQL);
    const serverVersion = versionResult.rows[0]?.server_version;
    if (typeof serverVersion !== "string" || serverVersion.length === 0) {
      return { ok: false, error: "the server version could not be read", report, warnings };
    }

    const schemaNames = policy.policy.schemas.map((schema) => schema.name);
    const originMap = await loadCatalogOrigins(metadata, schemaNames);
    const lookup: CatalogOriginLookup = (tableId, columnId) =>
      originMap.get(originKey(tableId, columnId));
    const columns = await loadColumnMetadata(metadata, policy);

    const audit = await AuditWriter.open({
      path: policy.audit.path,
      sqlText: policy.audit.sqlText,
      checkpointEvery: policy.audit.checkpointEvery,
      serverVersion,
      ...(secrets.auditKey !== undefined ? { key: secrets.auditKey } : {}),
    });

    const execute: Runtime["execute"] =
      deps.execute ?? ((sql, currentPolicy) => executeQuery(sql, currentPolicy, secrets.password));
    const runtime: Runtime = {
      policy,
      audit,
      lookup,
      columns,
      slots: new Semaphore(policy.limits.maxConcurrent),
      execute,
      logger: deps.logger ?? createNoopLogger(),
      newTraceId: deps.newTraceId ?? randomUUID,
      close: async () => {
        await audit.close();
      },
    };
    return { ok: true, runtime, report, warnings };
  } catch (error) {
    return { ok: false, error: `startup failed: ${startupErrorMessage(error)}`, report, warnings };
  } finally {
    try {
      await metadata.close();
    } catch {
      // Closing a failed connection must not change the startup decision.
    }
  }
}
