# Verification Log

This file records the verify-first results for the `[VERIFY]` items in
[source-plan.md](source-plan.md) (section 8 of [PLAN.md](../PLAN.md)).
Each entry gives the date, the command or source, what we saw, and any difference from the source plan.

## 2026-12-19 - M0 checks

Host: Windows, Node v26.13.0, npm 11.20.0, Git Bash.

### V1 - Node.js LTS lines

- Source: nodejs.org release pages and `nodejs/release` schedule (search on 2026-12-19).
- Result: v26 (Lithium) is Active LTS. v24 (Krypton) and v22 (Jod) are Maintenance LTS.
  v25 is end of life. v27 is alpha.
- Matches the source plan. `engines: ">=24"` and CI on Node 24 and 26 are correct.

### V2 - MCP TypeScript SDK v2

- Commands: `npm view @modelcontextprotocol/server version dist-tags engines dependencies --json`,
  `npm view @modelcontextprotocol/client version`, `npm view @modelcontextprotocol/sdk version`,
  `npm view @modelcontextprotocol/server@2.6.0 readme`.
- Result:
  - `@modelcontextprotocol/server` 2.6.0 and `@modelcontextprotocol/client` 2.6.0 are the v2 line.
  - The readme says v2 is the stable line and implements the 2026-07-28 MCP specification.
  - `@modelcontextprotocol/sdk` (v1) is at 1.32.3.
  - Zod is a direct dependency of `@modelcontextprotocol/server` (`^4.2.0`), not a peer dependency.
    `peerDependencies` returned nothing.
  - The server package depends on `@opentelemetry/api` (~1.9.0). This is internal to the SDK.
    We do not add OpenTelemetry or emit telemetry.
  - The server package requires Node >= 20.
- Difference from the source plan: the open question "is Zod a peer dependency of v2" is answered: no.
  We still add `zod` as our own direct dependency for strict tool input schemas.
- Still to verify in M6: SDK API details for tools, `server/discover`, `resultType`, `ttlMs`, `cacheScope`.

### V3 - libpg-query dist-tags

- Command: `npm view libpg-query dist-tags --json`.
- Result: `latest` 18.3.0, `pg18` 18.3.0, `pg17` 17.8.3, `pg16` 16.8.3, `pg15` 15.7.3, `pg14` 14.5.3,
  `pg13` 13.8.3. Low-memory PG18 builds exist at 18.1.5 (`pg18-lowmem-16/32/64`).
- Plan choice: pin the PG 18 parser (`libpg-query@18.3.0`). The source plan example used 18.1.5.
- Still to verify in M2: which exports (`parse`, `parseSync`, and the PG18-only `fingerprint`,
  `normalize`, `scan`) exist in 18.3.0, and how they behave.

### Tooling facts

- TypeScript `latest` is 7.1.2. `typescript-eslint@8.76.0` accepts TypeScript `>=4.8.4 <6.1.0`.
  We pin TypeScript 5.9.3 (the source plan says TypeScript 5.x) so lint works.
- ESLint 10.17.0 is supported by `typescript-eslint@8.76.0`.
- Node 26.13 does not include `corepack`. pnpm 12.30.1 was installed with
  `npm install -g pnpm@12.30.1`. Difference from the M0 wording "pnpm via corepack".
- The Docker daemon is not running on this PC (`docker info` cannot open the Docker Desktop pipe).
  Testcontainers (M3) and the demo (M8) need Docker Desktop started first.
- GitHub Actions latest releases on 2026-12-19: `actions/checkout` v7.0.1, `actions/setup-node` v7.2.0,
  `pnpm/action-setup` v6.1.1. The CI skeleton uses these major versions.

### M0 check results (2026-12-19, local)

- `pnpm lint`: pass.
- `pnpm format:check`: pass.
- `pnpm typecheck`: pass.
- `pnpm test`: 3 tests pass.
- `pnpm test:coverage`: 100% lines, branches, functions and statements for `src/cli/main.ts`.
- `pnpm boundaries`: pass on the repo. A temporary file in `src/sql/validator/` that imported `pg`
  failed with 2 errors (`pure-modules-no-io`, `only-db-imports-pg`), exit code 2. The file was then removed.
- `pnpm build`: pass; `dist/index.js` is created.
- Not checked locally: GitHub Actions run (no remote repository yet); Windows CI runner (CI uses Linux);
  Docker-based tests (Docker daemon is not running; not needed in M0).

## 2026-12-19 - M1 checks and choices

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash.

### Dependencies added

- `zod@4.6.7` and `yaml@2.9.1`, both exact pins, in `dependencies`.
- Direct runtime dependencies: 2 (source plan limit: under 10).

### Config schema choices (source plan section 9.2)

- Config file name: explicit path, or the first of `pg-guard.config.yaml`, `pg-guard.config.yml`,
  `pg-guard.config.json` in the working directory. Extension decides the parser.
- File size cap: config 256 KiB, secret files 4 KiB. Config file limit exceeded -> refused.
- `passwordEnv` and `passwordFile` are mutually exclusive; `keyEnv` and `keyFile` are mutually exclusive.
  No password source is allowed (PGPASSFILE or client certificate can be used).
- `ssl` is `verify-full` (default) or `insecure`. `config check` prints a warning for `insecure`.
- `auditFailurePolicy` accepts only `fail-closed` in v0.1.
- Defaults: port 5432, the limits in the plan example (maxRows 100, maxBytes 65536, maxCellChars 500,
  statementTimeoutMs 5000, requestDeadlineMs 10000, maxQueryChars 8192, maxConcurrent 4),
  audit sqlText `full`, checkpointEvery 100. `requestDeadlineMs` must be >= `statementTimeoutMs`.
- Identifier rule: simple SQL identifiers only (letters, digits, `_`, `$`, max 63 chars).
  Names starting with `pg_` are refused for schemas, tables, functions and the database user.
  `information_schema`, system column names (`ctid`, `xmin`, `xmax`, `cmin`, `cmax`, `tableoid`)
  and reserved keys (`__proto__`, `constructor`, `prototype`) are refused.
- `extraAllowedFunctions` is checked against the source plan rule 8 exclusion list at config load
  (prefixes `pg_`, `lo_`, `dblink`, `txid_`, `xpath`, `*_to_xml*`, and the named amplifiers and
  SQL-string functions). The full `pg_proc` check stays in startup self-checks (M3).
- A table with no allowed or masked column is refused (policy would have nothing to grant).
- Mask rule: `class: masked` defaults to `mask: redact`. `keepFirst`/`keepLast`/`keepDomain` are
  allowed only with `mask: partial`; partial needs at least one of them; `keepFirst` and `keepLast`
  cannot both be positive.

### Loader and secrets choices

- File permission check: refuse group- or world-writable files (`mode & 0o022`).
  Secret files use a stricter rule: refuse world-readable files too (`mode & 0o004`), because
  another local user could read the password or audit key. A config file may be world-readable.
  The check runs on POSIX only. On Windows, POSIX mode bits do not match, so the check is skipped
  and this difference is recorded here (Windows dev host).
- Secret values are never put in error messages or in `config check` output.
- One trailing newline of a secret file is removed. An empty env var or empty secret file is refused.
- `.dependency-cruiser.cjs` still passes: `config` and `policy` are pure; only `loader` reads files.

### generate-grants choices

- Role = `database.user`; database = `database.database`; default schema = `policy.defaultSchema`.
- Role limits: `CONNECTION LIMIT = limits.maxConcurrent`; `statement_timeout` and `lock_timeout` =
  `limits.statementTimeoutMs`; `idle_in_transaction_session_timeout` = `limits.requestDeadlineMs`;
  `work_mem = 16MB` and `temp_file_limit = 64MB` are fixed constants for now (no config keys yet).
- Grants: `GRANT SELECT (columns)` lists allowed and masked columns (masked columns must be readable
  to be displayed). Denied columns are never granted. The script never sets a password.
- Table descriptions are written to SQL line comments as one line with control characters removed.
- The script includes comments for view risks (`security_invoker`, `security_barrier`, forced RLS)
  and the optional `REVOKE TEMPORARY, CONNECT ... FROM PUBLIC` hardening.
- Not checked yet: the generated SQL was not executed against a real PostgreSQL (Docker daemon off).
  This must be checked in M3 with Testcontainers.

### M1 check results (2026-12-19, local)

- `pnpm format:check`: pass.
- `pnpm lint`: pass. Type-aware unsafe rules are disabled for `tests/**` only; `src/**` stays strict.
- `pnpm typecheck`: pass.
- `pnpm test`: 58 passed, 2 skipped (the two POSIX chmod tests are skipped on Windows;
  the mode logic is also tested directly with a platform argument).
- `pnpm test:coverage`: pass; overall 95.4% statements, 90.56% branches, 96.42% functions,
  95.23% lines (threshold 90% each).
- `pnpm boundaries`: pass (17 modules).
- `pnpm build`: pass. `node dist/index.js help` lists `config check` and `generate-grants`.
- Not checked: GitHub Actions run (no remote yet); generated grants SQL on live PostgreSQL (Docker off).

## 2026-12-21 - M2 checks and choices

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash. Docker daemon still off.

### Dependencies added

- `libpg-query@18.3.0` (runtime, exact pin) and `fast-check@5.0.1` (dev, exact pin).
- `@stryker-mutator/core@10.2.0` and `@stryker-mutator/vitest-runner@10.2.0` (dev, exact pins)
  for the first mutation run. New script: `pnpm mutation`.
- Runtime dependencies: 3 (source plan limit: under 10).

### V3 - libpg-query exports (PG18 18.3.0)

- Command: `node -e "import('libpg-query').then(m=>console.log(Object.keys(m).sort().join(',')))"`.
- Result: `SqlError`, `default`, `fingerprint`, `fingerprintSync`, `formatSqlError`, `hasSqlDetails`,
  `loadModule`, `normalize`, `normalizeSync`, `parse`, `parsePlPgSQL`, `parsePlPgSQLSync`, `parseSync`,
  `scan`, `scanSync` (and `__esModule`, `module.exports`).
- `parseSync` needs `await loadModule()` first. The validator does that once at module top level in
  `src/sql/validator/parser.ts`.
- The parser build is PostgreSQL 18. The plan still supports servers 16 to 18; a server newer than the
  parser must be refused (startup check in M3).

### Parser facts found and handled

- Nodes are wrapped: `{SelectStmt:{...}}`, `{ColumnRef:{...}}`, `{String:{sval}}`. Some structs are inline:
  `TypeName` under `TypeCast`, `Alias`, `WindowDef` under `FuncCall.over`, `WithClause`, nested `SelectStmt`
  under set-op `larg`/`rarg`, and `RawStmt`.
- Fields carry `location` everywhere; the walker ignores it. Unknown fields are rejected (`assertFields`).
- Protobuf JSON leaves out default values: integer `0` arrives as `{"ival":{}}`, boolean `false` as `{"boolval":{}}`.
  `null` is `A_Const` with `isnull: true`; `LIMIT ALL` is `A_Const` with `isnull: true`.
- Type names are qualified: `integer`/`bigint`/`boolean`/`varchar` become `pg_catalog.int4`/`int8`/`bool`/`varchar`.
- SQL syntax functions become `pg_catalog.substring`, `pg_catalog.btrim`, `pg_catalog.extract` with
  `funcformat: COERCE_SQL_SYNTAX`.
