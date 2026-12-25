# Security Design

Status: v0.1.0. This document explains each layer, its assurance level and its limits.
The threats are listed in [threat-model.md](threat-model.md); this file says how each one is
handled and what was verified.

## 1. Principles

- **Layered defence.** No single bug should give data modification, uncontrolled exfiltration or
  denial of service.
- **Default deny.** Anything not explicitly allowed is rejected.
- **Fail closed.** Any internal error, audit failure or mismatch becomes a refusal, never an
  unchecked query.
- **One source of truth.** The compiled policy object feeds the validator allowlists, the masking
  rules, the tool listings and the generated database grants. Nothing is duplicated by hand.
- **Original SQL only.** The validated SQL text is executed unchanged. There is no rewriting,
  normalisation or deparsing.
- **Honest assurance.** A rule enforced by the database role (L0) is stronger than a rule enforced
  only by the server (L1 to L4). Both are documented and tested for what they are.

## 2. Layers and assurance levels

### L0: Database role (primary boundary where it can express the rule)

`pg-guard-mcp generate-grants` writes the SQL from the compiled policy. The operator reviews and
runs it. The script:

- creates the role with `LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
  NOBYPASSRLS CONNECTION LIMIT <maxConcurrent>`;
- sets role defaults: `default_transaction_read_only = on`, `statement_timeout`,
  `lock_timeout`, `idle_in_transaction_session_timeout` (from `requestDeadlineMs`), `work_mem =
  16MB`, `temp_file_limit = 64MB`, `search_path = pg_catalog, <defaultSchema>, pg_temp`;
- revokes all on the database and on every allowed schema, grants `CONNECT` and `USAGE`, and
  grants **column-level** `SELECT` only on allowed and masked columns (denied columns are never
  granted);
- does not set a password (use `database.passwordEnv`, `database.passwordFile` or the
  `PGPASSWORD` environment variable);
- documents two optional hardening steps that affect all roles (`REVOKE TEMPORARY, CONNECT ON
  DATABASE ... FROM PUBLIC`) and the view risk (views run with the owner's rights unless created
  `WITH (security_invoker = true)`; use a low-privilege owner, `security_barrier` where row
  filtering matters, and `FORCE ROW LEVEL SECURITY` for multi-tenant data).

**Can guarantee:** no writes, only allowed columns readable, connection and time limits,
`search_path` order.

**Cannot guarantee:** functions executable by PUBLIC (many `pg_catalog` functions), catalog reads
(every role can read `pg_catalog` and `information_schema`), whole-row tricks, or protection of
masked columns (they must be `SELECT`-granted to be displayed).

### L1: Static SQL validation

`src/sql/validator/` uses `libpg-query` 18.3.0 (the real PostgreSQL parser compiled to WASM) and a
default-deny walk of the AST. Before parsing: empty text, length > `maxQueryChars`, NUL bytes and
malformed Unicode are rejected.

- **Default deny on node types and fields.** Each allowed node type has an explicit field
  allowlist. An unexpected field (for example `intoClause`, `lockingClause` or a field from a newer
  PostgreSQL) is a rejection (`UNKNOWN_NODE`).
- **One plain `SELECT`.** No `INTO`, no locking clauses, no other statement type. `WITH` bodies
  must be validated `SELECT`s; recursive CTEs are rejected.
- **No `*` and no `t.*`.**
- **Relation resolution.** Unqualified names resolve only against `defaultSchema`; qualified names
  resolve exactly. Every relation must be in the policy. `pg_catalog`, `information_schema` and
  `pg_temp` are never allowed relations. CTE names are resolved before real tables in the same
  query.
- **Column resolution.** Every referenced column must be an allowed column of an allowed relation.
  System columns (`ctid`, `xmin`, `xmax`, `cmin`, `cmax`, `tableoid`) are denied.
- **Whole-row references** (`t`, `t::text`, `row_to_json(t)`, `(t).col`, `NULL::customers`,
  `ROW(...)`) are rejected.
- **Type allowlist:** `int2`, `int4`, `int8`, `smallint`, `integer`, `bigint`, `numeric`,
  `decimal`, `text`, `varchar`, `boolean`, `bool`, `date`, `time`, `timetz`, `timestamp`,
  `timestamptz`, `interval`, `uuid`, `json`, `jsonb`. No `reg*`, composite, row, array or `xml`
  types.
