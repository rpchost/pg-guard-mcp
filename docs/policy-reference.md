# Policy Reference

Status: v0.1.0. This is the reference for `pg-guard.config.yaml` (or `.yml` / `.json`), the SQL
rules, the reason codes and the CLI.

## 1. Config file

The config is strict: **unknown keys are errors**, there is no `${VAR}` interpolation, and the
file is loaded once at startup (restart to change it). The server looks for
`pg-guard.config.yaml`, `pg-guard.config.yml` or `pg-guard.config.json` in the current directory
when no path is given.

On POSIX, a config file that is group- or world-writable is refused. The limit is 256 KB; YAML
aliases are bounded to 10.

```yaml
version: 1
database:
  host: db.example.internal
  port: 5432
  database: appdb
  user: mcp_reader
  passwordEnv: PG_GUARD_PASSWORD
  ssl: verify-full
limits:
  maxRows: 100
  maxBytes: 65536
  maxCellChars: 500
  statementTimeoutMs: 5000
  requestDeadlineMs: 10000
  maxQueryChars: 8192
  maxConcurrent: 4
policy:
  defaultSchema: public
  schemas:
    public:
      tables:
        customers:
          description: Customer accounts
          columns:
            id: { class: allowed }
            country: { class: allowed }
            created_at: { class: allowed }
            email: { class: masked, mask: partial, keepDomain: true }
            ssn: { class: denied }
  extraAllowedFunctions: []
audit:
  path: ./audit/pg-guard-audit.jsonl
  sqlText: full
  keyEnv: PG_GUARD_AUDIT_KEY
  auditFailurePolicy: fail-closed
  checkpointEvery: 100
```

### 1.1 Top level

| Key | Type | Required | Notes |
| --- | --- | --- | --- |
| `version` | `1` | yes | Schema version. Any other value is invalid. |
| `database` | object | yes | Connection settings. |
| `limits` | object | no | Defaults in the table below. |
| `policy` | object | yes | Tables, columns and functions the model may use. |
| `audit` | object | yes | Audit log settings. |

### 1.2 `database`

| Key | Type | Default | Rules |
| --- | --- | --- | --- |
| `host` | string | - | Required. 1 to 255 characters. |
| `port` | integer | `5432` | 1 to 65535. |
| `database` | identifier | - | Required. Simple SQL identifier. |
| `user` | identifier | - | Required. Must not start with `pg_`. |
| `passwordEnv` | env name | - | Name of an environment variable that holds the password. |
| `passwordFile` | string | - | Path to a file that holds the password (first line; one trailing newline removed). 1 to 4096 characters. |
| `ssl` | `verify-full` \| `insecure` | `verify-full` | `verify-full` checks the certificate and hostname. `insecure` turns TLS off, must be set explicitly, and prints a startup warning. |

Use `passwordEnv` or `passwordFile`, not both. If neither is set, the driver falls back to
`PGPASSWORD` (standard `pg` behavior). Client certificates and `PGPASSFILE` are not part of the
v0.1.0 config schema.

A secret file is read through one open handle: it must be a regular file, at most 4 KB, and on
POSIX it must not be group- or world-writable or world-readable. The same handle is used for the
mode/size check and the read, and the bytes read are checked against the size limit again.

### 1.3 `limits`

| Key | Default | Min | Max | Meaning |
| --- | ---: | ---: | ---: | --- |
| `maxRows` | 100 | 1 | 10000 | Rows returned per `query`. `maxRows + 1` rows are fetched to detect truncation. A tool call can pass a lower `maxRows`, never higher. |
| `maxBytes` | 65536 | 1024 | 16777216 | Cap on the JSON result size (rows dropped from the end, `truncated: true`) and on bytes read from the socket (plus fixed overhead; above it the request fails with `RESULT_TOO_LARGE`). |
| `maxCellChars` | 500 | 1 | 100000 | Characters kept per cell after sanitisation. |
| `statementTimeoutMs` | 5000 | 1 | 600000 | `SET LOCAL statement_timeout` and `lock_timeout` for each query. |
| `requestDeadlineMs` | 10000 | 1 | 600000 | Node wall-clock deadline for connect and fetch; on expiry the socket is destroyed (`QUERY_TIMEOUT`). Also used for the concurrency queue timeout and `idle_in_transaction_session_timeout`. Must be `>= statementTimeoutMs`. |
| `maxQueryChars` | 8192 | 64 | 1048576 | Maximum length of `query.sql` (also enforced by the tool input schema). |
| `maxConcurrent` | 4 | 1 | 64 | Concurrent queries per process; also the role `CONNECTION LIMIT`. Requests beyond it wait up to `requestDeadlineMs`, then get `SERVER_BUSY`. |

