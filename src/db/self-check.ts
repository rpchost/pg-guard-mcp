import type { CompiledPolicy } from "../policy/index.js";
import { sqlStateOf } from "./errors.js";
import type { MetadataClient } from "./types.js";

/** The parser build is PostgreSQL 18. A newer server is refused (source plan section 9.3). */
export const PARSER_MAJOR = 18;
/** Oldest supported server major. */
export const MIN_SERVER_MAJOR = 16;

export type SelfCheckStatus = "pass" | "fail" | "warn";

export interface SelfCheckResult {
  readonly id: string;
  readonly status: SelfCheckStatus;
  readonly message: string;
}

export interface SelfCheckReport {
  readonly ok: boolean;
  readonly results: readonly SelfCheckResult[];
}

/**
 * Fixed, parameterised metadata queries (source plan section 9.3).
 * They never take user SQL and never go through the validator.
 */
export const SELF_CHECK_SQL = Object.freeze({
  role: `SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolinherit
FROM pg_catalog.pg_roles
WHERE rolname = current_user`,

  memberships: `SELECT r.rolname
FROM pg_catalog.pg_roles AS r
WHERE r.rolname <> current_user
  AND pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER')
  AND (
    r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
    OR r.rolname = ANY($1::text[])
  )`,

  settings: `SELECT current_setting('default_transaction_read_only') AS read_only,
       current_setting('server_encoding') AS server_encoding,
       current_setting('standard_conforming_strings') AS standard_conforming_strings`,

  version: `SELECT current_setting('server_version_num') AS server_version_num`,

  tls: `SELECT ssl
FROM pg_catalog.pg_stat_ssl
WHERE pid = pg_backend_pid()`,

  relations: `SELECT n.nspname AS schema_name,
       c.relname AS table_name,
       c.relkind AS relkind,
       c.reloptions AS reloptions,
       pg_catalog.pg_get_userbyid(c.relowner) AS owner_name
FROM pg_catalog.pg_class AS c
JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
WHERE n.nspname = ANY($1::text[])
  AND c.relname = ANY($2::text[])`,

  ownerRights: `SELECT r.rolname AS owner_name,
       r.rolsuper AS is_superuser,
       r.rolbypassrls AS bypass_rls,
       r.rolcreaterole AS can_create_role,
       r.rolcreatedb AS can_create_db,
       r.rolreplication AS can_replicate,
       EXISTS (
         SELECT 1
         FROM pg_catalog.pg_class AS c
         JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND n.nspname NOT LIKE 'pg\\_%'
           AND (
             pg_catalog.has_table_privilege(r.oid, c.oid, 'INSERT')
             OR pg_catalog.has_table_privilege(r.oid, c.oid, 'UPDATE')
             OR pg_catalog.has_table_privilege(r.oid, c.oid, 'DELETE')
             OR pg_catalog.has_table_privilege(r.oid, c.oid, 'TRUNCATE')
           )
       ) AS can_write,
       EXISTS (
         SELECT 1
         FROM pg_catalog.pg_attribute AS a
         JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid
         JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
         WHERE a.attnum > 0 AND NOT a.attisdropped
           AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND n.nspname NOT LIKE 'pg\\_%'
           AND pg_catalog.has_column_privilege(r.oid, c.oid, a.attnum, 'SELECT')
           AND NOT EXISTS (
             SELECT 1
             FROM unnest($2::text[], $3::text[], $4::text[]) AS p(schema_name, table_name, column_name)
             WHERE p.schema_name = n.nspname
               AND p.table_name = c.relname
               AND p.column_name = a.attname
           )
       ) AS can_read_outside
FROM pg_catalog.pg_roles AS r
WHERE r.rolname = ANY($1::text[])`,

  grants: `SELECT n.nspname AS schema_name,
       c.relname AS table_name,
       a.attname AS column_name,
       pg_catalog.has_column_privilege(current_user, c.oid, a.attnum, 'SELECT') AS can_select,
       pg_catalog.has_column_privilege(current_user, c.oid, a.attnum, 'INSERT') AS can_insert,
       pg_catalog.has_column_privilege(current_user, c.oid, a.attnum, 'UPDATE') AS can_update,
       pg_catalog.has_column_privilege(current_user, c.oid, a.attnum, 'REFERENCES') AS can_reference,
       pg_catalog.has_table_privilege(current_user, c.oid, 'DELETE') AS can_delete,
       pg_catalog.has_table_privilege(current_user, c.oid, 'TRUNCATE') AS can_truncate,
       pg_catalog.has_table_privilege(current_user, c.oid, 'TRIGGER') AS can_trigger
FROM pg_catalog.pg_class AS c
JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\\_%'`,

  schemaCreate: `SELECT n.nspname AS schema_name,
       pg_catalog.has_schema_privilege(current_user, n.oid, 'CREATE') AS can_create
FROM pg_catalog.pg_namespace AS n
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\\_%'`,

  functions: `SELECT p.proname AS function_name,
       p.provolatile AS volatility,
       p.prosecdef AS security_definer,
       p.proretset AS returns_set,
       p.prokind AS kind
FROM pg_catalog.pg_proc AS p
JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
WHERE n.nspname = 'pg_catalog'
  AND p.proname = ANY($1::text[])`,
});