- **Function allowlist:** exact names, resolved to `pg_catalog` only. The 72 built-in names are in
  [function-allowlist.md](function-allowlist.md). Excluded by rule: every `pg_*`, `lo_*`,
  `dblink*`, `txid_*`, `xpath*`, `*_to_xml*`, `query_to_xml`, `cursor_to_xml`, `ts_stat`,
  `set_config`, `current_setting`, `nextval`/`setval`/`currval`, sleeping, advisory locks, memory
  and CPU amplifiers (`repeat`, `lpad`, `rpad`, `space`, `array_fill`, `generate_series`,
  `generate_subscripts`), regular-expression functions and all user-defined functions. No
  set-returning functions in `FROM`; no variadic calls; no `count(*)`.
- **Operator allowlist:** `=`, `<>`, `!=`, `<`, `<=`, `>`, `>=`, `+`, `-`, `*`, `/`, `%`, `||`,
  `LIKE`/`ILIKE` operators, JSON read operators (`->`, `->>`, `#>`, `#>>`, `?`, `?|`, `?&`, `@>`,
  `<@`). Schema-qualified operators are rejected.
- **Complexity limits:** AST depth 32, 2000 nodes, 8 joins, 4 levels of subquery nesting, 100
  items in an `IN` list, 100 array elements, 100 `VALUES` rows of at most 100 columns.
- **Masked and denied columns:**
  - `denied`: any reference anywhere is rejected (`COLUMN_DENIED`).
  - `masked`: allowed only as a plain direct select item, optionally with an output alias.
    It cannot be used in `WHERE`, `JOIN` conditions, `GROUP BY`, `HAVING`, `ORDER BY`, window
    clauses, function arguments, expressions, `CASE`, casts, `DISTINCT`, `NATURAL JOIN` or `JOIN
    ... USING`, or through positional/alias references that resolve to it. A masked column cannot
    pass through a subquery, a CTE, a derived table or a set operation. In `GROUP BY`, a bare name
    is an output alias only when no visible input column has that name (PostgreSQL gives input
    columns priority).
- **Output prediction.** The validator predicts each output column's name (PostgreSQL
  `FigureColname` rules for allowed expressions), masking flag and, for plain table columns, the
  base origin. Origins are kept through derived tables, CTEs and `LATERAL` subqueries, because
  PostgreSQL reports the base column there. This prediction feeds the L3 check.
- **Fingerprint:** SHA-256 over the canonical AST JSON with locations removed and literals
  replaced by placeholders.
- **Messages** never echo the SQL, identifiers from the database or internals.

**Can guarantee:** the rules above for every statement that reaches the database through the
server. This is the boundary for dangerous functions, catalogs, masked columns and whole-row
references, which L0 cannot stop.

**Cannot guarantee:** intent, or that a policy is well chosen. It also depends on the parser
matching the server: the parser is PG 18; servers 16 to 18 are accepted and a newer server is
refused at startup.

### L2: Execution

`src/db/executor.ts` and `src/db/pg-session.ts`:

- one new `pg.Client` per request (no pool, no reuse); `application_name = pg-guard-mcp`;
- TLS with `verify-full` semantics by default; `insecure` must be set explicitly and prints a
  startup warning;
- `BEGIN READ ONLY`, then fixed `SET LOCAL search_path`, `statement_timeout`, `lock_timeout`,
  `idle_in_transaction_session_timeout` — all built from the compiled policy, never from user
  input;
- `pg-cursor` uses the extended protocol: the server accepts one statement per `Parse` message, so
  a stacked statement is rejected by the database even if the validator is bypassed;
- raw text rows (type parsers disabled) in array row mode; the driver never parses JSON cells;
- fetch at most `maxRows + 1` rows; row `maxRows + 1` sets `truncated: true`;
- a counting stream wraps the socket. When received bytes exceed `maxBytes` plus a fixed overhead
  (about 1 KB), the socket is destroyed and the request fails with `RESULT_TOO_LARGE`;