- `(c).email` is `A_Indirection` with `String` in `indirection`; `t.*` is `ColumnRef` with `A_Star`.
- `JOIN ... USING` has `usingClause`; `NATURAL` has `isNatural: true`. `NOT IN` is `AEXPR_IN` name `<>`.
- `LIKE` operators are `~~`, `!~~`, `~~*`, `!~~*`. `AEXPR_OP_ANY`/`ALL` wraps `ARRAY[...]`.
- `EXTRACT` is a function call with `COERCE_SQL_SYNTAX`; `GROUP BY` ordinal is an integer `A_Const`.
- Default window frame has `frameOptions: 1058`; explicit frames have other values (for example 1077).
- Set ops use `op: SETOP_UNION`/`INTERSECT`/`EXCEPT`; limit style is `limitOption`.

### Attack catalogue (written before the validator)

- `tests/attacks/01-statements.yaml` (44), `02-functions-operators.yaml` (24), `03-catalog.yaml` (14),
  `04-whole-row-types.yaml` (21), `05-column-policy.yaml` (29), `06-complexity.yaml` (6),
  `allowed.yaml` (41).
- Total 179 cases: 138 reject cases with an expected reason code, 41 allow cases.
- Each case names its layer (`L0-provable` or `L1-dependent`). The catalogue test also checks unique names,
  non-empty `why` and known reason codes.

### Validator choices

- One exported contract: `validateSql(sql, policy)` and `validateAst(stmt, policy)`. Result is exactly
  `{ok:true, referencedRelations, referencedColumns, outputColumns, fingerprint}` or
  `{ok:false, code, message}`. The SQL text is never changed.
- Default deny: every node type, field and enum value must be on an allowlist. Unknown node or field
  gives `UNKNOWN_NODE`. Any internal error also gives a refusal (`UNKNOWN_NODE`), never an unchecked query.
- Attack text checks before parse: empty, too long, NUL byte, invalid Unicode, more than one statement.
- Relations: only `public` and `sales` in the test policy; relation reference must match schema and alias.
  Column resolve order: single name (all frames), alias.column, schema.alias.column. Ambiguous names,
  system columns and cross-database names are refused.
- Masked columns are allowed only as a direct top-level select item (plain `ColumnRef`, no cast or
  expression). They are refused in WHERE, JOIN, GROUP BY, HAVING, ORDER BY (including position or output
  alias), windows, functions, DISTINCT, set ops, CTEs and subqueries, and in NATURAL/USING joins where
  either side has masked or denied columns.
- Masks: `redact`, `partial` (`keepFirst`, `keepLast`, `keepDomain`), `null`. No `hash` mask in v0.1.
- Function allowlist: built-in list plus `extraAllowedFunctions`, compiled into `policy.allowedFunctions`.
  Only `pg_catalog` names are accepted. Amplifiers and SQL-string functions are excluded.
- Types: scalar allowlist only. Casts to a table row type give `WHOLE_ROW_REFERENCE`. Arrays, SETOF,
  `%TYPE`, named row constructors and COLLATE are refused.
- Complexity limits (constants in `limits.ts`): AST depth 32, nodes 2000, joins 8, subquery depth 4,
  IN list 100, array elements 100, VALUES rows 100, row width 100, query length from policy.
- v0.1 refusals added beyond the source plan list: table column alias lists, named windows and explicit
  window frames, `GROUP BY DISTINCT`, `GROUPING SETS`/`CUBE`/`ROLLUP`, recursive CTEs, `DISTINCT ON`,
  row constructors, and set-op ORDER BY that does not name an output column or position.
- Extra reason codes: `EMPTY_QUERY`, `QUERY_TOO_LONG`, `NUL_BYTE`, `INVALID_UNICODE`, `PARAM_NOT_ALLOWED`,
  `TABLESAMPLE_NOT_ALLOWED`, `RECURSIVE_CTE_NOT_ALLOWED`, `DISTINCT_ON_NOT_ALLOWED`,
  `GROUPING_NOT_ALLOWED`, `WINDOW_NOT_ALLOWED`, `ALIAS_NOT_ALLOWED`.
- Fingerprint: SHA-256 of the canonical AST with all `location` fields removed and all literals replaced
  by one placeholder (`null` kept separate), so the same query shape gives the same fingerprint.

### Tests added

- `tests/unit/sql/catalogue.test.ts`: runs every catalogue case.
- `tests/unit/sql/validator.test.ts`: result metadata, fingerprint, input checks, complexity, rule edges.
- `tests/unit/sql/validator-ast-guard.test.ts`: crafted ASTs for malformed nodes, fields, constants and
  operator forms, plus edge SQL forms.
- `tests/unit/sql/validator-fuzz.test.ts`: mutates parsed AST field values (null, 0, -1, `"bogus"`, true,
  `[]`, `{}`) in 9 query shapes; the validator must never throw and must fail closed.
- `tests/property/validator.property.test.ts`: fast-check text and AST properties (no throw, non-SELECT
  refused, unknown fields and nodes refused, masked-column positions refused, stable fingerprint).

### M2 check results (2026-12-21, local)

- `pnpm format:check`: pass.
- `pnpm lint`: pass.
- `pnpm typecheck`: pass.
- `pnpm test`: 286 passed, 2 skipped (the two POSIX permission tests skip on Windows).
- `pnpm test:coverage`: pass; 98.1% statements, 96.52% branches, 98.52% functions, 98.2% lines
  (threshold 90% each).
- `pnpm boundaries`: pass.
- `pnpm build`: pass.
- `pnpm mutation`: scoped to `src/sql/validator/validator.ts` (deviation: not the whole validator folder,
  because the full folder run takes too long on this PC). Final score **80.94%** (covered score 81.83%).
  2754 mutants: 2225 killed, 4 timed out, 495 survived, 30 no coverage. Run time 24m42s.
  This meets the plan gate of 80% on this file. Survived mutants are mostly string-list variants
  (for example one allowed SQL value function name, or one subquery type name) and defensive guards;
  the full validator mutation gate is M7 work.
- Not checked: generated grants SQL on a live PostgreSQL, Testcontainers tests, and CI (no GitHub remote).
  Docker Desktop is still off.

### Deviations from the source plan (M2)

- The source plan allowed masked columns in more places. v0.1 allows them only as a direct select item,
  to remove inference paths.
- Named windows, explicit window frames and table column alias lists are refused in v0.1.
- Top-level `VALUES` is not a SELECT. A short `VALUES` list is allowed only inside a derived table.
- Mutation run covers one file, not all 8 validator files. The full validator mutation gate is M7 work.

## 2026-12-21 - M3

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash. Docker was off at the start of M3 and was
started later the same day for the live tests below.

### Dependencies added

- `pg@8.23.1` and `pg-cursor@2.22.1` (runtime, exact pins).
- `@types/pg@8.23.1` and `@types/pg-cursor@2.7.2` (dev, exact pins).
- `testcontainers@12.2.3` and `@testcontainers/postgresql@12.2.3` (dev, exact pins).
- Runtime dependencies: 5 (source plan limit: under 10).
- `pnpm-workspace.yaml` has `allowBuilds` entries set to `false` for `cpu-features`, `protobufjs` and
  `ssh2`. pnpm 12 fails an install with unapproved dependency build scripts; these three are optional
  for the Testcontainers path and are skipped on purpose.

### Code added

- `src/db/types.ts`: one-request session contract, raw fetched rows, safe outcome types.
- `src/db/errors.ts`: SQLSTATE class mapping to fixed safe codes and messages. Database error text
  is never returned.
- `src/db/executor.ts`: one fresh session per request; `BEGIN READ ONLY`; fixed `SET LOCAL` for
  `statement_timeout`, `lock_timeout` and `idle_in_transaction_session_timeout`; fetch at most
  `maxRows + 1` rows; `ROLLBACK` and close in `finally`; Node deadline destroys the socket;
  received-byte counter stops the request above `maxBytes` plus 16 KiB protocol overhead.
- `src/db/pg-session.ts`: real `pg` adapter. One `Client` per request, `application_name`,
  `verify-full` TLS by default (explicit `insecure` opt-out), raw text type parsers, `pg-cursor`
  with `rowMode: "array"` so the driver never turns values into JS objects.
- `src/db/index.ts`: exports.
- `tests/support/fake-db-session.ts` and `tests/unit/db/{errors,executor}.test.ts`: 14 unit tests with
  no network. They check command order, row cap and truncation, configured timeouts, SQLSTATE mapping,
  safe messages, deadline destruction, byte-limit destruction, duration, TLS config and raw parsers.

### M3 check results (2026-12-21, local, Docker on)

- `pnpm check`: pass (lint, typecheck, unit and property tests, boundaries, build).
- `pnpm test`: 329 passed, 2 skipped.
- `pnpm test:coverage`: pass; all files 95.99% statements, 95.13% branches, 90.86% functions,
  96.27% lines. `self-check.ts`: 100% lines, 89.85% branches. Integration tests are not in the coverage run.
- `pnpm test:integration`: 27 passed (2 files) with Testcontainers on PostgreSQL 16, 17 and 18.
- `pnpm format:check`: pass.

### Live results (2026-12-21)

Docker 29.4.3; images `postgres:16-alpine`, `postgres:17-alpine`, `postgres:18-alpine`.

V4 - protocol pins:

- `client.query(text)` and `client.query(text, [])` both use the **simple** protocol and run
  `SELECT 1; SELECT 2` (two results). An empty parameter list does not force the extended protocol.
- A query config with `queryMode: "extended"` makes the server reject the stacked statement
  (SQLSTATE 42601: cannot insert multiple commands into a prepared statement). `pg-cursor` also rejects it.
- Fix: `PgSession.execute` now passes `{ text, queryMode: "extended" }`.

V5 - byte counter:

- The socket `data` listener sees real traffic: a small query reports `bytesReceived > 0`.
- A 400 KB cell with `maxBytes = 4096` gives `RESULT_TOO_LARGE` on all three majors.
- Bug found and fixed: a destroyed socket does not settle a pending `pg-cursor` read, so the request
  waited for the 10 s Node deadline. The executor now also races a promise that the byte limit rejects.
- Bug found and fixed: `pg` emits `error` on the client when the socket is destroyed. Without a listener
  this was an uncaught exception. `PgSession` attaches a listener; the query promise still reports the failure.

V6 - TLS (done):

- `ssl: verify-full` against the plain container is refused; `ssl: insecure` connects and runs the query.
  TLS is not silently skipped or downgraded.
- `tests/integration/tls.test.ts` puts a PostgreSQL-aware TLS proxy in front of the container. The proxy
  presents a certificate from `tests/integration/fixtures/tls/` (regenerate with `scripts/gen-test-certs.sh`).
  Three cases, all on PG 18:
  1. A self-signed certificate that no trusted CA signed is refused (the TLS handshake fails).
  2. A certificate signed by the test CA but for `wrong.example` is refused on the host name.
  3. A certificate signed by the test CA with `127.0.0.1` in its SAN is accepted and the query runs.
- The test CA is trusted through `tls.setDefaultCACertificates`, which is the same default store
  `rejectUnauthorized: true` uses when no `ca` is set. The config still has no CA option.
- `executeQuery` returns a safe failure (`INTERNAL`) in both refused cases; no certificate text reaches
  the caller.

V7 - transaction_timeout:

