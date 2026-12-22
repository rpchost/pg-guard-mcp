import type { CompiledPolicy, CompiledSchema } from "./compile.js";

/** Quote a SQL identifier. Names are validated by the config schema; escape anyway. */
export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Description text is written into a SQL comment: keep it one line and strip control chars. */
function sanitizeComment(value: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u0020\u007f]+/g, " ").trim();
  return cleaned.length > 200 ? `${cleaned.slice(0, 200)}...` : cleaned;
}

/**
 * Generate the L0 database role script from the compiled policy (source plan section 9.2).
 * The output is deterministic and never hand-edited: one source of truth for grants.
 */
export function generateGrantsSql(policy: CompiledPolicy): string {
  const role = quoteIdentifier(policy.database.user);
  const roleLiteral = quoteLiteral(policy.database.user);
  const database = quoteIdentifier(policy.database.database);
  const limits = policy.limits;
  const lines: string[] = [];

  lines.push("-- pg-guard-mcp: generated database role script (L0)");
  lines.push(
    "-- Generated from the compiled policy. Review before you run it. Do not edit by hand.",
  );
  lines.push(
    "-- This script does NOT set a password. Use database.passwordEnv, database.passwordFile or the PGPASSWORD environment variable.",
  );
  lines.push("--");
  lines.push("-- Notes:");
  lines.push(
    "-- * Views run with the owner's rights unless created WITH (security_invoker = true).",
  );
  lines.push(
    "--   Use curated views with a low-privilege owner, security_barrier where row filtering matters,",
  );
  lines.push("--   and FORCE ROW LEVEL SECURITY for multi-tenant data.");
  lines.push("-- * Optional hardening (affects all roles; review first):");
  lines.push(`--     REVOKE TEMPORARY, CONNECT ON DATABASE ${database} FROM PUBLIC;`);
  lines.push(`--     GRANT CONNECT ON DATABASE ${database} TO ${role};`);
  lines.push("");
  lines.push("BEGIN;");
  lines.push("");
  lines.push("DO $$");
  lines.push("BEGIN");
  lines.push(`  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${roleLiteral}) THEN`);
  lines.push(`    CREATE ROLE ${role};`);
  lines.push("  END IF;");
  lines.push("END");
  lines.push("$$;");
  lines.push("");
  lines.push(
    `ALTER ROLE ${role} WITH LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT ${String(limits.maxConcurrent)};`,
  );
  lines.push(`ALTER ROLE ${role} SET default_transaction_read_only = on;`);
  lines.push(
    `ALTER ROLE ${role} SET statement_timeout = '${String(limits.statementTimeoutMs)}ms';`,
  );
  lines.push(`ALTER ROLE ${role} SET lock_timeout = '${String(limits.statementTimeoutMs)}ms';`);
  lines.push(
    `ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '${String(limits.requestDeadlineMs)}ms';`,
  );
  lines.push(`ALTER ROLE ${role} SET work_mem = '16MB';`);
  lines.push(`ALTER ROLE ${role} SET temp_file_limit = '64MB';`);
  lines.push(
    `ALTER ROLE ${role} SET search_path = pg_catalog, ${quoteIdentifier(policy.policy.defaultSchema)}, pg_temp;`,
  );
  lines.push("");
  lines.push(`REVOKE ALL ON DATABASE ${database} FROM ${role};`);
  lines.push(`GRANT CONNECT ON DATABASE ${database} TO ${role};`);

  for (const schema of policy.policy.schemas) {
    lines.push(...schemaLines(schema, role));
  }

  lines.push("");
  lines.push("COMMIT;");
  lines.push("");
  return lines.join("\n");
}

function schemaLines(schema: CompiledSchema, role: string): string[] {
  const quotedSchema = quoteIdentifier(schema.name);
  const lines: string[] = [];
  lines.push("");
  lines.push(`-- schema ${schema.name}`);
  lines.push(`REVOKE ALL ON SCHEMA ${quotedSchema} FROM ${role};`);
  lines.push(`GRANT USAGE ON SCHEMA ${quotedSchema} TO ${role};`);
  lines.push(`REVOKE ALL ON ALL TABLES IN SCHEMA ${quotedSchema} FROM ${role};`);
  for (const table of schema.tables) {
    const relation = `${quotedSchema}.${quoteIdentifier(table.name)}`;
    const description =
      table.description !== undefined ? ` - ${sanitizeComment(table.description)}` : "";
    lines.push("");
    lines.push(`-- ${schema.name}.${table.name}${description}`);
    lines.push(`REVOKE ALL ON TABLE ${relation} FROM ${role};`);
    const columns = table.readableColumns.map(quoteIdentifier).join(", ");
    lines.push(`GRANT SELECT (${columns}) ON TABLE ${relation} TO ${role};`);
  }
  return lines;
}