### 1.4 `policy`

| Key | Type | Default | Rules |
| --- | --- | --- | --- |
| `defaultSchema` | identifier | - | Required. Must be listed under `policy.schemas`. Unqualified relation names resolve only in this schema. |
| `schemas` | object | - | Required. At least one schema. |
| `extraAllowedFunctions` | string array | `[]` | Up to 200 names. Each goes through the function-name rules below. |

Identifiers (schema, table, column, database, user, function): 1 to 63 characters, first character
a letter or `_`, then letters, digits, `_` or `$`. Reserved names (`__proto__`, `constructor`,
`prototype`) are refused. `pg_` prefix is refused for schema names, table names, user names and
function names. `information_schema` cannot be a schema name. System columns (`ctid`, `xmin`,
`xmax`, `cmin`, `cmax`, `tableoid`) cannot be configured as columns.

Each schema entry is `{ tables: { <table>: { description?, columns: { <column>: <rule> } } } }`:

- a schema needs at least one table; a table needs at least one column and at least one `allowed`
  or `masked` column;
- `description` is optional, at most 500 characters, and is the only description ever shown by
  `list_tables` / `describe_table` (database comments are never used);
- column rules:
  - `{ class: allowed }` — usable anywhere; returned as is (after sanitisation).
  - `{ class: denied }` — any reference is rejected. This is also what an unlisted column is.
  - `{ class: masked, mask, keepFirst?, keepLast?, keepDomain? }` — returned only as a plain
    select item, masked.
- Columns not listed are denied.

#### Mask rules

| Field | Type | Default | Rules |
| --- | --- | --- | --- |
| `mask` | `redact` \| `partial` \| `null` | `redact` | `redact` → `[REDACTED]`; `null` → SQL NULL. |
| `keepFirst` | integer | - | Only with `partial`. 0 to 1000. Cannot be combined with `keepLast > 0` or `keepDomain`. |
| `keepLast` | integer | - | Only with `partial`. 0 to 1000. Cannot be combined with `keepFirst > 0` or `keepDomain`. |
| `keepDomain` | boolean | - | Only with `partial`. Cannot be combined with `keepFirst > 0` or `keepLast > 0`. |

A `partial` rule needs at least one of `keepFirst`, `keepLast` or `keepDomain`. `keepFirst`/`keepLast`
are arguments, not limits: the maximum is 1000 in the schema (a high value is rarely a good policy).

Behavior:

- `keepFirst: 2` on `abcdef` → `ab***`; `keepLast: 2` → `***ef`. If the value length is `<= keep`,
  the whole value becomes `[REDACTED]`.
- `keepDomain: true` → `***` plus the text from the last `@` (for example `***@example.com`). A
  value without a usable `@domain` becomes `[REDACTED]`.
- NULL stays NULL for `redact` and `partial`; `null` returns NULL for every value.
- `hash` is not available in v0.1.0 (deferred: equality and brute-force oracles).

Masked columns may only be plain select items (`SELECT email` or `SELECT email AS contact`). They
are rejected in filters, joins, `GROUP BY`, `HAVING`, `ORDER BY`, window clauses, expressions,
casts, function arguments, `CASE`, `DISTINCT`, set operations, subqueries, CTEs, derived tables,
`NATURAL JOIN` and `JOIN ... USING`, and through positional (`ORDER BY 1`, `GROUP BY 1`) or alias
references that resolve to a masked select item. In `GROUP BY`, a bare name is an output alias
only when no visible input column has that name.

#### Allowed functions

The built-in list (72 names) is in [function-allowlist.md](function-allowlist.md), generated from
`src/policy/functions.ts`. Rules:

- exact names, default deny; only unqualified or `pg_catalog.`-qualified calls;
- names in `extraAllowedFunctions` must pass the same identifier rules and must not match the
  exclusion rules: prefix `pg_`, `lo_`, `dblink`, `txid_` or `xpath`; names `set_config`,
  `current_setting`, `nextval`, `setval`, `currval`, `query_to_xml`, `cursor_to_xml`, `ts_stat`,
  `repeat`, `lpad`, `rpad`, `space`, `array_fill`, `generate_series`, `generate_subscripts`; any
  name containing `_to_xml`;