- PostgreSQL 16: `SHOW transaction_timeout` fails with SQLSTATE 42704 (undefined object).
- PostgreSQL 17 and 18: it returns `0`.
- The executor still does not set it, because 16 is supported. This differs from the source plan, which
  set it on 17 and later.

Functions and startup checks (live):

- `trim` is **not** a `pg_catalog` function name (SQL `TRIM` becomes `pg_catalog.btrim`). It was removed
  from the built-in allowlist; unit and catalogue tests still pass.
- Every remaining allowlisted name has a non-volatile, non-`SECURITY DEFINER`, non-set-returning
  `pg_catalog` function on PostgreSQL 16, 17 and 18.
- Startup self-checks pass on PostgreSQL 18 for the role built from the generated grants SQL. TLS is a
  warning because the container has no TLS.
- The view warnings work: `relations.view_security` and `relations.view_owner` fire for
  `public.v_orders` (owner `postgres`, no `security_invoker`) and not for `public.v_safe`
  (`security_invoker = true`). This also proves that `security_invoker=false` is read as unsafe.
- The checks refuse a superuser role, and refuse a SELECT grant on the denied `ssn` column.
- `pg_stat_ssl` shows the current backend row to the reader role on a plain connection.
- L0 bypass: as the policy role, `SELECT ssn` fails with 42501, DELETE and INSERT fail with 25006
  (read-only role), an allowed SELECT and the `security_invoker` view work, and the row checksum is
  unchanged.
- The generated grants SQL from M1 ran against a real database for the first time in these tests.

### Not verified

- V6 bad-certificate and wrong-hostname checks (see above).
- Startup self-checks on PostgreSQL 16 and 17: they run live only on 18. The function rule and the
  driver pins run on all three.
- Concurrency limit and queue timeout are not built.
- CI has not run: the repository has no remote yet.
- A masked column is still masked through a real query: M4.
- The TLS-active path of the `connection.tls` check.

### Startup self-checks (built 2026-12-21; unit and live tests)

Code:

- `src/db/self-check.ts`: ten fixed, parameterised metadata queries.
- `src/db/pg-metadata.ts`: real `pg` client for metadata queries only. It does **not** use `RAW_TYPES`,
  because the checks compare booleans and numbers. Unit test: the config has no `types` key.
- `src/db/types.ts`: `MetadataClient` contract, separate from the query path.
- `tests/support/fake-metadata-client.ts` and `tests/unit/db/self-check.test.ts`: 28 tests, no network.
- `tests/integration/self-check.test.ts`: 5 tests against a real PostgreSQL 18 role built from the
  generated grants script.
- Review pass after the first version: settings and server version use separate queries and checks;
  role flags are read from one table of field names; the grants loop has one branch per column;
  `sqlStateOf` is shared with the error mapper; the unused `skip` status was removed.

Checks (source plan section 9.3):

- `role.attributes`: no superuser, createrole, createdb, replication, bypassrls; `rolinherit` is false.
- `role.memberships`: no membership in a superuser-like role or a predefined `pg_*` data role.
- `session.settings`: `default_transaction_read_only = on`, `server_encoding = UTF8`,
  `standard_conforming_strings = on`.
- `server.version`: server major 16 to 18; a newer server than the PG18 parser is refused.
- `connection.tls`: TLS is active when `ssl: verify-full`; a missing row fails closed. `insecure` is a warning.
- `relations.present` / `relations.kind`: every policy relation exists and is a table, view,
  materialized view or partitioned table. Foreign tables are refused (no config flag in v0.1).
- `relations.view_security` (warning): a view without `security_invoker` in `reloptions`.
- `relations.view_owner` (warning): an allowed view without `security_invoker` whose owner has broader
  rights than the policy role. Broader means a superuser or `bypassrls` owner, a role that can create
  roles or databases, a replication role, a role with INSERT, UPDATE, DELETE or TRUNCATE on any user
  table, or a role that can read a column outside the policy. The owner comparison uses the owner's
  own object id in `has_table_privilege` and `has_column_privilege`, and a triple `unnest` of the
  policy columns.
- `grants.columns`: both directions with `has_column_privilege`. Every readable column (allowed or masked)
  must be readable. A denied, unknown or out-of-policy column that is readable is a failure.
- `grants.write`: no INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES or TRIGGER privilege on any table.
- `schema.create`: no CREATE privilege on a non-system schema.
- `functions.allowlist`: every `pg_catalog` overload of every allowed name is not volatile,
  not `SECURITY DEFINER` and not set-returning. A missing name is a failure.

Rules:

- Fail closed: a query that throws becomes a `FAIL` for that check. The message carries the SQLSTATE only;
  the database error text is never echoed.
- `formatSelfCheckReport` writes one plain line per check for stderr. It contains policy identifiers and
  role names, never data values or secrets.

Choices and limits:

- The role membership query covers superuser-like roles and the predefined `pg_*` roles.
  A custom role with extra rights is caught only by the grants and schema checks.
- The owner warning runs only for views that do not use `security_invoker`, because a
  `security_invoker` view runs with the caller's rights. It is one extra query per startup, for the
  distinct owners only. A missing owner row means no warning, not a failure: the check is advisory.
- `pg_stat_ssl` must show the current backend row to the role. If it does not, the check fails closed.
  Proven on a plain (non-TLS) connection; the TLS-active path is not tested.
- `pg_has_role` with `NOINHERIT`, `has_column_privilege` with column grants, `reloptions` content, the
  function rule and the owner-rights query now pass on real PostgreSQL 18.

### Deviations and open points (M3)

- The byte counter attaches a `data` listener to `client.connection.stream` after connect. The source
  plan named a counting stream passed to `pg`; the live V5 test proves the listener sees the traffic.
- `PgSession.execute` uses the pg option `queryMode: "extended"`. It is missing from `@types/pg`, so the
  code casts the query config. It is the only way found to force the extended protocol.
- Only row and byte caps are active. Concurrency limit and queue timeout are not built yet.
- `transaction_timeout` is not set, because PostgreSQL 16 does not support it.
- The startup self-checks pass on PostgreSQL 18. They have not run on 16 or 17 yet.
- Integration tests need Docker and are excluded from `pnpm test`; run `pnpm test:integration`.
  pnpm 12 needs `pnpm-workspace.yaml` with `allowBuilds` so the Testcontainers native build scripts are
  reviewed and skipped.

### Mutation threshold

- `stryker.config.mjs` now has `break: 80`, so `pnpm mutation` fails if the validator score drops below 80%.
  The last recorded score is 80.94% on `src/sql/validator/validator.ts`.

## 2026-12-21 - M4 masking and result checks

### V8 - result field metadata (live, PostgreSQL 16, 17 and 18)

- Command: `pnpm vitest run -c vitest.integration.config.ts tests/integration/driver.test.ts`.
- `fetchRows` on `SELECT id, email FROM public.customers` reports `tableID` = the OID of
  `public.customers` and `columnID` > 0 for both columns.
- A plain view (`public.v_customers`) reports the **view** OID and the view column number, not the base
  table ids. Expressions and literals (`upper(email)`, `1`) report `tableID = 0` and `columnID = 0`.
- `loadCatalogOrigins` (`pg_class` + `pg_attribute` for the policy schemas) maps the ids back to
  `schema.table.column`, including views. The live L3 test masks `c.email AS contact` as
  `***@example.com` for five rows and the origin check passes with the snapshot.

### Attack cases (written first)

- `tests/attacks/07-masking.yaml`: 17 new cases. Five must pass with exact mask flags by position
  (alias, quoted alias, mixed columns, join, duplicate output name). Twelve inference attempts are
  rejected with `MASKED_COLUMN_MISUSE`: LIKE, ORDER BY alias/position/quoted alias, GROUP BY alias,
  CTE and derived-table column aliases, set operation, ARRAY, coalesce, IS NULL. One case
  (`SELECT email AS x ... WHERE x = 'a'`) is rejected with `COLUMN_DENIED`.
- The catalogue test now checks `expectedMasked` against `outputColumns[].masked`.
- Catalogue total: 196 cases (46 allow, 150 reject).

### Code

- `src/masking/strategies.ts`: `redact`, `null`, `partial` as classes behind one `MaskStrategy`
  contract. `partial` keeps `keepFirst` or `keepLast` characters and hides the rest with a fixed `***`
  (no length leak). `keepDomain` keeps `@domain` and replaces the local part with `***`.
  A value with no usable domain, or shorter than the kept count, becomes `[REDACTED]`.
  An unknown rule throws (fail closed).
- `src/masking/origin.ts`: `checkOrigins` re-reads the compiled policy for every output column with an
  origin and compares class and mask flag with the validator prediction. Denied, unknown, unpredicted
  or mispredicted origins, a masked value whose result ids are 0, and name or count differences all
  fail with `INTERNAL_POLICY_MISMATCH`. With a catalog snapshot, the ids must also map to the same
  `schema.table.column`; a column source the validator did not predict is a mismatch too.
- `src/masking/result.ts`: `prepareResult` runs the origin check, masks by output position (not name),
  sanitises and truncates every cell and column name, and drops the whole result on any inconsistency.
- `src/sanitize/sanitize.ts`: `sanitizeCell` removes Unicode category Cf (bidi controls, zero-width),
  the tag block U+E0000 to U+E007F, replaces C0/DEL/C1 controls (TAB, LF, CR included) with a space,
  then truncates to `maxCellChars` by code point.
- `src/db/catalog-origins.ts`: fixed metadata query and `loadCatalogOrigins`.
- `src/db/types.ts`: `ResultField` (`name`, `tableId`, `columnId`) on `FetchedRows` and
  `QueryExecutionSuccess`; `PgSession.fetchRows` fills it.

### Checks (local)

- `pnpm check`: pass. 389 unit tests passed, 2 skipped.
- `pnpm vitest run -c vitest.integration.config.ts`: 33 tests pass on PostgreSQL 16, 17 and 18.
- New unit tests: 22 masking/result, 8 strategies, 7 sanitize, 2 catalog origins.

### Limits and open points (M4)

- `prepareResult` and `loadCatalogOrigins` are pure/library pieces. No request pipeline calls them
  yet; M6 wires validator, executor, catalog snapshot and result preparation together.
- The catalog snapshot is read with a metadata client. A server must keep it for the process
  lifetime; until M6 does that, the id check runs only when a caller passes the lookup.
- `partial` still reveals the kept characters; this is the documented inference limit in source 1.3.
- No mutation run for masking. The mutation gate is on the validator only.

## 2026-12-22 - M4 review pass (fresh eyes)

Three findings, all fixed with a test each:

1. `src/masking/origin.ts`: when no catalog snapshot was passed, a result column that PostgreSQL
   reported as a real column (`tableId > 0`, `columnId > 0`) but that the validator predicted as an
   expression was accepted. That was a fail-open path that depended on the caller passing the lookup.
   The check now runs with or without the snapshot.
2. `src/sanitize/sanitize.ts`: U+2028 (line separator) and U+2029 (paragraph separator) are category
   Zl/Zp, not Cf or a control, so they passed through. They can split a line in a terminal or a log.
   They are now replaced with a space, like the other control characters.
3. `src/config/schema.ts`: `mask: partial` with `keepDomain: true` and `keepFirst` or `keepLast`
   was accepted, but the strategy ignores `keepFirst`/`keepLast` when `keepDomain` is set (the local
   part is hidden whole). The schema now refuses that combination.