/** Predefined roles that would widen the database boundary. */
const PRIVILEGED_ROLES: readonly string[] = Object.freeze([
  "pg_read_all_data",
  "pg_write_all_data",
  "pg_read_server_files",
  "pg_write_server_files",
  "pg_execute_server_program",
  "pg_signal_backend",
  "pg_monitor",
  "pg_maintain",
  "pg_checkpoint",
  "pg_create_subscription",
  "pg_use_reserved_connections",
]);

/** Role attributes that make a view owner broader than the read-only role. */
const UNSAFE_ROLE_FLAGS = [
  ["rolsuper", "superuser"],
  ["rolcreaterole", "createrole"],
  ["rolcreatedb", "createdb"],
  ["rolreplication", "replication"],
  ["rolbypassrls", "bypassrls"],
  ["rolinherit", "inherits privileges"],
] as const;

/** Owner rights that are broader than the policy role and let a view read or write more. */
const BROAD_OWNER_FLAGS = [
  "is_superuser",
  "bypass_rls",
  "can_create_role",
  "can_create_db",
  "can_replicate",
  "can_write",
  "can_read_outside",
] as const;

const SETTINGS_RULES = [
  {
    message: "default_transaction_read_only is not on",
    ok: (row: Readonly<Record<string, unknown>>) => isTrue(row.read_only),
  },
  {
    message: "server_encoding is not UTF8",
    ok: (row: Readonly<Record<string, unknown>>) =>
      (textValue(row.server_encoding) ?? "").toUpperCase() === "UTF8",
  },
  {
    message: "standard_conforming_strings is not on",
    ok: (row: Readonly<Record<string, unknown>>) => isTrue(row.standard_conforming_strings),
  },
] as const;

const WRITE_PRIVILEGES = [
  "can_insert",
  "can_update",
  "can_delete",
  "can_truncate",
  "can_reference",
  "can_trigger",
] as const;

const ALLOWED_RELKINDS: ReadonlySet<string> = new Set(["r", "v", "m", "p"]);

function pass(id: string, message: string): SelfCheckResult {
  return { id, status: "pass", message };
}

function fail(id: string, message: string): SelfCheckResult {
  return { id, status: "fail", message };
}

function warn(id: string, message: string): SelfCheckResult {
  return { id, status: "warn", message };
}

function textValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Read a boolean from the driver or from a raw text value. */
function isTrue(value: unknown): boolean {
  return value === true || value === "t" || value === "true" || value === "on";
}

function serverMajor(value: unknown): number | undefined {
  const raw = typeof value === "number" ? String(value) : textValue(value);
  if (raw === undefined) return undefined;
  const version = Number.parseInt(raw, 10);
  if (!Number.isFinite(version) || version < 90_000) return undefined;
  return Math.floor(version / 10_000);
}

function summarize(values: readonly string[], limit = 5): string {
  const unique = [...new Set(values)];
  const head = unique.slice(0, limit).join(", ");
  return unique.length > limit ? `${head} (+${String(unique.length - limit)} more)` : head;
}

function keyOf(row: Readonly<Record<string, unknown>>): string | undefined {
  const schema = textValue(row.schema_name);
  const table = textValue(row.table_name);
  return schema === undefined || table === undefined ? undefined : `${schema}.${table}`;
}

function hasSecurityInvoker(reloptions: unknown): boolean {
  if (!Array.isArray(reloptions)) return false;
  return reloptions.some(
    (option) => typeof option === "string" && /^security_invoker=(true|on|1)$/i.test(option),
  );
}

function hasBroadOwnerRights(row: Readonly<Record<string, unknown>>): boolean {
  return BROAD_OWNER_FLAGS.some((field) => isTrue(row[field]));
}

