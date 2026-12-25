# Security review checklist (M7)

How to use this list: review the security-sensitive modules named here against every question.
Record each answer as "ok", "fixed" (with the change and test) or "limit" (accepted and written in the
README or `docs/verify-log.md`). Do this again after any change to a sensitive module.

Sensitive modules: `sql/validator`, `masking`, `sanitize`, `audit`, `loader`, `db`, `pipeline`, `mcp`,
`logging`, plus `config` and `policy` because they define the allowlists and the generated grants.

## Checklist

### 1. Validator (`src/sql/validator/`)

| #   | Question                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------- |
| 1.1 | Does the top level allow exactly one `SELECT`? Are other statements, multiple statements and `VALUES` at the top level refused? |
| 1.2 | Is every AST node type and every field checked against an allowlist (default deny)? Are location and offset fields the only ignored fields? |
| 1.3 | Are relations resolved by schema and alias only, with `pg_catalog` first for functions, types and operators? Does the session use the same search path (see 6.3)? |
| 1.4 | Can a masked or denied column be reached through an alias, a position (`ORDER BY 1`, `GROUP BY 1`), an output alias, a CTE, a derived table, a set operation, a subquery, `NATURAL`/`USING`, a row constructor, indirection, or a system column? |
| 1.5 | Does an output alias ever hide an input column where PostgreSQL prefers the input column (for example `GROUP BY`), or the other way around? |
| 1.6 | Are functions resolved to `pg_catalog` only, with no variadic call, no `agg_star`, no schema-qualified non-catalog name and no excluded name? |
| 1.7 | Are operators, types and casts allowlisted? Are array types, `SETOF`, row types and table column types refused? |
| 1.8 | Are complexity limits enforced (nodes, depth, joins, subqueries, `IN` list, arrays, `VALUES`)? |
| 1.9 | Is the SQL text checked before parsing (empty, length, NUL, well-formed Unicode)? Is the original SQL executed unchanged? |
| 1.10 | Do rejection messages avoid echoing SQL text or data? |

Result on 2026-12-22: finding F1 fixed (1.5 and 1.4). Other questions: ok. Covered by the attack
catalogue (`tests/attacks/*.yaml`), property tests and the validator unit tests.

### 2. Masking and sanitizing (`src/masking/`, `src/sanitize/`)

| #   | Question                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------- |
| 2.1 | Does the result-origin check fail closed when an origin is unknown, unpredicted, denied, or differs from the catalog ids? |
| 2.2 | Is every output column masked by its predicted origin, and does a mismatch drop the whole result? |
| 2.3 | Do partial masks fail closed on short values and on values without a usable domain? Does the marker hide the real length? |
| 2.4 | Are cells sanitized after masking and before truncation? Are control characters, bidi/format characters and the tag block removed? |
| 2.5 | Does truncation count code points, not UTF-16 units, so a surrogate pair is never split? |
| 2.6 | Are column names sanitized too? Is result data never written to the audit log? |

Result on 2026-12-22: ok. No change. Limits (jsonb cannot be masked per key, aggregates over
small groups) are documented in the source plan and must stay in the README.

### 3. Audit log (`src/audit/`)

| #   | Question                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------- |
| 3.1 | Is the log write-ahead for `query` (refuse when `started` cannot be written) and fail closed when a terminal record cannot be written? |
| 3.2 | Does one serialised writer keep one chain under concurrency? Does a failed append leave the chain state unchanged? |
| 3.3 | Is the MAC computed over `prevMac || canonicalJson(record)` with HMAC-SHA256 when a key exists, and is the comparison constant-time? |
| 3.4 | Does startup verify an existing file before appending, and refuse a file that does not verify or belongs to another instance? |
| 3.5 | Are result rows and secrets absent from every record and every error message? |
| 3.6 | Does a short write fail instead of being counted as an appended record? |
| 3.7 | Are the permissions of an existing audit file checked (it holds SQL text, which can contain personal data)? |
| 3.8 | Are SQL fields left out of records for tools that run no SQL? Are rejected arguments not copied into the log? |

Result on 2026-12-22: F5 fixed (3.7) and F6 fixed (3.6). Others: ok. Known limits: no fsync per
record; tail truncation needs an exported checkpoint; `sqlText: "full"` can hold literals.

### 4. Loader (`src/loader/`)

| #   | Question                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------- |
| 4.1 | Are mode and size checked on the same open handle that is read (no path swap between check and read)? |
| 4.2 | Does a secret file refuse world-read and group/world-write bits on POSIX? Does a config file refuse group/world-write bits? |
| 4.3 | Is the read size re-checked after reading, in case the file grew? |
| 4.4 | Is the YAML parser bounded (alias limit) and is JSON parsed from bounded text? |
| 4.5 | Do error messages avoid secret values? |