Notes kept as limits, not bugs: `checkOrigins` still trusts the column names when no lookup is
passed (ids are only checked with a snapshot); `partial` reveals the kept characters (documented);
`prepareResult` still has no caller until M6.

## 2026-12-22 - M5 audit log

### Attack cases (written first)

- `tests/attacks/audit/08-audit-log.yaml`: 24 cases. Each builds a valid keyed log for a named
  scenario (two-phase request, rejected request, checkpoint, unkeyed, three requests), applies
  tamper operations (edit a field, delete a field, swap, delete, replay, append a record from a
  second instance, replace the MAC) and checks the verifier result.
- Verified attacks: edits of row count, SQL text, decision, reason code and checkpoint fields;
  reordering; deletion in the middle or before a checkpoint; forged MAC; missing MAC or `prevMac`;
  wrong key; keyed log checked without a key; unkeyed log checked with a key; a second instance
  appended to the same chain.
- `delete_tail_without_checkpoint` expects **pass**: a chain alone cannot detect truncation of its
  own tail. `delete_tail_with_exported_checkpoint` expects **fail** at record 2: a checkpoint
  exported to a second sink detects the cut. Both are documented limits, not open bugs.
- `tests/support/audit-catalogue.ts` builds the scenarios with an in-memory sink.

### Code added

- `src/audit/canonical.ts`: canonical JSON (sorted keys, no whitespace), rejects non-finite
  numbers and `undefined`.
- `src/audit/chain.ts`: `computeMac(key, prevMac, canonical)` = HMAC-SHA256 over
  `prevMac + "\n" + canonical`; unkeyed SHA-256 when no key is set; `GENESIS_MAC` is 64 zeros;
  constant-time compare.
- `src/audit/file.ts`: `FileAuditSink` (append-only, mode 0600, creates the folder), `readAuditFile`,
  `AuditIoError`. No fsync per record: a host crash can lose the tail; the chain and checkpoints are
  how that is detected.
- `src/audit/verify.ts`: `verifyAudit(text, { key?, expectedCheckpoint? })` recomputes the chain and
  reports the first bad record with a reason: `PARSE`, `MISSING_FIELD`, `SEQ`, `INSTANCE`,
  `PREV_MAC`, `MAC`, `CHECKPOINT`. It checks that a checkpoint's `recordCount` and `lastMac` match
  the records before it. It never repairs the file.
- `src/audit/writer.ts`: `AuditWriter.open` verifies an existing file and continues its chain; one
  in-order queue (`enqueue`) serialises every append; `start` writes the `started` record and
  throws `AuditUnavailableError` when it cannot be written (fail closed); `complete` and `fail`
  write the terminal record; `reject` writes the single `rejected` record; `checkpoint` writes a
  checkpoint record now; a checkpoint is written every `checkpointEvery` request records and is
  copied to the optional `checkpointSink`. A failed append does not move `seq` or `lastMac`.
- `src/audit/summary.ts`: counts per phase and per reason code; `formatAuditSummary` prints them.
- `src/audit/types.ts` and `src/audit/index.ts`: record shape and exports.
- `src/cli/main.ts`: `audit verify <file>` and `audit summary <file>`. The key comes from
  `PG_GUARD_AUDIT_KEY` first, then from the config in the working directory. Both commands verify
  before they report; a bad log exits with 1.
- `src/loader/secrets.ts`: `loadAuditKey` is separate from `loadSecrets`, so `audit verify` needs
  no database password.
- `tests/unit/audit/{catalogue,writer,verify}.test.ts`: 51 tests; `tests/unit/cli/main.test.ts`:
  5 new tests for the audit commands.

### Choices and deviations

- Record `id` is a UUID v4 (`crypto.randomUUID`), not v7 as in the source plan. Node 24/26 has no
  ready v7 generator and v0.1 adds no dependency for it.
- `sqlText: full` writes the whole SQL text and always adds `sqlSha256` and `sqlLength`.
  `hash-only` writes only `sqlSha256` and `sqlLength`. This follows answered question Q5.
- One file carries one chain for one instance. A resumed writer continues the `instanceId` of the
  existing file; an explicit different `instanceId` for an existing file is refused with
  `AuditIntegrityError`. The source plan put `instanceId` in the file name; v0.1 keeps the configured
  path and puts the id in every record.
- A failed terminal (`completed`, `error`) write also throws `AuditUnavailableError`. The caller
  must drop the result; M6 must do that.
- Without a key the chain is an unkeyed SHA-256. The CLI prints a warning when it verifies without
  a key. There is no startup warning yet, because `start` is not built (M6).

### Checks (local)

- `pnpm check`: pass (lint, typecheck, 447 tests passed and 2 skipped, boundaries, build).
- `pnpm format:check`: pass.
- `pnpm test:coverage`: pass; overall 96.01% statements, 94.69% branches, 91.66% functions,
  96.52% lines. `src/audit/`: 94.59% statements, 96.53% lines.

### Fix found during the M5 commits check

- `.gitignore` had `audit/`, which ignores every folder named `audit` at any depth. It hid
  `src/audit/`, `tests/unit/audit/` and `tests/attacks/audit/` from git. It is now `/audit/`, so
  only the runtime log folder at the repository root is ignored.

### Limits and open points (M5)

- Nothing writes to the audit writer in a request path yet. M6 connects validator, executor,
  masking and audit, and must refuse a query when `start` fails and drop a result when the terminal
  record fails.
- No fsync per record; a host crash can lose the tail. Only a checkpoint exported to a second sink
  detects truncation.
- Tail truncation cannot be detected from the log file alone.
- No mutation run for audit. The mutation gate is on the validator only.

## 2026-12-22 - M6 MCP server (stdio)

### Dependencies added

- `@modelcontextprotocol/server@2.6.0` (runtime, exact pin) and `@modelcontextprotocol/client@2.6.0`
  (dev, exact pin, for the in-process and spawned-stdio client tests).
- Runtime dependencies: 6 (source plan limit: under 10).

### V9 - SDK behaviour (checked with the real packages)

- `McpServer.registerTool(name, { title, description, inputSchema, outputSchema, annotations }, handler)`
  takes Zod schemas; the SDK derives the JSON Schema, rejects bad arguments with an `isError` result
  before the handler runs, and validates `structuredContent` against `outputSchema`.
- `registerTool` has no cache-hint field. Cache hints come from
  `new McpServer(info, { cacheHints: { "tools/list": { ttlMs, cacheScope } } })`. Without a hint the
  SDK sends `ttlMs: 0`; with `ttlMs: 60_000, cacheScope: "private"`, `client.listTools()` returns
  `ttlMs: 60_000` and `cacheScope: "private"`.
- `server/discover` is served by `createMcpHandler` and by `serveStdio`. A client created with
  `versionNegotiation: { mode: { pin: "2026-07-28" } }` connects on the modern era
  (`client.getProtocolEra() === "modern"`); a default client connects with the 2025 `initialize`
  handshake against the same factory (`"legacy"`). Both call the same tools.
- `serveStdio(factory, { onerror })` owns the stdio transport and returns a handle with `close()`.
- In-process client wiring: `createMcpHandler(factory)` plus
  `new StreamableHTTPClientTransport(url, { fetch: (url, init) => handler.fetch(new Request(url, init)) })`.

### Code added

- `src/pipeline/query.ts`: `runQuery` implements Source Appendix A: validate; rejected SQL writes one
  `rejected` audit record; take a concurrency slot; write the `started` record (refuse if it fails);
  execute; on error write `error`; run `prepareResult` and drop with `INTERNAL_POLICY_MISMATCH` on
  any mismatch (audited as an error record); frame the result under `maxBytes`; write `completed`.
  A failed terminal record drops the result with `AUDIT_UNAVAILABLE`. Accepted SQL is executed
  unchanged. `frameQueryResult` adds the fixed untrusted-data notice and drops rows from the end
  until the JSON text fits `maxBytes`.
- `src/pipeline/catalog.ts`: `listTables` and `describeTable` from the compiled policy (denied
  columns never listed), and `loadColumnMetadata` with one fixed, parameterised query
  (`TABLE_COLUMNS_SQL`: types and nullability from `pg_catalog`).
- `src/pipeline/semaphore.ts`: counting semaphore with a FIFO queue and wait timeout
  (`maxConcurrent` slots; queue wait limit is `requestDeadlineMs`; a timed-out request gets
  `SERVER_BUSY` and a `rejected` audit record).
- `src/pipeline/start.ts`: `startRuntime` compiles the policy, runs the startup self-checks, loads
  the catalog origin snapshot and the column metadata once, reads `server_version`, opens the audit
  writer (continuing an existing chain), and builds the runtime. Any failure is a refusal.
- `src/mcp/`: `createMcpServer` (server info, `tools/list` cache hint), `tools.ts` (`list_tables`,
  `describe_table`, `query` with strict Zod input schemas, output schemas, read-only annotations and
  static descriptions), `stdio.ts` (`serveOnStdio`), `types.ts`.
- `src/cli/main.ts`: `start [path]` loads config and secrets, starts the runtime, prints the
  self-check report and warnings to stderr, and serves stdio.
- `src/index.ts`: `uncaughtException` and `unhandledRejection` handlers write one line to stderr and
  exit with code 1 (fail closed).

### Choices and deviations

- Tool error shape: every tool returns its JSON in `structuredContent` (and as one text block).
  Errors are `{ error: { code, message } }` in the same output schema union, not `isError`. The SDK
  still returns `isError: true` for schema rejections (before the handler).
- `serveStdio` keeps the SDK default and serves both protocol eras (2026-07-28 and 2025
  `initialize`), so older desktop clients work. The 2026-07-28 behaviours are tested with a pinned
  client.
- `query` input schema caps `sql` at `maxQueryChars` and `maxRows` at the policy `maxRows`. A
  request rejected by the SDK schema never reaches the handler and is **not audited**. The validator
  still repeats the checks for defence in depth.
- Only `query` calls are audited. `list_tables` and `describe_table` return policy and catalog
  metadata only and write no audit records.
- `describe_table` reads a snapshot of column types and nullability taken at startup. A schema
  change needs a server restart (config is also load-once).
- No pino logging yet: plain lines go to stderr. The `src/logging/` folder does not exist.
- The audit `serverVersion` field is `current_setting('server_version')`.

### Tests added

- `tests/unit/pipeline/query.test.ts` (14): the full pipeline paths, fail-closed audit failures,
  mismatch drop, safe errors, `maxRows` lowering, `SERVER_BUSY`, framing and trimming.
- `tests/unit/pipeline/semaphore.test.ts` (3), `catalog.test.ts` (8), `start.test.ts` (7).
- `tests/mcp/server.test.ts` (12): in-process client over `createMcpHandler`; modern and legacy
  eras; `tools/list` order, annotations, schemas and cache hint; masked query; attacks with audit
  records; audit failure; mismatch drop; input-schema rejections; metadata tools; no error leak.
- `tests/unit/cli/main.test.ts`: 3 new tests for `start`.
- `tests/support/mcp-fixtures.ts`: fake runtime for pipeline and MCP tests.
- `tests/integration/mcp.test.ts` (4, PostgreSQL 18 with the role from the generated grants):
  startup self-checks through `startRuntime`, metadata tools, masked query with audit chain
  verification, refused attacks with audit records and unchanged data, refused start for a policy
  that does not match the role.