- a Node wall-clock deadline (`requestDeadlineMs`) covers connect and fetch; on expiry the socket
  is destroyed and the outcome is `QUERY_TIMEOUT`. `statement_timeout` alone does not bound a
  cursor fetched in batches;
- always `ROLLBACK`, then close or destroy the socket in every state;
- database errors are mapped by SQLSTATE class to safe codes. Error text (which can echo data
  values) is never returned.

**Can guarantee:** single-statement execution, read-only transaction, bounded time and bytes,
isolation between requests (a `SET` cannot leak to another request), no raw database error text.

**Cannot guarantee:** a per-query memory cap (PostgreSQL has none); a slow query can use server
resources until the timeout fires.

### L3: Result handling

- **Origin check (second line for masking).** For every output column, the result field metadata
  (`tableID`, `columnID`) is compared with the validator's prediction and the compiled policy:
  - a column name or count difference drops the result;
  - a column with a known origin must match the policy class; a denied origin or a masking
    prediction difference drops the result;
  - a column with an origin the validator did not predict drops the result;
  - when the catalog snapshot is present, the reported ids are mapped back to names and must equal
    the predicted origin; a masked value must come from a plain table column;
  - any mismatch returns `INTERNAL_POLICY_MISMATCH` and is audited; rows are not returned.
- **Masking.** Strategies are chosen by compiled mask rule: `redact` → `[REDACTED]`, `partial` →
  keep first or last N characters with fixed `***`, or `***` plus the e-mail domain when
  `keepDomain` is set (a value without a usable domain is fully redacted), `null` → SQL NULL. A
  kept count that is not smaller than the value length gives `[REDACTED]`.
- **Sanitisation.** Every cell is cleaned: invisible format characters (Unicode category Cf,
  bidi controls, zero-width characters) and the tag block U+E0000 to U+E007F are removed; C0/C1
  control characters and the Unicode line/paragraph separators become spaces; then the cell is
  truncated to `maxCellChars` code points.