Result on 2026-12-22: F4 fixed (4.1 and 4.3). Others: ok. Limit: the mode checks are skipped on
Windows, where POSIX mode bits do not apply.

### 5. Configuration and policy (`src/config/`, `src/policy/`)

| #   | Question                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------- |
| 5.1 | Is the config schema strict (unknown keys refused) with bounded numbers and simple identifiers? |
| 5.2 | Are `pg_*`, `information_schema`, system columns, `__proto__` and excluded function names refused? |
| 5.3 | Is the compiled policy deeply frozen and sorted, so order of config keys cannot change output? |
| 5.4 | Does the generated role script quote identifiers and literals, and keep descriptions to one sanitized comment line? |
| 5.5 | Does the role script grant only `SELECT` on readable columns, with no write grants and a connection limit? |

Result on 2026-12-22: ok. No change.

### 6. Database layer (`src/db/`)

| #   | Question                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------- |
| 6.1 | Is every query run in a fresh session with `BEGIN READ ONLY` and fixed `SET LOCAL` timeouts, then always rolled back and closed? |
| 6.2 | Is the extended protocol forced for commands and the cursor, so stacked statements cannot run? |
| 6.3 | Does the query session pin the search path from the compiled policy (`pg_catalog`, default schema, `pg_temp`) instead of trusting the role setting? |
| 6.4 | Does the Node deadline cover connect, setup and fetch? Does a hanging connect release its socket? |
| 6.5 | Does the socket byte counter stop the request at once, and is the byte overhead bounded? |
| 6.6 | Are rows fetched as raw text (no JSON/date/array parsing), and is the row cap applied with `maxRows + 1`? |
| 6.7 | Does the metadata client handle socket errors without an uncaught exception, and does it use fixed parameterised SQL only? |
| 6.8 | Are database error texts mapped to safe codes, never returned or logged? |
| 6.9 | Do startup self-checks refuse a superuser/privileged role, wrong settings, unsupported version, missing/wrong relations, extra or missing grants, write privileges, schema CREATE and unsafe functions? |

Result on 2026-12-22: F2 fixed (6.3), F3 fixed (6.4), F7 fixed (6.7). Others: ok. Note: the metadata
client relies on the fixed queries that use `pg_catalog`-qualified names; the self-checks do not
check the role `search_path`, because the query session no longer relies on it.

### 7. Pipeline and tools (`src/pipeline/`, `src/mcp/`)

| #   | Question                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------- |
| 7.1 | Is the order validate -> slot -> `started` -> execute -> result check -> mask -> terminal record kept, with fail-closed exits at each step? |
| 7.2 | Are all three tools audited, including refusals, and are requests rejected by the SDK input schema audited (`INVALID_INPUT`) through the `tools/call` middleware? |
| 7.3 | Do tool results use a fixed error shape with safe codes only? Are SDK-rejected arguments not copied into the log? |
| 7.4 | Is `maxRows` from input capped by the compiled limit, and `maxQueryChars` by the policy? |
| 7.5 | Are `list_tables` and `describe_table` built from the compiled policy and startup metadata only (no database text, denied columns never listed)? |
| 7.6 | Is stdout protocol-only, logs on stderr, with no secrets in logs? Do uncaught errors exit with code 1? |
| 7.7 | Are the tool annotations, order, descriptions and cache hints static and deterministic? |

Result on 2026-12-22: ok. No change (the M6 audit gaps were closed earlier the same day). Limit:
`server.server.use` is marked experimental in SDK 2.6.0. On 2026-12-24 pino logging was added:
`src/logging/` writes JSON lines to stderr with secret-field redaction, and a failing stream cannot
crash the process (checked under section 8).

### 8. Logging (`src/logging/`)

| #   | Question                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------- |
| 8.1 | Do all server diagnostics go to stderr as pino JSON lines, so stdout stays protocol-only? |
| 8.2 | Does every rejection log a reason code and a time, without SQL text, arguments, result data or database error text? |
| 8.3 | Are secret field names redacted at the top level and one level deep? |
| 8.4 | Does a failing stream, late stream error (for example EPIPE), broken clock or bad pino option never crash the process? |
| 8.5 | Is pino imported only by `src/logging/`, and is the logger injected into the pipeline and tools? |