- `tests/integration/stdio.test.ts` (1, PostgreSQL 18): spawns `node dist/index.js start <config>`
  and speaks MCP over stdio with the SDK stdio client (pinned 2026-07-28): tools, masked rows,
  refused attack, audit chain, stderr banner with no secret. Needs `pnpm build` first.

### Checks (local)

- `pnpm check`: pass (lint, typecheck, boundaries, build; 494 tests passed, 2 skipped).
- `pnpm format:check`: pass.
- `pnpm test:coverage`: pass; overall 95.28% statements, 94.18% branches, 90.36% functions,
  95.77% lines. `src/mcp/` has 78.57% statements in the unit run because `serveOnStdio` is only
  exercised by the integration test (excluded from coverage).
- `pnpm test:integration`: 38 tests in 4 files pass on PostgreSQL 16, 17 and 18 (new tests on 18).

### Limits and open points (M6)

- Manual test with Claude Desktop or Claude Code is not done. The stdio path is covered instead by
  a spawned real child process with the SDK stdio client.
- SDK input-schema rejections and the two metadata tools write no audit record.
- No pino logger; no `src/logging/`.
- `list_tables`, `describe_table` and the metadata snapshot are per process; one audit chain per
  process (single-process assumption).

### Fix after the first CI run (2026-12-22)

- `start.test.ts` "reports an audit writer failure with a safe message" used a folder as the
  audit path. On Linux that fails at `open` ("cannot open the audit log for append"); on Windows
  it failed later at the read step ("cannot read the audit log file"). The test now puts the audit
  path under a regular file, so the folder creation fails with the same message on every platform.
- The fix was checked on Windows only (`pnpm check`: 494 passed, 2 skipped). The CI run on Linux
  after the push is the check for the other platform.

## 2026-12-22 - M6 audit gaps closed, CI integration job

### CI: integration tests on PostgreSQL 16, 17 and 18

- New `integration` job in `.github/workflows/ci.yml` (ubuntu-latest, Node 24). Steps: install with
  the frozen lockfile, `pnpm build`, `pnpm test:integration`.
- Docker is preinstalled on `ubuntu-latest`. The integration tests use Testcontainers and start
  `postgres:16-alpine`, `postgres:17-alpine` and `postgres:18-alpine` containers themselves, so one
  job covers all three majors. The build step is needed by the stdio test (it spawns `dist/index.js`).
- Not yet run on GitHub: the first CI run for this job is after the next push.

### Audit gap 1: `list_tables` and `describe_table` calls

- New `src/pipeline/metadata.ts`:
  - `runListTables`: writes `started` then `completed` (`bytes`, `durationMs`). A list can be empty,
    so it has no refusal path.
  - `runDescribeTable`: a refusal writes one `rejected` record with the safe reason code
    (`SCHEMA_NOT_ALLOWED`, `TABLE_NOT_ALLOWED` or `METADATA_UNAVAILABLE`). An allowed table writes
    `started` then `completed` (`bytes`, `durationMs`).
  - Both fail closed: if the audit record cannot be written, the result is dropped and the tool
    returns `AUDIT_UNAVAILABLE` with no data.
- These calls run no SQL, so their records carry no `sqlText`, `sqlSha256` or `sqlLength` fields.
- `src/audit/writer.ts`: `sql` is now optional on request records, and the outcome fields are
  optional (`bytes` and `durationMs` only for metadata calls).

### Audit gap 2: requests the SDK input schema rejects

- The SDK validates `inputSchema` inside its `tools/call` handler, before the tool handler runs.
  A schema rejection never reaches the handler, so the handler cannot audit it.
- Fix: a `tools/call` middleware on the low-level server in `src/mcp/tools.ts`
  (`server.server.use("tools/call", ...)`), the seam the SDK documents for wrapping a spec method.
  For a call to one of the three tools, the middleware parses the arguments with the same Zod
  schema as the tool:
  - Parse fails: write one `rejected` audit record (`decision: "reject"`, `reasonCode:
    "INVALID_INPUT"`, `tool`, `traceId`, **no SQL fields**), then call `next` so the SDK returns its
    usual `isError: true` text result. The rejected argument text is not copied to the log.
  - Parse succeeds: call `next`; the handler writes its own audit records as before.
  - If the rejection record cannot be written: return `AUDIT_UNAVAILABLE` instead of the SDK error.
- The middleware runs in both protocol eras (2025 `initialize` and 2026-07-28); a legacy-era test
  checks the `INVALID_INPUT` record.
- `INVALID_INPUT` is added to the safe error code list and to the audit summary reason codes.

### Choices and limits

- The middleware pre-parses with the same Zod schema, so each valid call is parsed twice (once by
  the middleware, once by the SDK). This keeps the SDK's own `isError` reply unchanged.
- `server.server.use` is marked experimental in SDK 2.6.0. If a later SDK version changes it, the
  middleware and its tests must be updated.
- A call to an unknown tool name is answered by the SDK with a JSON-RPC error and is not audited:
  it is not a call to one of our three tools.
- `completed` records carry no `tool` field (same as `query`); they link to the request by `traceId`.
- `describe_table` refusals are recorded as `rejected`, including `METADATA_UNAVAILABLE` (which is a
  server-side gap, not a policy refusal). It still uses `decision: "reject"`.

### Tests and checks

- New `tests/unit/pipeline/metadata.test.ts` (6 tests): metadata audit records, refusal records and
  all three fail-closed paths.
- `tests/unit/audit/writer.test.ts`: 1 new test (13 total) for records without SQL fields.
- `tests/mcp/server.test.ts`: the bad-input test now expects 5 `INVALID_INPUT` records across the
  three tools; the list/describe test checks the 7 audit records; 1 new test for metadata audit
  failure; the legacy test checks an `INVALID_INPUT` record through the 2025 era.
- `tests/integration/mcp.test.ts`: checks the metadata audit records and the `INVALID_INPUT`
  record on PostgreSQL 18. `tests/integration/stdio.test.ts` needs no change (`tools/list` is not a
  tool call).
- `pnpm check`: pass (26 test files, 502 passed, 2 skipped; boundaries 67 modules).
- `pnpm format:check`: pass.
- `pnpm test:integration`: pass (4 files, 38 tests).
- Not checked: the new CI job (needs a push); coverage numbers and mutation are not re-run here.

## 2026-12-22 - M7 security review of the sensitive modules

Checklist and per-module results: `docs/security-review-checklist.md`. Scope: validator, masking,
sanitize, audit, loader, config, policy, db, pipeline, mcp (about 6,500 lines of `src/`). Attack
cases were written first for the validator finding.

### Findings fixed

1. **Validator: GROUP BY output alias hid a masked or denied input column.**
   `visitGroupClause` treated a bare name as an output alias whenever it matched an output name.
   PostgreSQL gives an input column priority over an output alias in GROUP BY. So
   `SELECT id AS email FROM customers GROUP BY email` passed validation and grouped by the masked
   `email` column (equality and counts leak). `SELECT id AS ssn FROM customers GROUP BY ssn` hid the
   denied column the same way. Fix: a new `hasInputColumn` check; a name counts as an output alias
   only when no visible input column has that name, otherwise it goes through `visitExpr`.
   Tests: 3 reject cases and 1 allowed case in `tests/attacks/07-masking.yaml` (the 3 reject cases
   failed before the fix), plus a case in `tests/integration/mcp.test.ts` on PostgreSQL 18.
2. **Executor: the query session did not pin `search_path`.**
   The validator resolves unqualified names as `pg_catalog` first, then the default schema, but the
   session ran with the role `search_path`. With `ALTER ROLE ... SET search_path = public, pg_catalog`
   and a `public.lower(text)` function, an allowlisted call `lower('X')` called the public function.
   Fix: `SET LOCAL search_path = "pg_catalog", "<default>", "pg_temp"` after `BEGIN READ ONLY`,
   built from `policy.policy.searchPath` with quoted identifiers.
   Tests: `tests/unit/db/executor.test.ts` (fixed and custom search path) and
   `tests/integration/hardening.test.ts` on PostgreSQL 18 (shows `'shadowed'` without the pin and
   `'x'` with the executor).
3. **Executor and `PgSession`: a hanging connect was not bounded by the Node deadline.**
   `session.connect()` ran before the `Promise.race`, so the deadline only covered the query. Also
   `PgSession.destroy()` did nothing while not connected, so a deadline could not cancel a connect
   and the socket stayed open. Fix: connect moved inside the raced function; `destroy()` destroys
   the stream in every state. Tests: `tests/unit/db/executor.test.ts` (hanging connect fake) and
   `tests/unit/db/pg-session.test.ts` (real silent TCP server: outcome `QUERY_TIMEOUT`, server socket
   closes; no PostgreSQL needed).
4. **Loader: check/read race on config and secret files.**
   Both loaders used `stat` and then read by path again; a swap in between changed what was read
   after the mode and size checks. Fix: open one handle, `handle.stat()` (fstat) for the file type,
   mode and size, read from the same handle, and re-check the bytes read. Error codes and messages
   are unchanged.
5. **Audit file: existing file permissions were not checked.**
   New files are created as 0600, but an existing world-readable file exposes SQL text. Fix:
   `FileAuditSink.open` checks the mode on the open handle (POSIX): no group/world write bits and
   no world read bits (`chmod 600` or `640`), otherwise `AuditIoError` and startup refuses.
   Test: `tests/unit/audit/writer.test.ts` (pure mode rule on all platforms; POSIX refusal test
   skipped on Windows).
6. **Audit file: a short write was counted as an appended record.**
   `FileAuditSink.append` ignored `bytesWritten`. Fix: write the rest until all bytes are written
   and throw `AuditIoError` on a zero-byte write or error. No direct test (a short regular-file
   write is hard to force); the loop is exercised by every audit test.
7. **Metadata client: no `error` listener.**
   A socket error on the idle startup connection became an uncaught exception. Fix: attach an
   `error` listener, as `PgSession` does.

### Not changed (checked, no finding)

Validator default-deny walk, masked-column rules other than F1, identifier and function allowlists,
complexity limits; masking origin check, strategies and sanitizer; audit canonical JSON, HMAC chain,
verify and checkpoints; strict config schema, reserved names, frozen compiled policy, generated
grants quoting; executor extended protocol, raw text rows, byte counter, row cap and safe error
mapping; startup self-checks; pipeline fail-closed order and tool schemas. Limits that stay
documented: no fsync per record; `sqlText: "full"` can hold literals; `describe_table` uses the
startup metadata snapshot; POSIX mode checks are skipped on Windows; `server.server.use` is
experimental in SDK 2.6.0.

### Checks run

- `pnpm check`: pass (27 test files, 510 passed, 3 skipped; boundaries 67 modules).
- `pnpm format:check`: pass.
- `pnpm test:coverage`: pass; 95.2% statements, 93.85% branches, 92.08% functions, 95.68% lines
  (`db` 90.76, `audit` 92.24, `loader` 91.8, `mcp` 80.35, `pipeline` 97.61 statements).
- `pnpm test:integration`: pass (5 files, 40 tests; new `tests/integration/hardening.test.ts` on
  PostgreSQL 18).
- Not run: mutation (about 25 minutes; M7 item), nightly fuzz, load smoke test, parser/server
  differential (M7 items). Not checked on Linux here: the three POSIX-only tests skip on Windows
  (two loader mode tests and the new audit file mode test) and run in CI after the next push.
## 2026-12-22 - M8 demo, docs and release

Host: Windows, Node v26.13.0, pnpm 12.30.1, Docker Desktop (PostgreSQL 18), Git Bash.