interface SelfCheck {
  readonly id: string;
  readonly run: (
    client: MetadataClient,
    policy: CompiledPolicy,
  ) => Promise<readonly SelfCheckResult[]>;
}

async function checkRole(client: MetadataClient): Promise<readonly SelfCheckResult[]> {
  const { rows } = await client.query(SELF_CHECK_SQL.role);
  const row = rows[0];
  if (row === undefined) {
    return [fail("role.attributes", "the database user was not found in pg_roles")];
  }
  const problems = UNSAFE_ROLE_FLAGS.filter(([field]) => isTrue(row[field])).map(
    ([, label]) => label,
  );
  return [
    problems.length === 0
      ? pass("role.attributes", "the database user has safe role attributes")
      : fail(
          "role.attributes",
          `the database user has unsafe role attributes: ${problems.join(", ")}`,
        ),
  ];
}

async function checkMemberships(client: MetadataClient): Promise<readonly SelfCheckResult[]> {
  const { rows } = await client.query(SELF_CHECK_SQL.memberships, [PRIVILEGED_ROLES]);
  if (rows.length === 0) {
    return [pass("role.memberships", "the database user is not a member of a privileged role")];
  }
  const names = rows.map((row) => textValue(row.rolname) ?? "unknown role");
  return [
    fail(
      "role.memberships",
      `the database user is a member of a privileged role: ${summarize(names)}`,
    ),
  ];
}

async function checkSettings(client: MetadataClient): Promise<readonly SelfCheckResult[]> {
  const row = (await client.query(SELF_CHECK_SQL.settings)).rows[0];
  if (row === undefined) {
    return [fail("session.settings", "the session settings are not readable")];
  }
  const problems = SETTINGS_RULES.filter((rule) => !rule.ok(row)).map((rule) => rule.message);
  return [
    problems.length === 0
      ? pass("session.settings", "the session settings are safe")
      : fail("session.settings", problems.join("; ")),
  ];
}

async function checkVersion(client: MetadataClient): Promise<readonly SelfCheckResult[]> {
  const row = (await client.query(SELF_CHECK_SQL.version)).rows[0];
  const major = serverMajor(row?.server_version_num);
  if (major === undefined) {
    return [fail("server.version", "the server version is not readable")];
  }
  if (major < MIN_SERVER_MAJOR) {
    return [
      fail(
        "server.version",
        `server major ${String(major)} is not supported (supported: ${String(MIN_SERVER_MAJOR)} to ${String(PARSER_MAJOR)})`,
      ),
    ];
  }
  if (major > PARSER_MAJOR) {
    return [
      fail(
        "server.version",
        `server major ${String(major)} is newer than the parser (PG ${String(PARSER_MAJOR)})`,
      ),
    ];
  }
  return [pass("server.version", `server major ${String(major)} is supported`)];
}

async function checkTls(
  client: MetadataClient,
  policy: CompiledPolicy,
): Promise<readonly SelfCheckResult[]> {
  if (policy.database.ssl === "insecure") {
    return [warn("connection.tls", "TLS is disabled by configuration (insecure)")];
  }
  const row = (await client.query(SELF_CHECK_SQL.tls)).rows[0];
  if (row === undefined) {
    return [fail("connection.tls", "the TLS state of the connection is not readable")];
  }
  return [
    isTrue(row.ssl)
      ? pass("connection.tls", "the connection uses TLS")
      : fail("connection.tls", "the connection does not use TLS"),
  ];
}

/** Policy columns as parallel arrays, for the "reads outside the policy" test. */
function policyColumns(policy: CompiledPolicy): {
  readonly schemas: string[];
  readonly tables: string[];
  readonly columns: string[];
} {
  const schemas: string[] = [];
  const tables: string[] = [];
  const columns: string[] = [];
  for (const schema of policy.policy.schemas) {
    for (const table of schema.tables) {
      for (const column of table.readableColumns) {
        schemas.push(schema.name);
        tables.push(table.name);
        columns.push(column);
      }
    }
  }
  return { schemas, tables, columns };
}

/** Warn when an allowed view runs with an owner that has broader rights than the policy role. */
async function viewOwnerWarning(
  client: MetadataClient,
  policy: CompiledPolicy,
  openViews: readonly { readonly key: string; readonly owner: string }[],
): Promise<SelfCheckResult | undefined> {
  if (openViews.length === 0) return undefined;
  const owners = [...new Set(openViews.map((view) => view.owner))];
  const { schemas, tables, columns } = policyColumns(policy);
  const { rows } = await client.query(SELF_CHECK_SQL.ownerRights, [
    owners,
    schemas,
    tables,
    columns,
  ]);
  const broad = new Set(
    rows
      .filter((row) => hasBroadOwnerRights(row))
      .map((row) => textValue(row.owner_name))
      .filter((name): name is string => name !== undefined),
  );
  const affected = openViews.filter((view) => broad.has(view.owner)).map((view) => view.key);
  return affected.length === 0
    ? undefined
    : warn("relations.view_owner", `views run with broader owner rights: ${summarize(affected)}`);
}

