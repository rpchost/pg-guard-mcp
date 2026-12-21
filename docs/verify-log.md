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

V6 - TLS (partial):

- `ssl: verify-full` against the plain container is refused; `ssl: insecure` connects and runs the query.
  TLS is not silently skipped or downgraded.
- Not done: bad certificate and wrong hostname. The test server has no trusted certificate, and the
  v0.1 config has no CA option to trust a test certificate.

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