Result on 2026-12-24: ok. `src/logging/logger.ts` has 100% coverage; `tests/unit/logging/logger.test.ts`
covers redaction, level filtering, stderr-only output, a throwing stream, a stream that rejects
the error listener, a late stream error listener, a broken clock and a circular object. Rejection
logs are tested in `tests/unit/pipeline/query.test.ts`, `tests/unit/pipeline/metadata.test.ts`,
`tests/mcp/server.test.ts` and `tests/integration/stdio.test.ts`. Review fix: `createLogger` adds an
`error` listener to Node streams and the CLI uses the real stderr stream on the default path, so a
late stream error cannot become an uncaught exception. Limit: redaction covers the listed field
names only, not the message string; callers must never pass secrets, SQL text or result rows to
the logger. If stderr breaks, later log lines are lost and the server keeps serving.

## Findings fixed on 2026-12-22

| ID  | Module | Finding                                                                                                                                  | Fix                                                                                                                  | Test                                                                 |
| --- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| F1  | validator | `GROUP BY name` preferred an output alias over an input column. PostgreSQL prefers the input column, so `SELECT id AS email FROM customers GROUP BY email` passed validation and grouped by the masked `email` column (equality and counts leak). A denied column could be named the same way. | `visitGroupClause` treats a name as an output alias only when no input column in scope has that name (`hasInputColumn`). | 3 attack cases plus 1 allowed case in `tests/attacks/07-masking.yaml`; MCP end-to-end case in `tests/integration/mcp.test.ts`. |
| F2  | db/executor | The validator resolves unqualified names as `pg_catalog` first, then the default schema, but the session used the role `search_path`. A schema placed first by the role setting can shadow an allowlisted function (for example `public.lower`). | The executor runs `SET LOCAL search_path` from `policy.policy.searchPath` inside the read-only transaction. | `tests/unit/db/executor.test.ts`; `tests/integration/hardening.test.ts` on PostgreSQL 18 (shows the shadow without the pin, and `pg_catalog.lower` with it). |
| F3  | db/executor, db/pg-session | `session.connect()` ran before the deadline race, so a hanging TCP/TLS handshake was not bounded. `destroy()` did nothing while not connected, so a deadline could not cancel a connect and the socket stayed open. | Connect moved inside the raced function; `PgSession.destroy()` destroys the stream in every state. | `tests/unit/db/executor.test.ts` (hanging connect); `tests/unit/db/pg-session.test.ts` (real silent TCP server, socket closes). |
| F4  | loader | Config and secret files were checked with `stat` and then read by path again. A file swap between the two steps could change what was read after the mode and size checks. | Both loaders open one handle, check mode and size on that handle (`fstat`), read from it, and re-check the bytes read. | Existing loader tests (same codes and messages); POSIX mode tests unchanged. |
| F5  | audit | `FileAuditSink.open` created new files as 0600 but did not check an existing file. A world-readable audit file exposes SQL text. | On POSIX, an existing audit file must not be group/world-writable or world-readable (`auditFileModeViolation`). | `tests/unit/audit/writer.test.ts` (mode rule on all platforms, POSIX refusal test skipped on Windows). |
| F6  | audit | `FileAuditSink.append` ignored the written byte count. A short write would be counted as an appended record and break the chain. | `append` loops until all bytes are written and throws `AuditIoError` on a zero-byte write or error. | No direct test: a short write to a regular file is not easy to force. The loop is covered by every audit test. |
| F8  | audit | `AuditWriter.open` opened the audit file, then threw on a bad chain or a different instance id without closing it. The leaked handle became an unhandled error at garbage collection in Node 24 and later, which failed the CI coverage step. | `AuditWriter.open` closes the file sink it owns before it rethrows, and `FileAuditSink.close` is called once. | `tests/unit/audit/writer.test.ts` (spy on `FileAuditSink.prototype.close` in the refused-open test). |
| F7  | db/pg-metadata | The metadata client had no `error` listener. A socket error during startup became an uncaught exception. | An `error` listener is attached, like `PgSession`; the pending query promise reports the failure. | Covered by startup integration tests (path run). No direct unit test. |

## Open items after this review (not security bugs)

- Manual test with Claude Desktop or Claude Code (open since M6).
- Release steps still open: npm publish with provenance (first publish needs the `NPM_TOKEN`
  secret; trusted publishing can be set up after the package exists), the `v0.1.0` tag/GitHub
  release, the demo GIF, the launch article and directory submissions (see `PLAN.md`).
- V6: bad-certificate and wrong-hostname checks done in `tests/integration/tls.test.ts` (test CA, no product CA option).
- M7 checks done: coverage gate in CI, mutation gate over all validator files, nightly fuzz
  workflow, load smoke test (`tests/integration/load.test.ts`), parser/server differential on
  PostgreSQL 16 to 18 (`tests/integration/differential.test.ts`).
- `describe_table` and the result-origin check use the metadata snapshot taken at startup; a schema
  change needs a server restart (a changed id is detected and the result is dropped).