async function checkRelations(
  client: MetadataClient,
  policy: CompiledPolicy,
): Promise<readonly SelfCheckResult[]> {
  const schemas = policy.policy.schemas.map((schema) => schema.name);
  const tables = [
    ...new Set(policy.policy.schemas.flatMap((schema) => schema.tables.map((table) => table.name))),
  ];
  const { rows } = await client.query(SELF_CHECK_SQL.relations, [schemas, tables]);

  const found = new Map<string, Readonly<Record<string, unknown>>>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key !== undefined) found.set(key, row);
  }

  const missing: string[] = [];
  const badKind: string[] = [];
  const openViews: { key: string; owner: string }[] = [];
  for (const schema of policy.policy.schemas) {
    for (const table of schema.tables) {
      const key = `${schema.name}.${table.name}`;
      const row = found.get(key);
      if (row === undefined) {
        missing.push(key);
        continue;
      }
      const kind = textValue(row.relkind) ?? "unknown";
      if (!ALLOWED_RELKINDS.has(kind)) {
        badKind.push(`${key} (${kind})`);
        continue;
      }
      const owner = textValue(row.owner_name);
      if (kind === "v" && owner !== undefined && !hasSecurityInvoker(row.reloptions)) {
        openViews.push({ key, owner });
      }
    }
  }

  const results: SelfCheckResult[] = [
    missing.length === 0
      ? pass("relations.present", "all allowed relations exist")
      : fail("relations.present", `allowed relations were not found: ${summarize(missing)}`),
    badKind.length === 0
      ? pass("relations.kind", "all allowed relations have a safe kind")
      : fail("relations.kind", `relations with an unsupported kind: ${summarize(badKind)}`),
  ];
  if (openViews.length > 0) {
    results.push(
      warn(
        "relations.view_security",
        `views without security_invoker run with the owner's rights: ${summarize(openViews.map((view) => view.key))}`,
      ),
    );
    const ownerWarning = await viewOwnerWarning(client, policy, openViews);
    if (ownerWarning !== undefined) results.push(ownerWarning);
  }
  return results;
}

interface PolicyTableColumns {
  readonly readable: ReadonlySet<string>;
}

async function checkGrants(
  client: MetadataClient,
  policy: CompiledPolicy,
): Promise<readonly SelfCheckResult[]> {
  const policyTables = new Map<string, PolicyTableColumns>();
  for (const schema of policy.policy.schemas) {
    for (const table of schema.tables) {
      policyTables.set(`${schema.name}.${table.name}`, {
        readable: new Set(table.readableColumns),
      });
    }
  }

  const { rows } = await client.query(SELF_CHECK_SQL.grants);
  const found = new Set<string>();
  const missingGrants = new Set<string>();
  const overGranted = new Set<string>();
  const outsidePolicy = new Set<string>();
  const writePrivileges = new Set<string>();

  for (const row of rows) {
    const key = keyOf(row);
    const column = textValue(row.column_name);
    if (key === undefined || column === undefined) continue;
    found.add(key);

    const readable = policyTables.get(key)?.readable.has(column) ?? false;
    if (isTrue(row.can_select)) {
      if (policyTables.has(key)) {
        if (!readable) overGranted.add(`${key}.${column}`);
      } else {
        outsidePolicy.add(`${key}.${column}`);
      }
    } else if (readable) {
      missingGrants.add(`${key}.${column}`);
    }

    if (WRITE_PRIVILEGES.some((privilege) => isTrue(row[privilege]))) {
      writePrivileges.add(key);
    }
  }

  for (const key of policyTables.keys()) {
    if (!found.has(key)) missingGrants.add(key);
  }

  const columnProblems: string[] = [];
  if (missingGrants.size > 0) {
    columnProblems.push(`missing SELECT privileges: ${summarize([...missingGrants])}`);
  }
  if (overGranted.size > 0) {
    columnProblems.push(`columns outside the policy are readable: ${summarize([...overGranted])}`);
  }
  if (outsidePolicy.size > 0) {
    columnProblems.push(`tables outside the policy are readable: ${summarize([...outsidePolicy])}`);
  }

  return [
    columnProblems.length === 0
      ? pass("grants.columns", "column grants match the policy in both directions")
      : fail("grants.columns", columnProblems.join("; ")),
    writePrivileges.size === 0
      ? pass("grants.write", "the database user has no write privilege")
      : fail(
          "grants.write",
          `the database user has a write privilege on: ${summarize([...writePrivileges])}`,
        ),
  ];
}