- at startup every `pg_catalog` overload of every allowed name is checked in `pg_proc`: it must
  exist, be non-volatile, not `SECURITY DEFINER` and not set-returning. The server refuses to
  start otherwise;
- `count(*)`, set-returning functions in `FROM`, variadic calls and other call forms are rejected.

### 1.5 Validator rules (fixed in v0.1.0)

These are not configurable:

- one plain `SELECT` statement; no other statement type, no `INTO`, no locking clause;
- no `*` or `table.*`; every column is named;
- no recursive CTE, no `TABLESAMPLE`, no `$n` parameters, no `GROUPING SETS`/`CUBE`/`ROLLUP`,
  no `GROUP BY DISTINCT`, no `DISTINCT ON`, no named windows or window frame clauses, no
  `COLUMN ALIAS` list on a table (`FROM t AS x(a)` is refused; derived-table column alias lists
  are allowed);
- only allowed relations and columns; system columns are denied; whole-row references are denied;
- allowed types for casts and literals: `int2`, `int4`, `int8`, `smallint`, `integer`, `bigint`,
  `numeric`, `decimal`, `text`, `varchar`, `boolean`, `bool`, `date`, `time`, `timetz`,
  `timestamp`, `timestamptz`, `interval`, `uuid`, `json`, `jsonb`;
- allowed operators: `=`, `<>`, `!=`, `<`, `<=`, `>`, `>=`, `+`, `-`, `*`, `/`, `%`, `||`, LIKE and
  ILIKE operators, JSON read operators (`->`, `->>`, `#>`, `#>>`, `?`, `?|`, `?&`, `@>`, `<@`).
  Schema-qualified operators and regular-expression operators are rejected;
- complexity limits: AST depth 32, 2000 nodes, 8 joins, subquery nesting 4, `IN` list 100, array
  elements 100, `VALUES` rows 100, `VALUES` row width 100;
- pre-parse checks: empty text, text over `maxQueryChars`, NUL bytes, lone surrogates (not
  well-formed Unicode).

## 2. Reason codes and error codes

### 2.1 Validator reason codes (returned to the caller and recorded in the audit log)

| Code | Meaning |
| --- | --- |
| `MULTI_STATEMENT` | More than one statement in the text. |
| `NOT_SELECT` | The statement is not a plain `SELECT` (also non-SELECT statements in CTEs, subqueries or `FROM`). |
| `STAR_NOT_ALLOWED` | `*`, `table.*` or `count(*)`. |
| `RELATION_NOT_ALLOWED` | Relation, alias or schema is not allowed, or a derived table has no alias. |
| `COLUMN_DENIED` | Column is denied or unknown, ambiguous, a system column, or a duplicate/alias-count mismatch. |
| `MASKED_COLUMN_MISUSE` | Masked column in a forbidden position, or a `NATURAL`/`USING` join with a relation that has masked or denied columns. |
| `WHOLE_ROW_REFERENCE` | Whole-row reference, field selection from a row, or a cast to a row type. |
| `FUNCTION_NOT_ALLOWED` | Function not allowlisted, not in `pg_catalog`, set-returning in `FROM`, variadic, or disallowed keyword value. |
| `TYPE_NOT_ALLOWED` | Type or cast not allowlisted, array or composite type, row constructor, `SETOF`. |
| `OPERATOR_NOT_ALLOWED` | Operator not allowlisted or schema-qualified. |
| `INTO_CLAUSE` | `SELECT ... INTO`. |
| `LOCKING_CLAUSE` | `FOR UPDATE`, `FOR SHARE`, and similar. |
| `COMPLEXITY_LIMIT` | A complexity limit (depth, nodes, joins, nesting, list sizes) was exceeded. |
| `PARSE_ERROR` | The parser could not parse the text (or the input is not a string). |
| `UNKNOWN_NODE` | AST node type or field not allowed, or malformed AST. |
| `EMPTY_QUERY` | Empty or whitespace-only text. |
| `QUERY_TOO_LONG` | Longer than `maxQueryChars`. |
| `NUL_BYTE` | Text contains a NUL character. |
| `INVALID_UNICODE` | Text is not well-formed Unicode (lone surrogate). |
| `PARAM_NOT_ALLOWED` | A `$n` placeholder. |
| `TABLESAMPLE_NOT_ALLOWED` | `TABLESAMPLE`. |
| `RECURSIVE_CTE_NOT_ALLOWED` | Recursive CTE or its `SEARCH`/`CYCLE` clauses. |
| `DISTINCT_ON_NOT_ALLOWED` | `DISTINCT ON`. |
| `GROUPING_NOT_ALLOWED` | `GROUPING SETS`, `CUBE`, `ROLLUP`, `GROUP BY DISTINCT`. |
| `WINDOW_NOT_ALLOWED` | Named windows and window frame clauses. |
| `ALIAS_NOT_ALLOWED` | Column alias list on a table (`FROM t AS x(a)`). |

