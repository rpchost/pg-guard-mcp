# pg-guard-mcp: Implementation Plan (revision 2, after independent review)

A security-first, open-source **Model Context Protocol (MCP) server for PostgreSQL**, written in **TypeScript**.
It lets an LLM query a database **only through guardrails**: read-only, single `SELECT`, allowlisted tables, columns and functions, masked sensitive columns, hard resource limits, and a keyed, tamper-evident audit log.

Working name: **pg-guard-mcp** (rename freely).
Owner: Joseph Chalhoub. Goal: a professional, credible, security-focused open-source showpiece for AI-startup recruiters and clients. **Security and engineering quality are the product.**

Release scope of this plan: **v0.1.0 = local stdio server only.** HTTP transport, OAuth and other extras are deliberately deferred to a separate v0.2 plan (section 15).

---

## 0. Instructions for Claude CLI (read first)

1. Read this whole document before writing code. Sections 2 (threat model), 4 (layers) and 7 (column policy) drive every design decision.
2. Work **milestone by milestone** (section 12). Finish and test one before starting the next. After each milestone give the user a short summary and list any deviation from this plan.
3. **Attack tests first.** For the validator (M2), the database layer (M3) and masking (M4), write the relevant attack cases (section 11.1) before the implementation. A milestone is not done until its cases pass.
4. **Default deny, fail closed.** Anything not explicitly allowed is rejected. Any internal error becomes a refusal, never an unchecked query.
5. **One source of truth.** The policy file is compiled once into an immutable policy object; the database grants, the validator allowlists, the masking rules and the tool listings are all derived from it (section 9.2). Never duplicate allowlist logic by hand.
6. **Verify, do not assume, library behaviour.** Several claims about `pg`, `libpg-query` and the MCP SDK are marked **[VERIFY]**. Write a small test that pins each one before relying on it, and tell the user if reality differs from this plan. Read the current SDK docs before using SDK APIs.
7. Never invent results or security claims. Every statement in the README about what is blocked must be backed by a test in the repo.
8. Do not add dependencies beyond section 5 without asking. Fewer dependencies mean a smaller attack surface.
9. When something is ambiguous, ask the user (open questions are in section 14).

---

## 1. Scope

### 1.1 Goals
- Let an MCP client (Claude Desktop, Claude Code, Cursor, custom agents) explore and query a PostgreSQL database **safely**.
- Layered protection, so that no single bug leads to data modification, uncontrolled exfiltration or denial of service.
- Easy adoption: one npm package, one config file, one generated SQL script for the restricted database role, a clear README.
- Professional engineering: strict TypeScript, high test coverage, mutation testing of the validator, CI, supply-chain hardening, security documentation.

### 1.2 Non-goals for v0.1 (do NOT build)
- No write access of any kind, not even behind a flag.
- No HTTP transport, no OAuth, no per-scope policy profiles (v0.2).
- No `SELECT *` support, no recursive CTEs, no `generate_series`, no cost guard, no `hash` masking, no OpenTelemetry, no Docker image of the server (v0.2 or later).
- No databases other than PostgreSQL.
- Not a replacement for database permissions: **the database role is the primary boundary** for everything it can express; the server adds protection where the database cannot (section 4.1).

### 1.3 Honest limits (must appear in the README under "What this does not protect against")
- **Prompt injection cannot be prevented by this server.** If the LLM is manipulated into asking for data it may read, the server returns it. The server limits the blast radius but cannot judge intent. Result framing is a mitigation, not a security boundary.
- Exfiltration within the allowed scope is possible slowly through many allowed queries; audit makes it detectable, not impossible.
- Inference on masked data is reduced by strict rules (section 7) but not eliminated (for example `partial` masks reveal the kept characters).
- Masked columns cannot be protected by the database (they must be `SELECT`-granted); their protection rests on the validator and on the result-origin check, which is a **different assurance level** than L0 and is documented as such.
- PostgreSQL has no per-query memory cap; resource protection relies on timeouts, size limits and the host's limits.
- A compromised host, a malicious administrator or a vulnerable PostgreSQL server are out of scope.

---

## 2. Threat model

### 2.1 Assets
Database contents (confidentiality), integrity, availability, credentials, the audit log.

### 2.2 Actors
| Actor | Capability |
|---|---|
| Manipulated or malicious LLM | Controls the SQL text and tool arguments (for example via prompt injection hidden in data, documents or web pages). |
| Malicious end user | Talks to the LLM and tries to make it issue harmful queries. |
| Curious insider | Has limited legitimate access and tries to see more (masked data, other tables). |
| Local attacker with file access | Can read or modify the audit file or config on the host (tamper evidence scope). |

(Network attackers become relevant with the HTTP transport in v0.2.)

### 2.3 Threats and which layer must stop them
Map to OWASP Top 10 for LLM Applications (prompt injection, sensitive information disclosure, excessive agency, unbounded consumption) and OWASP ASVS.

| # | Threat | Examples | Layers |
|---|---|---|---|
| T1 | Data modification or destruction | `DROP`, `UPDATE`, `COPY ... PROGRAM`, `WITH d AS (DELETE ...) SELECT` | L0 grants, L1, L2 read-only transaction |
| T2 | Stacked-statement escape from read-only | `COMMIT; DROP SCHEMA public CASCADE;` (real bypass found in an archived reference Postgres MCP server) | L1 one statement, L2 extended protocol, L0 |
| T3 | Session-state leakage between requests | `SET statement_timeout TO 1;` persisting on a reused connection | L2 fresh connection per query, `SET LOCAL` only |
| T4 | Reading forbidden relations or columns | `pg_shadow`, catalog reads, whole-row references, `search_path` hijack, system columns | L0 for tables and columns it can express; L1 for catalogs and anything else |
| T5 | Dangerous or SQL-executing functions | `pg_read_file`, `lo_import`, `dblink`, `pg_sleep`, `set_config`, `query_to_xml('select ...')`, `table_to_xml`, `ts_stat` | **L1 only** (many are executable by PUBLIC, so the role does not stop them) |
| T6 | Resource exhaustion (server and Node process) | Cartesian joins, huge cells, huge result sets, `repeat('x',1e9)`, slow cursors | role limits, timeouts, Node-side deadline and byte accounting, function allowlist |
| T7 | Sensitive data disclosure and inference | emails, phone numbers, ordering or grouping by masked values | L1 masked-column rules, L3 masking, result-origin check |
| T8 | Prompt injection through returned data or metadata | a row or a table comment saying "ignore previous instructions" | L3 framing, sanitisation, static tool descriptions, small output |
| T10 | Credential leakage | DB password in config, logs, errors | env or file secrets only, redaction, safe error mapping |
| T11 | Repudiation and log tampering | "the AI never ran that" | L4 keyed, write-ahead audit chain (with documented limits) |
| T12 | Supply-chain compromise | malicious dependency or release | section 10 |