async function checkSchemaCreate(client: MetadataClient): Promise<readonly SelfCheckResult[]> {
  const { rows } = await client.query(SELF_CHECK_SQL.schemaCreate);
  const writable = rows
    .filter((row) => isTrue(row.can_create))
    .map((row) => textValue(row.schema_name) ?? "unknown schema");
  return [
    writable.length === 0
      ? pass("schema.create", "the database user cannot create objects in any schema")
      : fail("schema.create", `the database user can create objects in: ${summarize(writable)}`),
  ];
}

async function checkFunctions(
  client: MetadataClient,
  policy: CompiledPolicy,
): Promise<readonly SelfCheckResult[]> {
  const names = policy.policy.allowedFunctions;
  if (names.length === 0) {
    return [pass("functions.allowlist", "no allowed functions are configured")];
  }

  const { rows } = await client.query(SELF_CHECK_SQL.functions, [names]);
  const byName = new Map<string, Readonly<Record<string, unknown>>[]>();
  for (const row of rows) {
    const name = textValue(row.function_name);
    if (name === undefined) continue;
    byName.set(name, [...(byName.get(name) ?? []), row]);
  }

  const missing: string[] = [];
  const volatileFunctions: string[] = [];
  const securityDefiner: string[] = [];
  const setReturning: string[] = [];
  for (const name of names) {
    const overloads = byName.get(name);
    if (overloads === undefined || overloads.length === 0) {
      missing.push(name);
      continue;
    }
    for (const row of overloads) {
      if (textValue(row.volatility) === "v") volatileFunctions.push(name);
      if (isTrue(row.security_definer)) securityDefiner.push(name);
      if (isTrue(row.returns_set)) setReturning.push(name);
    }
  }

  const problems: string[] = [];
  if (missing.length > 0) problems.push(`no pg_catalog function: ${summarize(missing)}`);
  if (volatileFunctions.length > 0) {
    problems.push(`volatile functions: ${summarize(volatileFunctions)}`);
  }
  if (securityDefiner.length > 0) {
    problems.push(`SECURITY DEFINER functions: ${summarize(securityDefiner)}`);
  }
  if (setReturning.length > 0) problems.push(`set-returning functions: ${summarize(setReturning)}`);

  return [
    problems.length === 0
      ? pass("functions.allowlist", "every allowed function is safe in pg_catalog")
      : fail("functions.allowlist", problems.join("; ")),
  ];
}

const CHECKS: readonly SelfCheck[] = [
  { id: "role.attributes", run: checkRole },
  { id: "role.memberships", run: checkMemberships },
  { id: "session.settings", run: checkSettings },
  { id: "server.version", run: checkVersion },
  { id: "connection.tls", run: checkTls },
  { id: "relations.present", run: checkRelations },
  { id: "grants.columns", run: checkGrants },
  { id: "schema.create", run: checkSchemaCreate },
  { id: "functions.allowlist", run: checkFunctions },
];

/**
 * Run every startup self-check (source plan section 9.3).
 * Fail closed: a check that throws is a failure, never a pass.
 */
export async function runStartupSelfChecks(
  client: MetadataClient,
  policy: CompiledPolicy,
): Promise<SelfCheckReport> {
  const results: SelfCheckResult[] = [];
  for (const check of CHECKS) {
    try {
      results.push(...(await check.run(client, policy)));
    } catch (error) {
      const state = sqlStateOf(error);
      const suffix = state === undefined ? "" : ` (SQLSTATE ${state})`;
      results.push(fail(check.id, `the check could not run${suffix}`));
    }
  }
  return { ok: results.every((result) => result.status !== "fail"), results };
}

/** Plain text report for stderr. No database text and no secrets appear in it. */
export function formatSelfCheckReport(report: SelfCheckReport): string {
  const lines = [report.ok ? "startup self-checks: passed" : "startup self-checks: refused"];
  for (const result of report.results) {
    lines.push(`${result.status.toUpperCase()} ${result.id}: ${result.message}`);
  }
  return lines.join("\n");
}