### 2.2 Executor codes

| Code | Meaning |
| --- | --- |
| `QUERY_TIMEOUT` | The Node deadline fired, `statement_timeout` fired (SQLSTATE 57014), or a cursor fetch timed out. |
| `PERMISSION_DENIED` | SQLSTATE 42501 or class 28 (authorization). |
| `INVALID_QUERY` | SQLSTATE class 22 (data exception) or 42 (syntax/access rule), or 3D000/3F000. |
| `RESULT_TOO_LARGE` | The socket byte counter exceeded `maxBytes` plus overhead. |
| `DATABASE_UNAVAILABLE` | SQLSTATE class 08 or a connection error (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `EHOSTUNREACH`). |
| `INTERNAL` | Any other error. |

Database error text is never returned; only these codes and fixed messages are.

### 2.3 Pipeline and MCP codes

| Code | Meaning |
| --- | --- |
| `AUDIT_UNAVAILABLE` | The audit log could not be written; the request or result was refused. |
| `SERVER_BUSY` | No concurrency slot was free within `requestDeadlineMs`. |
| `INTERNAL_POLICY_MISMATCH` | The result did not match the validator's prediction and the policy; the result was dropped. |
| `INVALID_INPUT` | Audit-only reason code for a tool call rejected by the SDK input schema. |
| `SCHEMA_NOT_ALLOWED` | `describe_table` for a schema not in the policy. |
| `TABLE_NOT_ALLOWED` | `describe_table` for a table not in the policy. |
| `METADATA_UNAVAILABLE` | The table exists in the policy but not in the startup catalog snapshot. |
| `INTERNAL` | Unexpected server error. |

### 2.4 Loader error codes

`CONFIG_NOT_FOUND`, `CONFIG_BAD_EXTENSION`, `CONFIG_PERMISSIONS`, `CONFIG_TOO_LARGE`,
`CONFIG_UNREADABLE`, `CONFIG_PARSE`, `CONFIG_INVALID`, `SECRET_MISSING`, `SECRET_EMPTY`,
`SECRET_PERMISSIONS`, `SECRET_TOO_LARGE`, `SECRET_UNREADABLE`. Messages never contain secret
values.

## 3. CLI

```
pg-guard-mcp config check [path]     Validate the config and secret sources; print a summary and warnings
pg-guard-mcp generate-grants [path]  Print the SQL script for the restricted database role
pg-guard-mcp audit verify <file>     Check the audit chain and report the first bad record
pg-guard-mcp audit summary <file>    Print record counts per phase and reason code
pg-guard-mcp start [path]            Run the MCP server on stdio (self-checks first)
pg-guard-mcp help                    Show help
```

Exit code 0 on success, 1 on any refusal or error. `generate-grants` writes the SQL to stdout;
review it before you run it. `start` writes the self-check report and warnings to stderr; stdout
belongs to the MCP protocol. `audit verify` uses `PG_GUARD_AUDIT_KEY` when it is set, otherwise the
key from the config in the current directory (if any); without a key it verifies the unkeyed chain
and warns.

## 4. Generated role script

`generate-grants` output is deterministic and comes only from the compiled policy:

- create the role if it does not exist, then `ALTER ROLE ... LOGIN NOINHERIT NOSUPERUSER
  NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT <maxConcurrent>`;
- role defaults: `default_transaction_read_only = on`, `statement_timeout` and `lock_timeout`
  (`statementTimeoutMs`), `idle_in_transaction_session_timeout` (`requestDeadlineMs`),
  `work_mem = '16MB'`, `temp_file_limit = '64MB'`, `search_path = pg_catalog, <defaultSchema>,
  pg_temp`;
- `REVOKE ALL ON DATABASE ... FROM <role>`, `GRANT CONNECT`;
- for each schema: `REVOKE ALL ON SCHEMA`, `GRANT USAGE`, `REVOKE ALL ON ALL TABLES IN SCHEMA`,
  then for each table `REVOKE ALL ON TABLE` and `GRANT SELECT (<allowed and masked columns>) ON
  TABLE`. Denied columns are never granted;