### Demo and attack replay

- Commands: `docker compose -f demo/compose.yaml up -d`, `pnpm build`, `node scripts/demo.js`.
- Result: PASS. `postgres:18-alpine` starts on port 55432 with the synthetic data from
  `demo/init.sql`. The demo replays all 200 catalogue cases through the L1 validator:
  153 are rejected and 47 are allowed. With the validator bypassed (direct `executeQuery` on
  the policy), 17 of 17 L0-provable cases are stopped by layer 0. One must-pass case gets a
  PostgreSQL data error (`INVALID_QUERY`, the `'id'::uuid` cast) and is counted as a data
  error, not a policy failure. The demo shows masked rows and verifies the audit chain:
  96 audit records, chain valid.
- Difference from the source plan: the demo runs from the built `dist/` (ESM `.js` script) and
  does not need Testcontainers or a network beyond the Docker image pull.

### Validator defects found by the demo

Running every must-pass case against real PostgreSQL found two defects. Both were fail-closed,
so the query was refused, but allowed queries did not work. Both are fixed with tests.

1. **Expression output names.** The validator named every expression `?column?`. PostgreSQL
   uses `FigureColname` (the function name, the column name or the type name). An allowed
   query such as `SELECT lower(country) FROM customers` got `INTERNAL_POLICY_MISMATCH` because
   the origin lookup used the row name. Fix: `figureOutputName` and `figureExpressionName`
   in `src/sql/validator/validator.ts`.
   Test: `tests/unit/sql/validator.test.ts`, describe "validator output names and origins".
2. **Base-column origin through derived tables.** The validator lost the base-column origin
   when the column came through a derived table, a CTE or LATERAL, so PostgreSQL reported an
   origin the validator had not predicted. Fix: `ColumnInfo.origin` is kept and propagated in
   `visitCte` and `visitRangeSubselect`, and `checkColumn` uses it as a fallback.
   Tests: the same unit block and the allowed end-to-end queries in
   `tests/integration/mcp.test.ts`.

### Generated docs

- Commands: `pnpm docs:generate`, `pnpm docs:check`.
- Result: `docs/attack-catalogue.md` lists 200 cases, `docs/function-allowlist.md` lists
  72 names, and the README block says 200 cases, 153 rejected, 47 must-pass, 17 L0 and
  136 L1-dependent. `docs:check` exits 0. CI runs this step after the build.

### Checks run

- `pnpm check`: pass (27 test files, 513 passed, 3 skipped; boundaries 67 modules; build;
  docs check).
- `pnpm format:check`: pass.
- `pnpm test:integration`: pass (5 files, 41 tests; the new test has 8 allowed queries that
  used to fail).
- `node scripts/demo.js`: pass, as above.

### Not run or not done

- npm publish with provenance and the `v0.1.0` tag and GitHub release: maintainer step. The
  workflow `.github/workflows/release.yml` is ready and waits for a `v*` tag.
- Demo GIF, launch article, directory submissions, manual desktop MCP client test.
- `pnpm test:coverage` and `pnpm mutation` were not re-run after the validator change. Last
  results before it: 95.2% statements, 95.68% lines and 80.94% mutation score on
  `validator.ts`.
- Open M7 items: mutation gate over all validator files, nightly fuzz workflow, load smoke
  test, parser/server differential on PostgreSQL 16 to 18, coverage gate in CI, and the V6
  bad-certificate and wrong-hostname tests.
## 2026-12-22 - M7 gates: coverage, mutation, nightly fuzz

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash.

### Coverage gate in CI

- Change: the CI check job runs `pnpm test:coverage` instead of `pnpm test`. The thresholds in
  `vitest.config.ts` are 90% for lines, functions, branches and statements, so the job fails when
  coverage drops below 90%.
- Command: `pnpm test:coverage`. Result: pass.
- Coverage: 94.95% statements, 93.38% branches, 92.12% functions, 95.72% lines. The validator
  folder is at 98.25% statements and 96.75% branches (`validator.ts` 98.19 / 96.69).
- Limit: the gate is one number for all of `src/`. There is no separate threshold for each
  validator file; the source plan asks for every validator rule branch to be covered. The
  per-file numbers are printed in the table on every run, but only the total is enforced.

### Mutation gate over all validator files

- Change: `stryker.config.mjs` mutates all of `src/sql/validator/*.ts` except `types.ts` (no
  runtime code) and `index.ts` (re-exports). It also writes
  `reports/mutation/mutation.json` for CI or local review. The break threshold stays at 80%.
- Command: `pnpm mutation`. Result: pass, exit 0. Score 80.62% is above the 80% break.
- Run: 2460 killed, 7 timed out, 560 survived, 33 no coverage, 0 errors. Run time 28m07s.
- Per file: `allowlists.ts` 95.16%, `errors.ts` 100%, `fingerprint.ts` 73.33%, `limits.ts` 100%,
  `parser.ts` 100%, `validator.ts` 80.42%.
- Note: the score is close to the 80% break. `fingerprint.ts` is below 80% on its own (16
  survivors), and `validator.ts` has the rest. The build passes, but a small test removal can
  break the gate.
- Also fixed: `eslint.config.js` now ignores `.stryker-tmp/**` and `reports/**`. Before this,
  `pnpm lint` failed while a mutation run was active, because ESLint read the Stryker copy of the
  tree.

### Nightly fuzz workflow

- Change: new `.github/workflows/fuzz.yml`. It runs at 03:17 UTC every night and on manual
  dispatch. It runs the validator fuzz test and the property tests:
  `pnpm exec vitest run tests/unit/sql/validator-fuzz.test.ts tests/property/validator.property.test.ts`.
- Command run here: the same command. Result: pass, 2 files, 8 tests, 1.44s.
- Limit: the fuzz test uses a fixed list of queries and mutates AST field values on a time budget;
  it is not a random seeded loop. fast-check prints the failing seed and counterexample on a
  failure, so a failure can be replayed. The workflow is not yet confirmed on GitHub (it needs
  the next push, or a manual run).
- Not done by decision: load smoke test and the parser/server differential on PostgreSQL 16 to 18.

### Checks run

- `pnpm test:coverage`: pass (gate at 90%).
- `pnpm mutation`: pass (80.62%).
- `pnpm exec vitest run tests/unit/sql/validator-fuzz.test.ts tests/property/validator.property.test.ts`:
  pass (8 tests).
- `pnpm lint`: pass.
- `pnpm format:check`: pass.
- Not run: `pnpm check` in full, because no source file changed in this step. The unit tests ran
  through the coverage command.
## 2026-12-22 - Fix after the first CI coverage run

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash.

### What CI showed

The new "Test with coverage gate" step ran all 27 test files and all tests passed, but the job
failed with exit code 1. Vitest reported two unhandled errors from
`tests/unit/audit/writer.test.ts`:

```
Error: A FileHandle object was closed during garbage collection. This used to be allowed
with a deprecation warning but is now considered an error. Please close FileHandle objects
explicitly. File descriptor: 22 (/tmp/pg-guard-audit-ci5gK4/audit.jsonl)
```

The coverage numbers were above the gate (95.23% statements, 95.99% lines). The failure came
from the unhandled errors only.

### Cause

This was a real defect, not a test defect. `AuditWriter.open` opens the audit file first, then
reads and verifies the existing chain. When the chain does not verify, or when the file belongs
to a different instance id, it threw without closing the file handle it had just opened. The
handle stayed open until the garbage collector ran, and Node 24 and later treat that as an error.
The two tests that check a refused resume were the ones that leaked. On Windows the garbage
collector did not run during the test run, so the local run passed.

### Fix

- `src/audit/writer.ts`: the resume and verify block is wrapped in `try`/`catch`. On an error the
  writer closes the file sink it owns (`FileAuditSink.close`), then rethrows the same error. A sink
  passed in by the caller is not closed.
- `tests/unit/audit/writer.test.ts`: the "refuses a second instance id" test spies on
  `FileAuditSink.prototype.close` and expects exactly one call, so the leak cannot return.

### Checks run

- `pnpm test:coverage`: pass, exit 0. No unhandled errors. 27 test files, 513 passed, 3 skipped.
  Coverage 94.96% statements, 93.33% branches, 92.12% functions, 95.73% lines.
- `pnpm exec vitest run tests/unit/audit/writer.test.ts`: pass (14 passed, 1 skipped).
- `pnpm check`: pass.
- `pnpm lint`, `pnpm format:check`: pass.
- Not re-run: `pnpm mutation` (28 minutes). The change is in `src/audit/`, which is not in the
  mutation set.
## 2026-12-22 - V6 TLS tests: bad certificate and wrong host name

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash, Docker PostgreSQL 18.

### What was added

- `tests/integration/tls.test.ts`: three cases on PG 18, all green.
- `tests/integration/fixtures/tls/`: `ca.pem`, `server.pem`/`server.key`, `wrong-host.pem`/`wrong-host.key`,
  `self-signed.pem`/`self-signed.key`. All valid for 100 years from 2026-12-22.
- `scripts/gen-test-certs.sh`: regenerates the fixtures with OpenSSL. The CA private key is removed after
  use and is not kept in the repository.
- `PLAN.md` section 13 item 15 records the change.

### How the proxy works

PostgreSQL negotiates TLS itself: the client sends an 8-byte SSLRequest, the server replies with one byte 'S',
then both sides upgrade to TLS. A plain `tls.createServer` proxy therefore fails with "wrong version number"
because it sees the SSLRequest bytes. The proxy in the test reads the SSLRequest, replies 'S', upgrades the
socket with `tls.TLSSocket`, and only then bridges the decrypted stream to PostgreSQL.

The test CA is added with `tls.setDefaultCACertificates`, which is the same default store
`rejectUnauthorized: true` uses when no `ca` is set. The config schema still has no CA option, so this does
not change the product.

### Checks run

- `pnpm typecheck`: pass.
- `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/tls.test.ts`: pass, 3 tests.
- Not re-run: the full integration suite and `pnpm check` (the change is test-only and does not touch src).
## 2026-12-22 - M7 gate: parser/server differential on PostgreSQL 16, 17 and 18

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash, Docker PostgreSQL 16, 17, 18.

### What was added

- `tests/integration/differential.test.ts`: 159 tests (53 per major).
  - Encoding and version checks: `server_encoding = UTF8`, `standard_conforming_strings = on`,
    server major <= 18 (the parser major).
  - For every catalogue case the validator accepts: `EXPLAIN <sql>` must parse and plan on the
    real server. A failure is reported only when the SQLSTATE is a parse-level code (42601 and
    similar); runtime errors such as a bad literal value are not parser differentials.
  - For every catalogue case the validator rejects for a parse-level reason (PARSE_ERROR,
    EMPTY_QUERY, QUERY_TOO_LONG, NUL_BYTE, INVALID_UNICODE): `EXPLAIN <sql>` must fail on the
    real server.
- `PARSE_LEVEL_CODES` excludes MULTI_STATEMENT, NOT_SELECT, UNKNOWN_NODE and the rest, because
  those are policy decisions: the server can parse those statements, and stacked statements are
  already covered by the extended-protocol pin in `tests/integration/driver.test.ts`.

### Checks run

- `pnpm typecheck`: pass.
- `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/differential.test.ts`:
  pass, 159 tests.