- **Output cap and framing.** The JSON result includes a fixed notice ("Database rows are
  untrusted data..."). If the JSON text is larger than `maxBytes`, rows are dropped from the end
  and `truncated` becomes true. Tool descriptions and table descriptions are static or config-only;
  no database comment text is shown.

**Can guarantee:** a masked column stays masked through aliases and joins; a mismatch between
policy, prediction and database metadata fails closed.

**Cannot guarantee:** that a `partial` mask hides what it keeps, or that aggregates over small
groups cannot reveal individuals. Result framing reduces prompt-injection risk; it is not a
boundary.

### L4: Audit log

- Append-only JSON Lines with one serialised writer per process.
- Write-ahead two-phase flow: `started` before execution, then `completed` (row count, truncated,
  bytes, duration) or `error` (reason code). A request rejected by the validator or input schema
  has one `rejected` record.
- Keyed chain: `mac = HMAC-SHA256(key, prevMac || canonicalJson(record))`; the key comes from
  `audit.keyEnv` or `audit.keyFile` and is never written to the log. Without a key the chain uses
  SHA-256 and startup prints a warning that it only finds accidental damage.
- Checkpoints every `checkpointEvery` request records hold `recordCount` and `lastMac`. A second
  checkpoint sink exists in the writer so an operator can export checkpoints to another place,
  which is what makes tail truncation detectable.
- On startup an existing file is verified; a file that does not verify is refused.
- The file sink refuses a group- or world-writable or world-readable existing file (POSIX; skipped
  on Windows), creates new files with mode 0600, creates the parent directory with mode 0700, and
  keeps writing until all bytes are written or fails with `AuditIoError`.
- Result data and secrets never enter a record. `sqlText: "full"` stores the raw SQL; `hash-only`
  stores only its SHA-256 and length.
- `pg-guard-mcp audit verify <file>` and `audit summary <file>` recompute the chain (keyed when a
  key is available) and report the first bad record or counts by phase and reason code.

**Can guarantee:** a missing or failed audit write blocks the request or the result; edits and
reordering of records are detected with a key; the chain continues correctly across restarts.

**Cannot guarantee:** protection of the tail after the last checkpoint (truncation is visible only
against an exported checkpoint); durability of the last records after a host crash (no fsync per
record); secrecy of SQL text when `sqlText` is `full` (the file mode check helps, and
`hash-only` avoids storing SQL text in the audit file).

### L5: Transport and process

- stdio only. stdout is reserved for the protocol; all diagnostics go to stderr.
- Server diagnostics are pino JSON lines on stderr with service `pg-guard-mcp`, ISO time and
  redaction of secret field names (`password`, `secret`, `token`, `auditKey`, `key`,
  `authorization`, `connectionString`, top level and one level deep). Every rejection logs
  `traceId`, `tool` and `reasonCode`; SQL text, arguments, result rows and database error text are
  never logged. Each log call is wrapped and Node streams get an `error` listener, so a failing
  stream, a throwing write or a late stream error cannot crash the server. If stderr breaks, later
  log lines are lost.
- Strict Zod input and output schemas for the three tools; unknown properties are rejected.
- Tool descriptions and titles are static text. Annotations are hints for the client, never a
  security control.
- `server/discover` is answered by the SDK; `tools/list` order is deterministic (`list_tables`,
  `describe_table`, `query`), with cache hint `ttlMs: 60000`, `cacheScope: "private"`.
- Requests rejected by the SDK input schema are recorded by a `tools/call` middleware as one
  `rejected` record with reason code `INVALID_INPUT`. The SDK seam (`server.server.use`) is
  experimental in SDK 2.6.0; a test pins it.
- Unhandled exceptions and rejections terminate the process (fail closed); SIGINT/SIGTERM close
  the server and the audit writer.
- One process per MCP client: concurrency limit, queue and audit chain are per process.

**Can guarantee:** strict inputs, no protocol output on stdout from diagnostics, fail-closed exit
on unexpected errors.

**Cannot guarantee:** cross-process rate limiting or shared state (v0.2 with HTTP transport).

## 3. Threat handling summary

See [threat-model.md](threat-model.md) for the full table. In short:

| Threat | Stopped by | Assurance |
| --- | --- | --- |
| T1 data modification | L0 grants, L1 `NOT_SELECT`, L2 read-only transaction | L0-provable |
| T2 stacked-statement escape | L1 one statement, L2 extended protocol | L1-dependent (L0 limits damage) |
| T3 session-state leakage | L2 new connection per request, `SET LOCAL` only | Enforced by L2 |
| T4 forbidden relations/columns | L0 for tables/columns; L1 for catalogs, system columns, `search_path` | Mixed |
| T5 dangerous or SQL-executing functions | L1 function allowlist and `pg_catalog` resolution; startup `pg_proc` check | L1-dependent |
| T6 resource exhaustion | L0 role limits, L1 complexity limits, L2 timeouts/deadline/byte counter/row cap | Mixed |
| T7 sensitive data disclosure | L1 masked-column rules, L3 masking and origin check | L1-dependent |
| T8 prompt injection in data | L3 framing and sanitisation, static tool text, small output | Mitigation only |
| T10 credential leakage | env/file secrets only, no secret in errors or audit, mode checks | Design |
| T11 repudiation and log tampering | L4 write-ahead keyed chain, checkpoints, fail closed | Design (with limits above) |
| T12 supply chain | lockfile, exact pins for `pg`/`libpg-query`/SDK, npm provenance, CI gates | Process |

## 4. Fail-closed behavior

| Situation | Result |
| --- | --- |
| Invalid or missing config, bad mode, unknown key, empty policy | Refuse to start, exit 1 |
| Self-check failure (role, grants, settings, version, TLS, functions) | Refuse to start, exit 1 with report |
| Audit file cannot be opened, fails verification or cannot be written | Refuse to start / `AUDIT_UNAVAILABLE` |
| Validator rejects | `rejected` audit record, safe error with reason code |
| Concurrency slot not free within `requestDeadlineMs` | `SERVER_BUSY` |
| Deadline, byte cap, row cap, database error | Mapped safe code; result never returned |
| Origin mismatch or unexpected column | Result dropped, `INTERNAL_POLICY_MISMATCH` |
| Unhandled error or rejection in the process | Process exits with code 1 |
| `describe_table` for a table outside the policy | `rejected` audit record, `SCHEMA_NOT_ALLOWED` or `TABLE_NOT_ALLOWED` |

## 5. Secrets

- Database password: `database.passwordEnv` or `database.passwordFile` (not both). Secrets are
  resolved at startup and held in memory. Error messages and audit records never include values.
- Audit key: `audit.keyEnv` or `audit.keyFile` (not both). `PG_GUARD_AUDIT_KEY` overrides the
  config for `audit verify` and `audit summary`.
- Config file: must not be group- or world-writable (POSIX). Secret files: must not be
  group- or world-writable or world-readable (POSIX). Checks run on the same open handle that is
  read, and the bytes read are checked against the size limit again.
- Limits: 256 KB config, 4 KB secret file. YAML aliases are bounded (max 10).
- MCP client configs often store `env` values as plain text; a secret file is preferable.
   There is no `${VAR}` interpolation in the config.

## 6. How the claims are verified

| Claim | Test |
| --- | --- |
| Every attack case is rejected with the expected reason code | `tests/unit/sql/catalogue.test.ts` (200 cases), attack YAML in `tests/attacks/` |
| Allowed expressions and subqueries work end to end on real PostgreSQL | `tests/integration/mcp.test.ts` (allowed expression, derived-table and CTE queries) |
| L0-provable cases fail with the validator bypassed and leave the data unchanged | `tests/integration/driver.test.ts`, replay in `pnpm demo` |
| Driver pins hold (extended protocol rejects stacked statements; byte accounting) | `tests/integration/driver.test.ts`, `tests/unit/db/` |
| Search path is pinned in the query session | `tests/unit/db/executor.test.ts`, `tests/integration/hardening.test.ts` |
| Hanging connect is bounded and the socket closes | `tests/unit/db/executor.test.ts`, `tests/unit/db/pg-session.test.ts` |
| Startup self-checks refuse a role or grants that differ from the policy on PostgreSQL 16, 17 and 18 | `tests/integration/self-check.test.ts`, `tests/unit/db/self-check.test.ts` |
| Audit chain detects edits, reordering and truncation with a checkpoint | `tests/unit/audit/`, `tests/attacks/audit/` |
| Memory, sockets, sessions and audit records stay bounded under concurrent load | `tests/integration/load.test.ts` |
| No secret, SQL text or result data appears in logs or audit records | `tests/unit/audit/`, `tests/unit/loader/`, `tests/unit/logging/`, `tests/mcp/server.test.ts`, `tests/integration/stdio.test.ts` |
| Masked columns stay masked; origin mismatch drops the result | `tests/unit/masking/`, `tests/unit/pipeline/`, `tests/integration/mcp.test.ts` |
| SDK input-schema refusals are audited | `tests/mcp/server.test.ts`, `tests/integration/mcp.test.ts` |
| Tool schemas, order, `server/discover`, stdio end to end | `tests/mcp/server.test.ts`, `tests/integration/stdio.test.ts` |
| The demo replays every case against the real database | `pnpm demo` (manual and documented in `docs/verify-log.md`) |

## 7. Limits that remain (v0.1.0)

- The demo and `describe_table` use the policy and metadata snapshot from startup; schema changes
  need a restart.
- POSIX file mode checks are skipped on Windows.
- The audit file has no fsync per record; the last records can be lost on a host crash.
- `sqlText: "full"` keeps SQL literals in the audit log; use `hash-only` to avoid that.
- `partial` masks reveal kept characters; aggregates over small groups remain an inference risk.
- No per-query memory cap in PostgreSQL; work_mem and temp_file_limit are role settings.
- One audit chain per process; no shared state across processes.
- The MCP `tools/call` middleware seam is experimental in SDK 2.6.0.
- Log redaction covers the listed secret field names at the top level and one level deep, not the
  message string; callers must still never pass secrets, SQL text or result rows to the logger.
- The load smoke test (`tests/integration/load.test.ts`) is on PostgreSQL 18 only and uses generous
  memory limits; it catches leaks and unbounded growth, not small regressions or latency changes.
  V6 bad-certificate and wrong-hostname tests are in `tests/integration/tls.test.ts`, the
  parser/server differential is in `tests/integration/differential.test.ts`, and all other M7 gates
  are in place.