- everything runs in one transaction;
- comments warn about views (owner rights unless `security_invoker`) and show two optional
  hardening lines that affect all roles (`REVOKE TEMPORARY, CONNECT ON DATABASE ... FROM PUBLIC`).

The script does not set a password. Set one separately (for example `ALTER ROLE mcp_reader
PASSWORD '...'`) or use another password source.

## 5. Startup self-checks

`start` refuses to run if any check has status `fail`. Warnings do not block startup. The report
uses these check ids:

| Id | Check |
| --- | --- |
| `role.attributes` | The role is not superuser, has no `createrole`/`createdb`/`replication`/`bypassrls`, and does not inherit (`rolinherit` false). |
| `role.memberships` | The role is not a member of a privileged role (`pg_read_all_data`, `pg_write_all_data`, `pg_read_server_files`, `pg_write_server_files`, `pg_execute_server_program`, `pg_signal_backend`, `pg_monitor`, `pg_maintain`, `pg_checkpoint`, `pg_create_subscription`, `pg_use_reserved_connections`) or of any role with those attributes. |
| `session.settings` | `default_transaction_read_only = on`, `server_encoding = UTF8`, `standard_conforming_strings = on`. |
| `server.version` | Server major is 16 to 18 (parser major is 18); a newer server is refused. |
| `connection.tls` | TLS is in use when `ssl: verify-full`; `insecure` is a warning. |
| `relations.present` | Every allowed relation exists. |
| `relations.kind` | Every allowed relation is an ordinary table, view, materialized view or partitioned table. |
| `relations.view_security` (warn) | A view is not `security_invoker`. |
| `relations.view_owner` (warn) | A view's owner has broader rights than the policy role. |
| `grants.columns` | Column `SELECT` grants equal the policy in both directions: nothing missing, no denied column readable, no table outside the policy readable. |
| `grants.write` | The role has no `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `REFERENCES` or `TRIGGER` privilege. |
| `schema.create` | The role cannot create objects in any schema. |
| `functions.allowlist` | Every allowed function exists in `pg_catalog`, is non-volatile, not `SECURITY DEFINER`, not set-returning. |

## 6. Audit log

JSON Lines, one record per line. Phases: `started`, `completed`, `error`, `rejected`,
`checkpoint`. Common fields: `seq`, `instanceId`, `id`, `ts`, `phase`, `prevMac`, `mac`. Query
records also carry `traceId`, `tool`, SQL fields (`sqlText` in `full` mode; `sqlSha256` and
`sqlLength` always; `sqlFingerprint` when parsed; `referencedRelations`), and outcome fields
(`reasonCode`, `rowCount`, `truncated`, `bytes`, `durationMs`). `serverVersion` is recorded where
available. A checkpoint carries `recordCount` and `lastMac`. Result rows and secrets never appear.

- Chain: `mac = HMAC-SHA256(key, prevMac || canonicalJson(record))`; `prevMac` of the first record
  is 64 zeros. Without a key the same construction uses SHA-256 and startup warns.
- `audit verify` reason values: `PARSE`, `MISSING_FIELD`, `SEQ`, `INSTANCE`, `PREV_MAC`, `MAC`,
  `CHECKPOINT`.
- `sqlText: hash-only` omits `sqlText`; literals can still appear in PostgreSQL's own logs and
  statistics.
- The audit file must not be group- or world-writable or world-readable on POSIX; new files are
  created as 0600 and new directories as 0700. There is no fsync per record.
- `checkpointEvery` (default 100) counts request records between checkpoints. A checkpoint stored
  elsewhere is what makes tail truncation detectable; the file itself is the primary chain.

## 7. Tool input and output

| Tool | Input | Notes |
| --- | --- | --- |
| `list_tables` | `{ schema?: string }` | `schema` must be a simple identifier. Output: `{ tables: [{ schema, name, description? }] }` in config order. |
| `describe_table` | `{ schema, table }` | Output: `{ schema, table, description?, columns: [{ name, type, nullable, classification }] }`; `classification` is `allowed` or `masked`; denied columns are omitted. Types come from the startup snapshot. |
| `query` | `{ sql, maxRows? }` | `sql` max length `maxQueryChars`; `maxRows` 1 to `limits.maxRows`. Output: `{ columns, rows, rowCount, truncated, durationMs, notice }` or `{ error: { code, message } }`. Every cell is a string or `null`. |

All tools use strict schemas: unknown properties are rejected. A rejection by the SDK input schema
writes one `rejected` audit record with reason code `INVALID_INPUT`.