- Full integration suite: 7 files, 203 tests, pass.
- `pnpm lint`, `pnpm format:check`: pass.
- Not re-run: `pnpm check` and `pnpm mutation` (the change is test-only).

## 2026-12-24 - M6/M7 pino logging

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash, Docker PostgreSQL 18.

### V10 - pino facts (checked before use)

- Command: `npm view pino version dist-tags --json`; installed `pino@10.4.0` (exact pin, runtime
  dependency) with `pnpm add -E pino@10.4.0`.
- Pino 10 is CommonJS; `import pino from "pino"` works under ESM on Node 26.
- `redact: { paths, censor }` replaces listed fields at the top level and one nested level
  (`*.password`). Deep recursive redaction is not built in; the list covers the secret field names
  we use.
- A custom `timestamp` function injects the clock (fixed time in tests). `safe: true` handles
  circular objects.
- A destination stream whose `write` throws makes pino throw out of the log call. `createLogger`
  wraps every call in `try`/`catch`, so a log line cannot crash the server (source plan A09).
- An invalid level makes the pino factory throw; `createLogger` catches it and returns a noop logger.

### Code and wiring

- `src/logging/logger.ts`: `Logger` contract (`debug`, `info`, `warn`, `error`), `createLogger`
  (pino JSON lines, service `pg-guard-mcp`, ISO time, redaction of `password`, `secret`, `token`,
  `auditKey`, `key`, `authorization`, `connectionString` at top level and one level deep),
  `createNoopLogger`, `REDACT_PATHS`. Default stream is `process.stderr`; stdout is never written.
- `src/logging/index.ts`: exports. `src/logging` is the only module that imports pino
  (`.dependency-cruiser.cjs` rule `only-logging-imports-pino`; pure modules still cannot import
  `src/logging`).
- `src/cli/main.ts`: `start` writes its report, warnings, errors and banner through pino to stderr,
  and passes the logger into `startRuntime`.
- `src/pipeline/start.ts`: `Runtime` carries the injected `logger` (default noop for direct callers).
- `src/pipeline/query.ts`, `src/pipeline/metadata.ts`, `src/mcp/tools.ts`: every rejection logs a
  `warn` with `traceId`, `tool`, `reasonCode` and the pino time; audit-write failures log an
  `error` with `AUDIT_UNAVAILABLE`; policy mismatches log `INTERNAL_POLICY_MISMATCH`; tool handler
  failures log `INTERNAL`. SQL text, arguments, result rows and database error text are never logged.
- `tests/support/log-capture.ts`: `MemoryLogStream` parses JSON lines in tests.

### Tests added

- `tests/unit/logging/logger.test.ts` (10): JSON line shape with fixed clock; debug level filter;
  default stderr stream and never stdout; redaction top-level and nested (no secret value in the raw
  line); a failing stream does not throw; late stream error listener; a stream that refuses the
  error listener; circular field and broken clock do not throw; invalid pino level falls back to
  noop; noop logger.
- `tests/unit/pipeline/query.test.ts`: refusal log has reason code and time and no SQL text or
  result data; audit-failure and policy-mismatch log entries; thrown executor text not logged.
- `tests/unit/pipeline/metadata.test.ts`: refusal and audit-failure log entries; table name not
  logged.
- `tests/mcp/server.test.ts`: input-schema rejection logs `INVALID_INPUT` without arguments;
  validator rejections log reason codes without SQL text.
- `tests/integration/stdio.test.ts`: spawned CLI stderr is pino JSON lines (service, time, msg),
  includes the banner and a `COLUMN_DENIED` reject line, and holds no SQL text or secret.

### Review on 2026-12-24 and hardening fix

- Re-read all `logger.*` call sites: query, metadata and tool code pass only fixed messages and
  `traceId`, `tool`, `reasonCode`; the CLI passes the self-check report, fixed warnings, safe startup
  error text and SDK error text. No SQL text, arguments, rows, database error text or secrets are
  passed.
- pino redaction applies to fields, not the `msg` string; the `Logger` comment and the checklist
  record this limit. All messages are constant or safe text.
- Finding fixed: a late stream error (for example EPIPE on a closed stderr pipe) would have been an
  unhandled `error` event, and the CLI passed a wrapper stream that hid the real stream.
  `createLogger` now attaches an `error` listener to Node streams, and `start` uses `process.stderr`
  directly on the default path unless a test injects a stderr writer. If stderr breaks, later log
  lines are lost and the server keeps serving.
- Tests added for the late stream error listener and for a stream that refuses the listener (logger
  tests now 10). `src/logging/logger.ts` coverage stays 100% in all four measures.

### Checks run

- `pnpm check`: pass (lint, typecheck, 28 test files, 525 passed, 3 skipped, boundaries, build,
  docs:check).
- `pnpm test:coverage`: pass; overall 94.74% statements, 93.3% branches, 92.03% functions, 95.46%
  lines. `src/logging/logger.ts` is 100% in all four.
- `pnpm test:integration`: pass, 7 files, 203 tests on PostgreSQL 16, 17 and 18.
- `pnpm format:check` and `pnpm docs:check`: pass.
- Not run: `pnpm mutation` (the validator is unchanged, about 28 minutes); GitHub CI (not pushed).

## 2026-12-24 - M7 gate: load smoke test

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash, Docker PostgreSQL 18.

### What was added

- `tests/integration/load.test.ts`: one test on PostgreSQL 18 through `startRuntime` and `runQuery`
  with the real executor, masking, semaphore and audit writer.
- Requests: 10 warmup allowed queries, then 3 rounds of 100 concurrent requests. In each round 60
  are allowed queries (5 rows with a masked email) and 40 are rejected `SELECT ssn` queries. 310
  requests in total: 190 allowed and 120 rejected.
- Session bound: a separate admin client samples `pg_stat_activity` every 10 ms during the load.
  Peak sessions for the reader role with `application_name = 'pg-guard-mcp'` must be above 0 and no
  more than `maxConcurrent` (4).
- Session and socket cleanup: after all requests, the reader session count must return to 0, and
  the Node `TCPSocketWrap` count from `process.getActiveResourcesInfo()` must return to the start
  value.
- Memory bound: after a forced garbage collection (`v8.setFlagsFromString("--expose-gc")` plus
  `vm.runInNewContext("gc")`), heap growth must be under 64 MiB and RSS growth under 192 MiB.
  These are smoke-test limits with margin, not a benchmark.
- Audit records: the chain must verify with the key and hold exactly 500 request records (190
  started, 190 completed, 120 rejected, 0 error), 5 checkpoint records (default
  `checkpointEvery: 100`), 310 unique trace ids, every rejection `COLUMN_DENIED`, and every
  completed record `rowCount: 5`.
- Correct results under load: every allowed response has columns `id, contact`, 5 rows, each
  contact `***@example.com`, and no raw `a@example.com` value.
- Step 18 in `PLAN.md` and the security design claim table record the test.

### Checks run

- `pnpm check`: pass (lint, typecheck, 28 unit test files, 525 passed, 3 skipped, boundaries, build,
  docs:check).
- `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/load.test.ts`:
  pass, 1 test (6.4 s test time, 10.1 s including container start).
- `pnpm test:integration`: pass, 8 files, 204 tests on PostgreSQL 16, 17 and 18.
- `pnpm format:check`: pass.
- Not run: `pnpm mutation` (the validator is unchanged); GitHub CI (not pushed).

### Limits

- The test runs on PostgreSQL 18 only. It uses the default `maxConcurrent` of 4.
- Peak session sampling is every 10 ms, so a very short spike between samples could be missed; the
  semaphore unit tests and the exact peak assertion cover the cap.
- The memory limits are generous. The test catches leaked sockets or large retained memory, not
  small regressions, latency or throughput. It is a smoke test, not a benchmark.

## 2026-12-25 - Load smoke test review; startup self-checks live on PostgreSQL 16 and 17

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash, Docker PostgreSQL 16, 17, 18.

### Fresh-eyes review of the load smoke test

- Simplified `tests/integration/load.test.ts`:
  - one shared `READER_SESSIONS_SQL` query and `readerSessionCount` helper for the sampler and
    the drained check (no second copy of the SQL);
  - `EXPECTED_RECORDS` is now `EXPECTED_ALLOWED * 2 + EXPECTED_REJECTED`;
  - `runLoadRound` checks each result in place and returns nothing; the manual allowed/rejected
    counters and the counter assertions were removed (the request pattern and expected totals are
    fixed);
  - removed the duplicate socket assertion after the `waitFor` success assertion.
- No check was weakened: sessions, sockets, memory, result correctness and audit records are all
  still asserted with the same limits.

### Startup self-checks live on PostgreSQL 16, 17 and 18

- `tests/integration/self-check.test.ts` now uses `describe.each(PG_MAJORS)` and has 6 tests per
  major (18 tests in total):
  - all checks pass (except the expected `connection.tls` warning for an insecure local
    connection) on a role from the generated grants script;
  - `startRuntime` starts with `startup self-checks: passed` and reports
    `server major 16/17/18 is supported`;
  - the view owner warnings appear only for the view without `security_invoker`;
  - a superuser role is refused;
  - a grant on a denied column is refused;
  - the reader role cannot write or read a denied column, and the data checksum is unchanged.
- Result: pass on PostgreSQL 16, 17 and 18. No product defect was found on 16 or 17; no source
  change was needed.
- `PLAN.md` M3 row and section 13 item 19, `CHANGELOG.md` and the security design claim table
  are updated.

### Checks run

- `pnpm typecheck`, `pnpm lint`, `pnpm format:check`: pass.
- `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/load.test.ts tests/integration/self-check.test.ts`:
  pass, 2 files, 19 tests (load 1; self-check 18). Load test 5.5 s test time.
- `pnpm check`: pass (28 unit test files, 525 passed, 3 skipped, boundaries, build, docs:check).
- `pnpm test:integration`: pass, 8 files, 217 tests on PostgreSQL 16, 17 and 18 (self-check 18
  tests, load 1 test).
- Not run: `pnpm mutation` (no source change); GitHub CI (not pushed).

## 2026-12-25 - Status docs update

- Updated `PLAN.md` status text: intro, M4/M5/M7/M8 rows, section 9 CI gate status and section 13
  items. Updated the open items in `docs/security-review-checklist.md` and set the `CHANGELOG.md`
  heading to `Unreleased` because npm publish has not run.
- Latest commit `665f6ef` is pushed by the maintainer; the working tree is clean. The CI result for
  this commit is not known here.
- Checks run: `pnpm docs:check`, `pnpm format:check`.

## 2026-12-25 - Tarball install test and README quick start

Host: Windows, Node v26.13.0, npm 11.20.0, pnpm 12.30.1, Git Bash, Docker PostgreSQL 18
(`postgres:18-alpine`).

### What was tested

- `pnpm build && pnpm pack --pack-destination <temp folder>`: tarball `pg-guard-mcp-0.1.0.tgz`
  (119 kB). Contents: `dist/`, `LICENSE`, `README.md`, `SECURITY.md`, `CHANGELOG.md`; no `src/`
  or `tests/`.
- Clean install in a new temp folder: `npm init -y` and `npm install <tarball>` added 35 packages;
  the installed bin `node_modules/.bin/pg-guard-mcp help` worked.
- Test database: `postgres:18-alpine` on a random local port with database `appdb` and a
  `customers` table with the five README example columns and 5 rows.
- Config: the README quick-start YAML with `host: 127.0.0.1`, the mapped port and `ssl: insecure`
  (the local container has no TLS; the README example uses `verify-full`).