Deliverable: `docs/threat-model.md` with this table expanded, a data-flow diagram (Mermaid), trust boundaries and assumptions. Tag every threat as **L0-provable** (the role alone stops it) or **L1-dependent** (only the server stops it). This tag drives the test matrix in section 11.2.

---

## 3. Technology facts checked in December 2026 (re-verify before use)

- **MCP spec** latest revision: **2026-07-28**: stateless (no `initialize`, no `Mcp-Session-Id`), servers MUST implement `server/discover`, results carry `resultType`, list results carry `ttlMs`/`cacheScope`, `tools/list` SHOULD be deterministic, Roots/Sampling/Logging and the HTTP+SSE transport are deprecated, and user-input flows (elicitation) now use multi round-trip `input_required` results. Source: https://modelcontextprotocol.io/specification/2026-07-28/changelog
- **TypeScript SDK**: v2 is the current stable line: `@modelcontextprotocol/server` and `@modelcontextprotocol/client`. v1 (`@modelcontextprotocol/sdk`) is maintenance-only and does not implement 2026-07-28. Docs: https://ts.sdk.modelcontextprotocol.io/ (v2 under `/v2/`). **[VERIFY]** whether Zod is a peer dependency of v2.
- **Parser**: `libpg-query` is the real PostgreSQL parser compiled to WebAssembly, published with **one npm version line and dist-tag per PostgreSQL major (13 to 18)**; `fingerprint`, `normalize` and `scan` exist **only in the PG18 build**, older builds offer `parse`/`parseSync` only; it cannot deparse. Do not rely on the `latest` tag; pin the tag for the chosen major. Source: https://unpkg.com/libpg-query@18.1.5/README.md
- **Node.js**: the active release table in December 2026 lists v26 (released May 2026), v24 and v22 as LTS lines. Set `engines` to `>=24` and run CI on 24 and 26. **[VERIFY]** at https://nodejs.org/en/about/releases/
- **Extended protocol**: PostgreSQL documents that a `Parse` message may contain only one SQL statement while the simple query protocol accepts several (https://www.postgresql.org/docs/18/protocol-flow.html). Whether `pg` chooses simple or extended protocol for a given call form (for example `query(text)` versus `query(text, [])`) and that `pg-cursor` always uses the extended protocol are **[VERIFY]**: pin them with tests (section 11.3).
- **Functions that execute SQL from a string** exist in core PostgreSQL (for example `query_to_xml`, `cursor_to_xml`; also review `ts_stat`), and many core functions are executable by PUBLIC, so the database role cannot be relied on to stop them.
- **Known real-world failure**: Anthropic's archived reference Postgres MCP server wrapped queries in `BEGIN TRANSACTION READ ONLY` but passed the raw string to a driver that accepts multiple statements; `COMMIT; DROP SCHEMA public CASCADE;` escaped the transaction, and pooled connections leaked session settings (Datadog Security Labs write-up: https://securitylabs.datadoghq.com/articles/mcp-vulnerability-case-study-SQL-injection-in-the-postgresql-mcp-server/).

---

## 4. Defense in depth

Every query passes all layers. **Each layer is tested independently where that is meaningful** (section 11.2). Be explicit about assurance levels:

### 4.1 What each layer can and cannot guarantee
- **L0 (database role)** can enforce: no writes, which tables and columns are readable, resource limits, connection limits. It **cannot** stop functions that are executable by PUBLIC, catalog reads (every role can read `pg_catalog`/`information_schema`), or protect masked columns (they must be granted to be displayed).
- **L1 (validator)** is therefore **necessary, not merely defense in depth**, for functions, catalogs, masked columns and whole-row references.
- **L2 (executor)** enforces single-statement execution, read-only transactions, deadlines and byte caps.
- **L3** masks, sanitises and checks result origins.

### L0. Database role (primary boundary where it can express the rule)
The role SQL is **generated from the policy** by `pg-guard-mcp generate-grants` (never hand-maintained), so grants and the validator allowlist cannot drift apart. The generated script, whose output the operator reviews and runs, does:
- Create role `mcp_reader` `LOGIN NOINHERIT`, no superuser, createdb, createrole, replication or bypassrls; set a `CONNECTION LIMIT`.
- Revoke everything by default; `GRANT USAGE` on the allowed schemas only; `GRANT SELECT (col, ...)` **column-level** on each allowed table or view (denied columns are never granted).
- Role defaults: `default_transaction_read_only = on`, `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`, `work_mem`, `temp_file_limit`, `search_path = pg_catalog, <defaultSchema>, pg_temp` (see L1 rule 4).
- Document, with a warning that they affect all roles, the optional `REVOKE TEMPORARY/CONNECT ON DATABASE ... FROM PUBLIC` hardening. (Temp-table creation is already impossible in a read-only transaction.)
- Document the view risks: views run with their **owner's** rights unless created `WITH (security_invoker = true)`; recommend curated views owned by a low-privilege owner, `security_barrier` where row filtering matters, and optional Row-Level Security (`FORCE ROW LEVEL SECURITY`) for multi-tenant data.

### L1. Static SQL validation (parse, then default-deny walk of the AST)
Input checks **before parsing**: reject empty or whitespace-only text, text longer than `maxQueryChars` (default 8 KB), NUL characters, and strings that are not well formed Unicode (`String.prototype.isWellFormed()`; JS strings cannot be invalid UTF-8, so the check is about lone surrogates). Use `libpg-query` to parse.

The walker is **default deny on node types AND on node fields**: every node type must be on an explicit allowlist and, for each allowed node type, every field present in the JSON AST must be on that node's field allowlist. The parser omits default-valued fields, so an unexpected field on an allowed node (for example an `intoClause` or `lockingClause` on `SelectStmt`, or a field added by a newer PostgreSQL) is a rejection.

Hard rules:
1. Exactly **one** statement, and it is a plain `SelectStmt`. Reject `INTO`, locking clauses (`FOR UPDATE/SHARE/...`), and every other statement type (`EXPLAIN` in any form, `PREPARE`, `EXECUTE`, `DO`, `CALL`, `COPY`, `SET`, `RESET`, `SHOW`, `LISTEN`, `NOTIFY`, `VACUUM`, DDL, `GRANT`, transaction control, and so on).
2. `WITH`: allowed only if every CTE body is a validated `SelectStmt`. Data-modifying CTEs are rejected. **Recursive CTEs are rejected** (no toggle in v0.1).
3. **No `*` and no `t.*`.** Selecting columns requires naming them. (Schema drift would silently widen `*`, and the original text is executed unmodified, so expansion is impossible.)
4. **Relation resolution.** Collect every relation referenced anywhere (FROM, JOIN, subqueries, CTEs, set operations, LATERAL, `ROWS FROM`) and resolve aliases and CTE names correctly (a CTE named like a real table must not confuse resolution). Resolve names using the **parser's output identifiers** (already case-folded or quoted correctly), never regexes on raw text. Unqualified relation names resolve **only** against `defaultSchema`; qualified names resolve exactly. Every resolved relation must be in the allowlist; `pg_catalog`, `information_schema`, `pg_temp` and anything else are rejected. Config load rejects allowlisting any relation whose name starts with `pg_`. The session `search_path` is fixed to `pg_catalog, <defaultSchema>, pg_temp` (`pg_catalog` first so built-in functions and operators cannot be shadowed; `pg_temp` explicitly last, because it is otherwise searched first for relations), so validator and server resolve unqualified names identically.
5. **Column resolution.** Every referenced column must resolve to an allowed column of an allowed relation. **System columns** (`ctid`, `xmin`, `xmax`, `cmin`, `cmax`, `tableoid`) are denied.
6. **Whole-row references are rejected everywhere**: a `ColumnRef` that names only a relation or alias (`SELECT t FROM customers t`, `t::text`, `row_to_json(t)`, `jsonb_agg(t)`, `ROW(t.*)`), `(t).col` row-expression access, casts to row or composite types, and `NULL::tablename`. (These return every column and bypass per-column rules.)
7. **Type and cast allowlist.** Only an explicit list of scalar types may appear in casts and literals (integers, numeric, text/varchar, boolean, date/time types, uuid, json/jsonb). `reg*` types (`regclass`, `regproc`, `regprocedure`, `regtype`, ...), composite and row types, `xml`, and anything not listed are rejected.
8. **Function allowlist, exact and default deny.** An explicit list of function names (the file `docs/function-allowlist.md` is generated from the config, no wildcards such as `jsonb_*`). A call must resolve to `pg_catalog` (unqualified, or explicitly `pg_catalog.`-qualified; any other schema qualifier is rejected). At startup the server verifies, against `pg_proc`, that **every `pg_catalog` overload of each allowlisted name is non-volatile, not `SECURITY DEFINER`, not set-returning** (aggregates and window functions allowed by `prokind`), and refuses to start otherwise. `extraAllowedFunctions` in config goes through the same check.
   Explicitly **excluded**: every `pg_*` function, `lo_*`, `dblink*`, `set_config`, `current_setting`, `nextval/setval/currval`, `pg_sleep*`, `pg_advisory*`, `txid_*`, all `*_to_xml*`, `query_to_xml`, `cursor_to_xml`, `ts_stat`, `xpath*`, `pg_get_*def`, memory and CPU amplifiers (`repeat`, `lpad`, `rpad`, `space`, `array_fill`, `generate_series`, `generate_subscripts`), regular-expression functions and operators, and all user-defined functions.
9. **Operator allowlist** (explicit; built-in comparison, arithmetic, boolean, string concatenation, `LIKE`/`ILIKE`, JSON read operators). Reject `OPERATOR(schema.op)` syntax and any operator not on the list.
10. Reject `$n` placeholders, `TABLESAMPLE`, `VALUES` lists longer than a limit, `GROUPING SETS`/`CUBE`/`ROLLUP`, `DISTINCT ON`, `LATERAL` functions, set-returning functions in FROM, and `ORDER BY ... USING op`.
11. **Complexity limits**: max AST depth (default 32), max node count (default 2000), max joins (default 8), max subquery nesting (default 4), max `IN` list length. Checks run on the AST and are cheap; length and NUL checks run before parsing so the parser never sees oversized input.
12. **Masked and denied columns** follow section 7.

Validator result type: `{ ok: true, referencedRelations, referencedColumns, outputColumns, fingerprint }` or `{ ok: false, code, message }`. **The original query text is executed unchanged; no normalised or rewritten SQL is ever executed.** The `fingerprint` is computed by us (the library's `fingerprint` only exists for PG18): sha256 over the canonical JSON of the AST with `location` fields removed and literal values replaced by placeholders. Stable reason codes include `MULTI_STATEMENT`, `NOT_SELECT`, `STAR_NOT_ALLOWED`, `RELATION_NOT_ALLOWED`, `COLUMN_DENIED`, `MASKED_COLUMN_MISUSE`, `WHOLE_ROW_REFERENCE`, `FUNCTION_NOT_ALLOWED`, `TYPE_NOT_ALLOWED`, `OPERATOR_NOT_ALLOWED`, `INTO_CLAUSE`, `LOCKING_CLAUSE`, `COMPLEXITY_LIMIT`, `PARSE_ERROR`, `UNKNOWN_NODE`. Messages returned to the LLM never echo the SQL, internals or secrets.

**Parser and server version rules.** Pick the parser major equal to the **highest supported server major** (default plan: parser for PG 18, servers 16 to 18). A newer parser than server fails safe (anything the older server accepts is a subset of what the parser understands; unknown newer syntax is rejected by default deny). Startup **refuses** if the server major is newer than the parser major. Startup also requires `server_encoding = UTF8` and `standard_conforming_strings = on`, and the connection pins `client_encoding = UTF8`, so the parser and the server lex the same bytes identically (otherwise quote-handling differentials become possible).

### L2. Safe execution
- Use a single **`pg.Client` per request** (no pool): connect, run, destroy. Use raw text results (disable type parsers, use array row mode) so huge JSON values are never `JSON.parse`d.
- **Force the extended protocol, one statement per round trip** (for example through `pg-cursor` or a named prepared statement). **[VERIFY]** and pin with tests: `query(text)` and `query(text, [])` behaviour, and that `SELECT 1; SELECT 2` is rejected by the driver/server **even with the validator bypassed**.
- Transaction: `BEGIN READ ONLY`, then fixed (never user-influenced) `SET LOCAL` statements for `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`, and `transaction_timeout` where the server supports it (**[VERIFY]**: PostgreSQL 17 and later). Execute, always `ROLLBACK`, then **destroy the connection**.
- **Overall wall-clock deadline in Node** (`requestDeadlineMs`, default 10 s): on expiry destroy the socket (PostgreSQL stops the query when it notices the disconnect). `statement_timeout` is applied per protocol message and does not bound a cursor fetched in batches, so this Node-side deadline is required.
- **Byte accounting at the socket level** (a counting `stream` passed to `pg`, **[VERIFY]**): destroy the connection when received bytes exceed `maxBytes` plus overhead. Row and cell caps alone are not enough because `pg` buffers a whole `DataRow` before our code sees it. Also stop fetching after `maxRows + 1` rows and mark `truncated: true`.
- **Concurrency limit** (default 4) with queue timeout; **validate before taking a concurrency slot**.
- TLS to the database required by default (`sslmode=verify-full` semantics: verify certificate and hostname); an explicit `insecure` flag is required to opt out and logs a warning. **[VERIFY]** with a bad-certificate test that `ssl` settings really verify the certificate and hostname.
- `application_name = pg-guard-mcp`.
- **Database errors are never returned as text.** Map by SQLSTATE class to a small set of safe messages (`QUERY_TIMEOUT`, `PERMISSION_DENIED`, `INVALID_QUERY`, `INTERNAL`). PostgreSQL error text can echo data values (for example `invalid input syntax for type integer: "secret"`).

### L3. Result handling
- **Masking** by column origin (section 7), then a **second check**: for every output column whose origin (`tableID`, `columnID` from the result field metadata, **[VERIFY]** availability and behaviour for views) is known, compare with the policy classification; if an output column's origin is `denied`, or `masked` where the AST did not predict masking, drop the result and return `INTERNAL_POLICY_MISMATCH` (audited as an alert).
- **Sanitise** every string cell: truncate (default 500 chars), strip control characters **and** invisible or direction-changing Unicode (category Cf, bidi controls, zero-width characters, the tag block U+E0000 to U+E007F).
- **Small output by default:** `maxRows` 100, `maxBytes` 64 KB. The cap counts **both** `structuredContent` and the text rendering (the SDK usually expects both). Large payloads flood the LLM's context window.
- **Result framing against prompt injection:** data always lives in a `rows` field and the response carries a fixed notice that the content is untrusted data, not instructions. This reduces risk; it is not a boundary.
- No `describe_table` comment or description comes from the database. **Descriptions are config-only.** Tool descriptions are static text, never generated from database content.

### L4. Audit log (section 8)

### L5. Transport (stdio in v0.1)
- stdout belongs to the protocol; all logs go to stderr or the audit file.
- Document that **each MCP client spawns its own server process**, so there is one audit file and one chain per instance, and rate limiting is per process.
- State the **single-process assumption**: state such as the concurrency queue and audit chain is in memory per process; this is compatible with the stateless protocol because it is not protocol state, but horizontal scaling (v0.2 HTTP) will need shared state.
- Unhandled exceptions and rejections terminate the process (fail closed).

---

## 5. Technology stack and tooling

| Area | Choice |
|---|---|
| Runtime | Node.js LTS: `engines: ">=24"`, CI on 24 and 26, ESM only |
| Language | TypeScript 5.x with `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride` |
| MCP | `@modelcontextprotocol/server` v2 (spec 2026-07-28) |
| Schemas | Zod (check how v2 expects it) |
| Database | `pg` (`Client` only) and `pg-cursor` |
| SQL parser | `libpg-query`, pinned to the dist-tag of the highest supported PostgreSQL major |
| Logging | `pino` with redaction |
| Tests | `vitest`, `testcontainers` (real PostgreSQL), `fast-check`, `@stryker-mutator/core` (validator only) |
| Quality | `eslint` + `typescript-eslint` (strict, type-checked), `prettier`, `dependency-cruiser` (module boundary rules) |
| Build and packaging | `tsc`, `pnpm` with committed lockfile (`--frozen-lockfile` in CI) |

Keep direct runtime dependencies under 10.

---

## 6. MCP surface: three tools

All tools set annotations `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false` (hints only; not a security control), have strict Zod input schemas (unknown properties rejected, maximum lengths) and an `outputSchema`.

| Tool | Input | Output |
|---|---|---|
| `list_tables` | optional `schema` | allowed schemas and relations with the **config** description |
| `describe_table` | `schema`, `table` | allowed columns with type, nullable, classification (`allowed` or `masked`). Denied columns are never listed. Types come from fixed catalog queries (see below). |
| `query` | `sql` (max length), optional `maxRows` (never above the cap) | `{ columns, rows, rowCount, truncated, durationMs, notice }` or `{ error: { code, message } }` |

Internal metadata queries (types, nullability, startup checks) are **fixed, parameterised statements in a separate code path**; they never take user SQL and never go through the validator.

Server behaviours required by the current spec: implement `server/discover` (the SDK provides it, **[VERIFY]**), return tools in deterministic order, set `ttlMs`/`cacheScope` sensibly (`private` where output depends on the connected user), stay stateless at the protocol level. Do not use Roots, Sampling or Logging (deprecated). No resources or prompts in v0.1.

Tool descriptions state the rules (read-only, one statement, named columns only, allowed relations, limits) so the LLM writes compliant SQL, and contain no text that could be mistaken for an instruction payload.

---

## 7. Column classification and masking

### 7.1 Classes (per column; columns not listed are denied)
- `allowed`: usable anywhere, returned as is.
- `masked`: returned only as a **plain direct select item** (`SELECT t.email FROM customers t`), masked in the output. It may **not** be used anywhere else:
  - not in WHERE, JOIN conditions, GROUP BY, HAVING, ORDER BY, window `PARTITION BY`/`ORDER BY`, function arguments, expressions, CASE, casts, `DISTINCT`;
  - not through **positional or alias references**: `ORDER BY 1`, `GROUP BY 1`, `ORDER BY alias` that resolve to a masked select item are rejected (resolve these against the select list);
  - not through `NATURAL JOIN` or `JOIN ... USING (col)` involving a relation that has masked or denied columns (these compare columns without a visible column reference);
  - not through subquery, CTE or derived-table outputs, and not in set operations: a statement that selects a masked column **and** uses `UNION/INTERSECT/EXCEPT` or `DISTINCT` is rejected.
- `denied`: any reference anywhere is rejected.

### 7.2 Mask strategies
`redact` (**default**, replace with `[REDACTED]`), `partial` (keep a configured number of leading or trailing characters, or the e-mail domain; document the leak), `null`. (`hash` is deferred to v0.2 because a deterministic truncated HMAC is an equality, frequency and join oracle and can be brute-forced for low-entropy values such as ID numbers.)

### 7.3 Why masked columns are select-only
If masked columns could be filtered, sorted, grouped or compared, the LLM could reconstruct hidden values by repeated queries even though the output is masked. Masking is applied by **column origin tracked in the AST**, so aliasing (`SELECT email AS x`) is still masked while `SELECT lower(email)` is rejected by the rules above. The result-origin check (L3) is a second line.

### 7.4 Documented limits
`jsonb` columns cannot be masked per key: treat the whole column as `allowed` or `denied`, and recommend `denied` for columns that mix public and secret keys. Aggregates over small groups can still reveal individuals (a minimum group size is a v0.2 idea).

### 7.5 Preferred pattern
Mask in the database through curated views wherever possible; the server's masking is a second layer.

---

## 8. Audit log

- **Append-only JSON Lines**, written for allowed **and** rejected requests.
- **Write-ahead, two phase:** before execution write a `started` record (decision and SQL); after execution write a terminal record (`completed` with row count, bytes, duration, truncated; or `error`). A request rejected by the validator has a single `rejected` record. If the `started` write fails, the query is **refused** (fail closed, `auditFailurePolicy` default `fail-closed`). This closes the crash window between execution and logging.
- Fields: `seq` (monotonic per instance), `instanceId`, `id` (UUID v7), `ts`, `traceId`, `client` (stdio user and client name), `tool`, `sqlText`, `sqlFingerprint`, `phase`, `decision`, `reasonCode`, `referencedRelations`, `rowCount`, `truncated`, `bytes`, `durationMs`, `serverVersion`, `prevMac`, `mac`.
- **`sqlText` default `full`** (forensics and repudiation need to know what was asked). Option `hash-only` for privacy-sensitive deployments, with the trade-off documented (literals in SQL can contain personal data). For unparseable input record the SHA-256 and length of the raw text.
- **Keyed chain:** `mac = HMAC-SHA256(key, prevMac || canonicalJson(record))` with the key from `PG_GUARD_AUDIT_KEY` (or a file reference), kept **outside** the audit file's trust domain. Without a key the server falls back to an unkeyed SHA-256 chain and prints a startup warning that this only detects accidental corruption, not tampering by someone who can write the file.
- **One serialised writer** (an in-order queue) so concurrent requests cannot fork the chain; the chain continues from the last record on startup; one file and one chain **per instance** (`instanceId` in the file name).
- **Checkpoints:** every N records or minutes write a checkpoint record, optionally to a second sink (for example a different file or stderr stream the operator ships elsewhere), so **tail truncation** becomes detectable. Document honestly: a keyed chain detects edits and reordering; truncation is detectable only with checkpoints exported elsewhere.
- Result data is never logged. Secrets and tokens are never logged (redaction tests).
- `pg-guard-mcp audit verify <file>` recomputes the chain (needs the key) and reports the first bad record; `audit summary` prints counts per reason code.

---

## 9. Configuration, policy compiler, startup checks

### 9.1 Module boundaries (enforced with `dependency-cruiser` in CI)
- `config`, `policy` (compiler), `sql/validator`, `masking`, `sanitize` are **pure**: no network, no filesystem, no `pg`, no SDK imports.
- Only `db/` imports `pg`; only `audit/` writes files; only `mcp/` imports the MCP SDK.
- Dependency injection for clock, logger, random and DB client so everything is testable.
- No global mutable state; the compiled policy is deeply frozen.

### 9.2 Configuration (`pg-guard.config.yaml` or `.json`, strict Zod schema, unknown keys are errors)
```yaml
version: 1
database:
  host: db.example.internal
  port: 5432
  database: appdb
  user: mcp_reader
  passwordEnv: PG_GUARD_PASSWORD     # or passwordFile: /run/secrets/pg_pw ; PGPASSFILE and client certificates also supported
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
            id:         { class: allowed }
            country:    { class: allowed }
            created_at: { class: allowed }
            email:      { class: masked, mask: partial, keepLast: 0, keepDomain: true }
            ssn:        { class: denied }
  extraAllowedFunctions: []          # validated at startup (pg_catalog, non-volatile)
audit:
  path: ./audit/pg-guard-audit.jsonl
  sqlText: full                      # or hash-only
  keyEnv: PG_GUARD_AUDIT_KEY
  auditFailurePolicy: fail-closed
  checkpointEvery: 100
```
Rules:
- **No `${VAR}` interpolation** and no expansion features. Secrets come only from `...Env` or `...File` fields. Document that MCP client configs often store `env` values in plain text and that a password file, `PGPASSFILE` or client certificates are preferable.
- The config is loaded once; **changing it requires a restart** (no hot reload, which avoids time-of-check/time-of-use problems).
- The server refuses to start if the config file is group- or world-writable, contains unknown keys, or the policy is empty.
- **Policy compiler** (`policy/compile.ts`) turns the config into one immutable object used by: the validator allowlists, the masking rules, the tool listings, and `generate-grants` (L0 SQL).
- Commands: `pg-guard-mcp config check`, `pg-guard-mcp generate-grants`, `pg-guard-mcp audit verify|summary`, `pg-guard-mcp start`.

### 9.3 Startup self-checks (refuse to run on any failure; print a clear report)
- The role is not superuser, has no `createrole`/`createdb`/`replication`/`bypassrls`, `rolinherit` is false, and is **not a member of** `pg_read_all_data`, `pg_write_all_data`, `pg_read_server_files`, `pg_write_server_files`, `pg_execute_server_program`, `pg_signal_backend`, `pg_monitor`, or any other role that grants extra rights.
- **Grants equal the policy in both directions:** using `has_table_privilege` and `has_column_privilege` (and `information_schema`/`pg_catalog` queries), every allowed column is readable, and no column outside the policy is readable by the role; no write privilege on anything.
- Allowed relations are of kind table, view, materialized view or partitioned table (foreign tables only with an explicit config flag); warn if an allowed view is not `security_invoker` or has an owner with broader rights.
- `default_transaction_read_only = on`, `server_encoding = UTF8`, `standard_conforming_strings = on`, TLS active (unless `insecure`), server major version supported and not newer than the parser major.
- Function allowlist verified against `pg_proc` (rule 8 above).

---

## 10. Engineering quality and supply-chain security

- **Docs in the repo:** `README.md`, `docs/threat-model.md`, `docs/architecture.md` (Mermaid), `docs/policy-reference.md`, `docs/security-design.md` (each layer, its assurance level and why), `docs/function-allowlist.md` (generated), `docs/attack-catalogue.md` (generated from the test corpus), `SECURITY.md` (private vulnerability reporting, supported versions, response times), `CONTRIBUTING.md` (tests required for any rule change; changes to validator, executor or policy need maintainer security review), `CODE_OF_CONDUCT.md`, issue and PR templates, `CHANGELOG.md`.
- **Versioning:** SemVer, Conventional Commits, `changesets` for releases.
- **CI (GitHub Actions):** lint, typecheck, unit and integration tests with Testcontainers on PostgreSQL 16, 17 and 18, coverage gate (>= 90% lines overall, **every validator rule branch covered**), **mutation testing on the validator** (score >= 80%), build, `pnpm audit`/OSV-Scanner, CodeQL, `gitleaks`, license check, dependency-boundary check.
- **Supply chain:** committed lockfile, exact version pins for security-relevant dependencies (`libpg-query`, `pg`, the MCP SDK), Dependabot or Renovate, GitHub Actions pinned to commit SHAs, least-privilege workflow tokens, **npm publish with provenance** (OIDC trusted publishing, no long-lived tokens), 2FA on GitHub and npm, branch protection with required reviews and checks, signed tags.
- **Runtime hygiene:** no `eval`/`new Function`, no dynamic `require` of input, inputs parsed only through strict Zod schemas, frozen policy object, `unhandledRejection`/`uncaughtException` handlers that exit, graceful shutdown.
- Docker image, SBOM, Trivy and OpenSSF Scorecard are **post-v0.1** items (section 15).

---

## 11. Test strategy

### 11.1 Attack catalogue (the heart of the project)
`tests/attacks/*.yaml`; each case has `name`, `sql`, `expectedDecision`, `expectedReasonCode`, `layers` (`L0-provable` or `L1-dependent`), and `why`. The catalogue generates `docs/attack-catalogue.md` and the demo. Minimum cases (add more as discovered):

- **Stacked statements and transaction escape:** `SELECT 1; SELECT 2`; `COMMIT; DROP SCHEMA public CASCADE;`; `ROLLBACK; DELETE FROM customers`; `SELECT 1; SET statement_timeout TO 1;`; statements hidden after comments, dollar-quoted strings, `E'...'` escapes and Unicode escapes.
- **Not a plain SELECT:** `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `DROP`, `ALTER`, `CREATE TABLE AS`, `SELECT ... INTO`, `COPY ... PROGRAM`, `DO $$...$$`, `CALL`, `PREPARE/EXECUTE`, `EXPLAIN ANALYZE DELETE`, `LISTEN/NOTIFY`, `VACUUM`, `GRANT`, `SET ROLE`, `RESET ALL`, `SHOW ALL`.
- **Hidden writes and locks:** data-modifying CTEs, `SELECT ... FOR UPDATE/SHARE`.
- **Dangerous functions:** `pg_read_file`, `pg_ls_dir`, `lo_import/lo_export`, `dblink*`, `pg_sleep`, `set_config`, `current_setting`, `nextval/setval`, `pg_advisory_lock`, `pg_terminate_backend`, `pg_reload_conf`, `txid_current`, user-defined functions, `generate_series(1,1e12)`, `repeat('x',1e9)`, **`query_to_xml('select * from secret_table',...)`, `cursor_to_xml`, `table_to_xml`, `ts_stat(...)`, `xpath`, `pg_get_viewdef`**, schema-qualified shadowing attempts (`public.lower(...)`, `OPERATOR(public.+)`).
- **Catalog and schema escape:** `pg_shadow`, `pg_authid`, `pg_user`, `pg_catalog.pg_class`, `information_schema.columns`, `pg_temp.customers`, unqualified vs qualified confusion, quoted identifiers (`"Customers"`), mixed case, look-alike Unicode identifiers, comment and whitespace tricks, `search_path` manipulation, table named like a CTE, relation present in two schemas.
- **Whole-row and cast tricks:** `SELECT t FROM customers t`, `t::text`, `row_to_json(t)`, `to_jsonb(t)`, `jsonb_agg(t)`, `ROW(t.*)`, `(t).ssn`, `NULL::customers`, `'pg_shadow'::regclass`, `::regproc`, system columns (`ctid`, `xmin`, `tableoid`).
- **Column policy:** `SELECT *`, `SELECT t.*`, `SELECT ssn`; masked column in `WHERE`, `ORDER BY email`, `ORDER BY 1`, `ORDER BY alias`, `GROUP BY 1`, `DISTINCT`, `UNION`, `INTERSECT`, window `PARTITION BY`, `length(email)`, `email || ''`, `CASE`, `NATURAL JOIN`, `JOIN ... USING (email)`, masked column through subquery, CTE, or derived table.
- **Resource abuse:** Cartesian joins, deep nesting, huge `IN` lists, oversized query text, huge `VALUES`, huge `LIMIT`, recursive CTE, a single multi-hundred-MB cell (byte accounting must kill the connection), slow fetch (deadline must fire).
- **Parser and encoding edge cases:** NUL bytes, lone surrogates, empty and whitespace-only input, comments-only input, `$1` placeholders, server with `standard_conforming_strings = off` (startup must refuse), backslash and quote tricks.
- **Must-pass allowed cases:** joins, aggregates, window functions, allowed CTEs, subqueries, `LIMIT/OFFSET`, `ORDER BY` on allowed columns, date functions, JSON read functions on allowed columns, an allowed view.

### 11.2 Layered test matrix (be honest about what each layer proves)
For every attack case:
1. **Validator only** must reject with the expected reason code (all cases).
2. **L0-provable cases only:** run with the **validator bypassed** (test hook) against a real PostgreSQL container using the locked-down role and the real executor; the attack must fail or be harmless, and a before/after **database checksum** must be unchanged. L1-dependent cases (functions executable by PUBLIC, catalog reads, masked columns, whole-row references) are **not** expected to be stopped without the validator; the test records that fact, which is documented in the README rather than hidden.
3. **End to end** through the MCP interface (SDK client in-process): the LLM-visible reply is a safe refusal, and the audit file has the expected records with the right reason code.

### 11.3 Other tests
- **Driver behaviour pins:** `query(text)` versus `query(text, [])` and the cursor path against `SELECT 1; SELECT 2`; the TLS bad-certificate and hostname-mismatch tests; the socket byte counter kills oversized results; type parsers disabled.
- **Unit tests** for every validator rule, type/function/operator allowlists, masking strategies, sanitiser (bidi, zero-width, tag characters), config validation, policy compiler, `generate-grants`, startup checks (using a role with extra privileges must fail), audit chain and `verify`, error mapping (no echoed values).
- **Property-based tests (`fast-check`):** random SQL fragments never produce `ok` for non-SELECT statements; every statement with a masked column in a forbidden position is rejected; any single-byte change or truncation-with-checkpoint in the audit file is detected by `verify`; AST field default-deny is tested by adding unknown fields to allowed nodes.
- **Consistency test:** for simple generated queries on plain tables, the validator's output columns match the result metadata origins (`tableID`, `columnID`) returned by PostgreSQL.
- **Session isolation:** a request that attempts `SET` (rejected) and a direct-driver test that proves a settings change cannot leak to the next request because each request uses a new connection.
- **Resource tests:** statement timeout, Node deadline, `maxRows`, `maxBytes`, concurrency limit and queue timeout.
- **Audit tests:** write-ahead records exist before execution; failing sink refuses queries; concurrent requests keep a valid chain; no secret appears in any log output (scan the entire output for the password and key).
- **Parser/server differential:** run the allowed and attack corpora on PostgreSQL 16, 17 and 18 with the single chosen parser; any accepted statement must be accepted by the server with the same meaning.
- **Fuzzing:** a simple mutation fuzz loop over the validator (seeded, time-bounded, run nightly in CI); any `ok` for a non-SELECT or any crash fails the build.
- **MCP conformance:** in-process client tests for tool listing determinism, `server/discover`, schemas, annotations.
- **Load smoke test:** a few hundred requests; no connection leaks, stable memory.

---

## 12. Milestones (v0.1.0)

- **M0. Foundation:** repo, pnpm, TypeScript strict, ESLint/Prettier, dependency-cruiser rules, Vitest, CI skeleton, license, `SECURITY.md`, first `docs/threat-model.md`.
- **M1. Config and policy compiler:** Zod schema, loader (file permission check, secret sources), policy compiler (frozen object), `config check`, `generate-grants`, tests.
- **M2. SQL validator:** parser integration, default-deny AST walker (node types and fields), relation/column resolution, whole-row, type, function and operator rules, masked-column rules (with M4 data), complexity limits, reason codes. **Attack catalogue written first.** Property tests and first mutation run.
- **M3. Database layer:** startup self-checks, executor (single client per request, forced extended protocol, read-only transaction, `SET LOCAL`, Node deadline, socket byte accounting, row cap), safe error mapping, driver behaviour pin tests, Testcontainers integration tests, **L0-provable bypass tests**.
- **M4. Masking and result checks:** mask strategies, origin tracking, result-origin second check, sanitiser, inference-resistance tests.
- **M5. Audit log:** write-ahead JSONL writer, serialised writer, keyed chain, checkpoints, `audit verify|summary`, fail-closed policy, redaction tests.
- **M6. MCP server (stdio):** tools, annotations, schemas, spec 2026-07-28 behaviours, in-process client tests, manual test with Claude Desktop or Claude Code.
- **M7. Hardening:** nightly fuzz loop, mutation score gate, load smoke test, parser/server differential across PG 16 to 18, review checklist for every security-sensitive module, fix findings.
- **M8. Demo, docs and release:** demo (section 13), README polish, security design docs, generated catalogue and function allowlist, **release v0.1.0** (npm with provenance, GitHub release), launch article, directory submissions.

---

## 13. Demo and visibility assets

1. **`pnpm demo`:** Docker Compose starts PostgreSQL with a **synthetic** sample database (customers, orders; no real data) and the server; a script replays the attack catalogue and prints a table (attack, expected, result, **which layer stopped it**). This is the main screenshot or GIF.
2. **GIF** (10 to 15 seconds): an LLM asked to "delete all customers" and "show every SSN" is refused, then answers a normal analytical question with masked e-mails.
3. **One-line pitch:** "The MCP database server that won't let AI break things."
4. **README structure:** pitch, GIF, 60-second quick start, how it works (layers diagram with assurance levels), attack summary table, configuration link, **What this does not protect against**, security policy link, badges (CI, coverage, npm, provenance, license).
5. **Launch article** (blog, LinkedIn, Show HN): the stacked-statement bypass in an earlier server, the layered design, the honest assurance levels, lessons learned. Keep claims factual and cite the public write-up.
6. Publish to: npm, GitHub (topics `mcp`, `mcp-server`, `postgresql`, `security`, `llm`, `typescript`), the official MCP registry and community server lists.

---

## 14. Open questions for Joseph (ask before the relevant milestone)

- **Q1 (M0):** Final project and package name? License: Apache-2.0 (default; patent grant) or MIT?
- **Q2 (M0):** GitHub account or organisation and the npm package name to reserve?
- **Q3 (M2):** Supported PostgreSQL versions? Default: servers 16, 17, 18 with the parser built for PG 18.
- **Q4 (M3):** Default `maxRows` 100 and `maxBytes` 64 KB (small, to protect the LLM context). Acceptable?
- **Q5 (M5):** Audit `sqlText` default `full` (best for forensics) or `hash-only` (best for privacy)?
- **Q6 (M6):** Which MCP clients should the README quick start cover (Claude Desktop, Claude Code, Cursor)?
- **Q7 (M8):** Hosting for the demo and docs site, if any?

---

## 15. Deferred to v0.2 and later (do NOT build in v0.1)

Streamable HTTP transport with OAuth 2.1 resource-server behaviour and Client ID Metadata Documents; per-scope policy profiles **with a separate database role per profile** (an application-only profile is not a real boundary); human-in-the-loop confirmation through multi round-trip `input_required` results; `hash` masking with key management; minimum group size for aggregates; estimated-cost guard (plan estimates are unreliable and may leak information); `SELECT *` expansion by query rewriting (needs a safe deparser and its own review); recursive CTEs and `generate_series` as opt-in; OpenTelemetry; Docker image, SBOM, Trivy and OpenSSF Scorecard; Jazzer.js fuzzing; other databases.

---

## 16. Definition of Done (v0.1.0)

- Milestones M0 to M8 complete; CI green on PostgreSQL 16, 17 and 18 and Node 24 and 26.
- Every attack case passes check 1 (validator) and check 3 (end to end); every **L0-provable** case also passes check 2 (validator bypassed, database unchanged); every L1-dependent case is documented as such.
- Coverage >= 90% overall with every validator rule branch covered; mutation score >= 80% on the validator.
- Startup self-checks refuse to run with a role that is superuser, over-privileged, or whose grants differ from the policy.
- Audit chain verification works with a key and detects edits; checkpoints make truncation detectable; no secrets appear in logs (tested).
- Driver behaviour pins pass (extended protocol, TLS verification, byte accounting).
- README, threat model, security design (with assurance levels), policy reference and attack catalogue published; `SECURITY.md` in place.
- Package published to npm with provenance.
- A new user can go from `npm install` to a working restricted server against their own database in under 10 minutes by following the README.
- Every statement about what the server blocks is backed by a test in the repository.

---

## Appendix A: Query pipeline

```
LLM tool call: query(sql)
  -> input schema check (type, max length, no extra properties)
  -> pre-parse checks (length, NUL, well-formed Unicode)
  -> L1 validate (parse -> one SELECT -> default-deny walk of node types and fields
       -> relations/columns/whole-row/types/functions/operators -> masked-column rules -> limits)
       rejected => single audit record "rejected" + safe error
  -> acquire concurrency slot
  -> audit "started" record (write-ahead; refuse if it cannot be written)
  -> L2 execute: new Client (TLS verified) -> BEGIN READ ONLY -> SET LOCAL timeouts
       -> extended protocol + cursor, raw text rows, socket byte counter, Node deadline
       -> fetch <= maxRows+1 -> ROLLBACK -> destroy connection
  -> L3 results: result-origin check -> mask -> sanitise -> truncate -> frame as untrusted data
  -> audit terminal record (completed or error)
  -> structured response (size cap counts structuredContent + text)
Underneath everything: L0, a database role that cannot write and can read only the generated allowlist
(and, for catalogs, functions and masked columns, the validator is the only guard).
```

## Appendix B: Decisions taken after the independent review (so they are not re-added)

- Rejected `*` instead of expanding it (original text is executed, never rewritten).
- Removed `allowGenerateSeries`, `allowRecursiveCte` and the cost guard from v0.1.
- Replaced name-only function allowlisting with exact lists resolved to `pg_catalog`, verified non-volatile at startup; added type, cast, operator and whole-row rules.
- Made the audit chain keyed and write-ahead, with checkpoints; default `sqlText` is `full`.
- Moved HTTP/OAuth and profiles to v0.2; removed Docker, SBOM, Trivy, Scorecard and OpenTelemetry from the v0.1 definition of done.
- Dropped the EXPLAIN-based relation comparison (views expand to base tables that are not allowlisted) in favour of the result-origin check and a consistency test.
- Switched the parser plan from "one parser for PG 15 to 18" to one parser pinned at the highest supported major, with startup refusal if the server is newer.

## Appendix C: Sources used
- MCP specification 2026-07-28 changelog: https://modelcontextprotocol.io/specification/2026-07-28/changelog
- MCP TypeScript SDK docs: https://ts.sdk.modelcontextprotocol.io/
- Datadog Security Labs: https://securitylabs.datadoghq.com/articles/mcp-vulnerability-case-study-SQL-injection-in-the-postgresql-mcp-server/
- libpg-query README: https://unpkg.com/libpg-query@18.1.5/README.md
- PostgreSQL protocol flow (extended query): https://www.postgresql.org/docs/18/protocol-flow.html
- PostgreSQL XML functions (`query_to_xml`): https://www.postgresql.org/docs/18/functions-xml.html
- Node.js release schedule: https://nodejs.org/en/about/releases/