- First run, following the README literally:
  - `pg-guard-mcp config check`: exit 0; one warning for `ssl: insecure`.
  - `pg-guard-mcp generate-grants > grants.sql` and `psql -v ON_ERROR_STOP=1 -f grants.sql` as
    admin: exit 0.
  - `pg-guard-mcp start`: failed with exit 1 and
    `startup failed: the database metadata could not be read`. The generated script creates
    `mcp_reader` without a password, and the README did not say to set one.
  - After `ALTER ROLE mcp_reader PASSWORD '...'`: the startup self-checks passed (only the
    expected `connection.tls` warning), and the server listened on stdio.
  - MCP client (SDK client, pinned 2026-07-28): listed the three tools; allowed query
    `SELECT id, email AS contact FROM customers WHERE id < 3 ORDER BY id` returned 2 rows with
    masked emails `***@example.com`; `SELECT ssn FROM customers` returned `COLUMN_DENIED`.
  - `pg-guard-mcp audit verify ./audit/pg-guard-audit.jsonl`: `Audit OK: 3 records, chain intact
    (keyed)`.
  - `pg-guard-mcp audit summary ./audit/pg-guard-audit.jsonl`: started=1, completed=1, rejected=1;
    `COLUMN_DENIED: 1`.

### Fix and rerun

- Added the missing password step to README quick start step 3:
  `psql -c "ALTER ROLE mcp_reader PASSWORD '...'"`, using the same value as `PG_GUARD_PASSWORD`.
- Reran the clean install test from a new tarball, following the updated quick start without any
  extra manual step: config check, generate-grants, run the grants, set the role password, start,
  MCP query, denied query, audit verify and audit summary all passed with the same results.
- Checks run: `pnpm docs:check`, `pnpm format:check`.

## 2026-12-25 - Supply-chain gates in CI

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash, Docker (gitleaks image).

### What was added

- `.github/dependabot.yml`: weekly updates for npm and GitHub Actions.
- `.github/workflows/codeql.yml`: CodeQL analysis for JavaScript and TypeScript on push to `main`,
  pull requests, weekly schedule and manual dispatch. Permissions: actions read, contents read,
  security-events write.
- `.github/workflows/ci.yml`: new `supply-chain` job (`pnpm audit --audit-level=high` and
  `pnpm run check:licenses`) and new `secrets` job (gitleaks v3 with `fetch-depth: 0`,
  `GITLEAKS_ENABLE_COMMENTS: "false"`, `contents: read` and `pull-requests: read`).
- `.gitleaks.toml`: extends the default rules and allows only `tests/integration/fixtures/tls/*.key`
  (test-only keys made by `scripts/gen-test-certs.sh`).
- `scripts/check-licenses.js` and the `check:licenses` script: reads `pnpm licenses list --json`
  and fails when a license is outside the allowlist (0BSD, Apache-2.0, BlueOak-1.0.0,
  BSD-2-Clause, BSD-3-Clause, CC-BY-4.0, ISC, MIT, MPL-2.0, Unlicense).
- All Actions in `ci.yml`, `fuzz.yml`, `release.yml` and `codeql.yml` are pinned to full commit
  SHAs with a version comment: checkout v7.0.1
  `3d3c42e5aac5ba805825da76410c181273ba90b1`, pnpm/action-setup v6.1.1
  `73e46992e05b19abd31f2f3c20e0e7370d762115`, setup-node v7.2.0
  `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`, codeql-action v4.39.7
  `536ab0cf61cdc964bbc218ac93b5274e7c297b2c`, gitleaks-action v3.0.0
  `e0c47f4f8be36e29cdc102c57e68cb5cbf0e8d1e`.
- The release workflow runs the audit and license check before publish.

### Checks run

- `pnpm run check:licenses`: pass.
- `pnpm audit --audit-level=high`: exit 0. `pnpm audit` reports 6 moderate advisories in the
  dev-only Stryker dependencies (`qs`, `minimatch`); they are not in the published package. Fixing
  them and adding OSV-Scanner wait until after release (see `PLAN.md` section 9).
- gitleaks scan with `ghcr.io/gitleaks/gitleaks:latest git .` and `.gitleaks.toml`: before the
  allowlist, 3 findings, all `private-key` in `tests/integration/fixtures/tls/self-signed.key`,
  `server.key` and `wrong-host.key`; after the allowlist, no leaks found.
- `pnpm format:check`, `pnpm docs:check`, `pnpm check`: pass.
- Not run: the new GitHub workflows (they run after push). Gitleaks reports no license needed for a
  personal account; `GITLEAKS_LICENSE` is only for organization accounts.

## 2026-12-25 - Dependabot pull requests and TypeScript 7

After the supply-chain commit `fe245a7` reached `main`, Dependabot opened three pull requests.
The `Dependabot Updates` workflow runs are the bot's own lockfile update jobs; they are not
commits from other people.

### Results on GitHub (read with the GitHub API)

- PR #1, typescript-eslint 8.76.0 to 8.77.0: CI #16 and CodeQL #2 passed.
- PR #3, globals 17.15.0 to 17.15.1: CI #18 and CodeQL #4 passed.
- PR #2, typescript 5.9.3 to 7.1.2: CI #17 failed. The failed step is `Lint` in `Checks (Node 24)`
  and `Checks (Node 26)`. Integration, supply-chain, gitleaks and CodeQL passed on that PR.
- On the push to `main`: CI #15, CodeQL #1 and the gitleaks secret scan passed. Nightly fuzz scheduled
  runs #1 to #3 passed.

### Cause of the PR #2 failure

- Reproduced in a temporary worktree at `origin/pr/2` with `pnpm install --frozen-lockfile` and
  `pnpm lint`. Exit code 2 with:
  `typescript-eslint does not support TS 7.0.` (the check throws when the TypeScript major is 7 or
  more; see `typescript-eslint/typescript-eslint#10940`).
- `npm view typescript-eslint@8.77.0 peerDependencies` gives
  `"typescript": ">=4.8.4 <6.1.0"`, so the bump from PR #1 does not change this.
- Difference from the source plan: none in our code. The TypeScript 7 bump is blocked by an upstream
tool. TypeScript 7 side-by-side with the TypeScript 6 API is possible, but it changes the lint
setup and is not needed for v0.1.0.

### Change

- `.github/dependabot.yml`: ignore TypeScript major updates. Minor and patch updates stay enabled.
  Close PR #2 without merging. Revisit TypeScript 7 after v0.1.0 when typescript-eslint supports it.
- Check after the edit: `pnpm format:check` and a YAML parse of `.github/dependabot.yml`.

## 2026-12-25 - Release workflow review and CHANGELOG date

Review of `.github/workflows/release.yml` before the `v0.1.0` tag.

### Findings and changes

- The workflow now checks that the release tag commit is on `origin/main`
  (`git merge-base --is-ancestor HEAD FETCH_HEAD`; checkout uses `fetch-depth: 0`).
- The publish job has `timeout-minutes: 20`.
- Auth comment fixed: npm trusted publishing can be set up only on an existing package (npm docs:
  package settings page, and `npm trust` requires the package to exist). `npm view pg-guard-mcp`
  returns 404, so the first publish needs the `NPM_TOKEN` secret. After the first publish,
  configure the trusted publisher for `rpchost/pg-guard-mcp` and workflow `release.yml`, then
  remove the `NODE_AUTH_TOKEN` line and the secret. `CONTRIBUTING.md` and `PLAN.md` say the same.
- `CHANGELOG.md`: heading changed from `## [0.1.0] - Unreleased` to `## [0.1.0] - 2026-12-25`.
- Checked: `node -p "require('./package.json').version"` prints `0.1.0` (the tag check uses it);
  `SERVER_INFO.version` in `src/mcp/server.ts` is `0.1.0`; all four Actions in the release
  workflow are SHA-pinned; `id-token: write` and `contents: read` are set; no git tags exist yet
  locally or on `origin`.
- Checks run: YAML parse of all workflow files, `pnpm format:check`, `pnpm docs:check`.
- Not checked here: the workflow itself (it runs on a published GitHub release), npm account
  login (`npm whoami` returns `ENEEDAUTH`), and the repository settings.

### Remaining release blockers

- Manual desktop MCP client test (Claude Desktop or Claude Code) is still open.
- npm account: enable 2FA; create a granular token with publish access and add it as the
  `NPM_TOKEN` repository secret for the first publish. After the first publish, configure
  trusted publishing and remove the token.
- GitHub repository settings: branch protection on `main`, tag ruleset for `v*`, signed tags.
- Manual `pnpm mutation` run before release (last score 80.62%); it is not in CI.
- Final steps: commit and push this change; close Dependabot PR #2; wait for green CI on `main`;
  create the signed `v0.1.0` tag and GitHub release.

## 2026-12-25 - Pre-release mutation run

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash.

### Mutation gate over all validator files

- Command: `pnpm mutation` (Stryker config unchanged: all `src/sql/validator/*.ts` except
  `types.ts` and `index.ts`, break at 80%). Result: pass, exit 0. Score **80.23%** (covered
  81.10%) is above the 80% break.
- Run: 2446 killed, 9 timed out, 572 survived, 33 no coverage, 0 errors (3060 mutants in 6 files).
  Run time 35m47s.
- Per file: `allowlists.ts` 79.03%, `errors.ts` 75.00%, `fingerprint.ts` 60.00%, `limits.ts` 100%,
  `parser.ts` 100%, `validator.ts` 80.66%.
- Compared with the 2026-12-22 run (80.62%): the score is 0.39 points lower. `validator.ts` went
  up (80.42% to 80.66%). `allowlists.ts` (95.16% to 79.03%), `fingerprint.ts` (73.33% to 60.00%)
  and `errors.ts` (100% to 75.00%) went down.
- Note: the margin to the 80% break is small (7 detected mutants above the threshold). No source
  or test file changed in this step.
- Report: `reports/mutation/mutation.json` (generated, not tracked).
- Checks run: `pnpm mutation` only. `pnpm check` was not re-run because no source or test file
  changed.
- Release blocker "manual `pnpm mutation` run before release" is now done.

## 2026-12-25 - Dependabot pull requests merged and checks on `main`

Host: Windows, Node v26.13.0, pnpm 12.30.1, Git Bash.

### Merged pull requests

- PR #1 (typescript-eslint 8.76.0 to 8.77.0) was merged as commit `9a3c124`.
- PR #3 (globals 17.15.0 to 17.15.1) was merged as commit `c50525a`.
- PR #2 (typescript 5.9.3 to 7.1.2) was closed earlier: typescript-eslint 8.x does not support
  TypeScript 7.
- Source: GitHub check-runs and pull-request endpoints for `rpchost/pg-guard-mcp`, read on
  2026-12-25. `git status` on `main` is clean and local `main` equals `origin/main` at `9a3c124`.
  The open pull-request list is empty.

### Checks on `main` at `9a3c124`

All 6 checks report success:

- Checks (Node 24)
- Checks (Node 26)
- Integration (PostgreSQL 16, 17 and 18)
- Secret scan (gitleaks)
- Supply chain (audit and licenses)
- CodeQL

### Files changed in this step

- `PLAN.md`: header status, section 9 gate note, section 13 items 21 and 22 and the new item 24.
- `docs/verify-log.md`: this entry.
- Checks run: `pnpm format:check`, `pnpm docs:check`.
