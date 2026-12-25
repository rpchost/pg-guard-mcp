# Architecture

Status: v0.1.0. One local process, stdio transport, one PostgreSQL database.

## 1. Overview

```
MCP client + LLM
   |  stdio (JSON-RPC, MCP spec 2026-07-28 and 2025-era clients)
   v
src/mcp/            tools, strict Zod schemas, server/discover, stdio loop
   v
src/pipeline/       request order, concurrency slots, audit records, fail-closed errors
   |--> src/sql/validator/   parse + default-deny AST walk (pure)
   |--> src/db/              metadata client, startup self-checks, executor (the only pg user)
   |--> src/masking/         origin check and mask strategies (pure)
   |--> src/sanitize/        cell cleaning and truncation (pure)
   '--> src/audit/           serialised writer, HMAC chain, JSONL file sink, verify, summary
src/policy/         compiled policy (frozen) from the strict config
src/config/         strict Zod schema and validation rules (pure)
src/loader/         config and secret file loader (the only reader of config/secret files)
src/cli/            command wiring: start, config check, generate-grants, audit verify|summary
```

## 2. Modules and boundaries

The hard rules are enforced by `dependency-cruiser` in CI (`.dependency-cruiser.cjs`) and by the
build itself (`tsc` strict).

| Module | Responsibility | Rules |
| --- | --- | --- |
| `config/` | Strict Zod config schema, identifier and function-name rules | Pure: no I/O, no `pg`, no SDK. |
| `policy/` | Compile config into one deeply frozen policy object; built-in function allowlist; grants SQL generator | Pure. All other modules take data from the compiled policy. |
| `loader/` | Read the config file, resolve secrets from env or files, check file type, mode and size on one open handle | Only module that reads config and secret files (besides audit reading its own log). |
| `sql/validator/` | Pinned PG 18 parser (`libpg-query`) plus default-deny AST walk; returns outputs, referenced relations and columns, fingerprint, or a reason code | Pure. Never executes SQL or rewrites it. |
| `masking/` | Origin check (column ids from result metadata against the predicted origin), mask strategies (`redact`, `partial`, `null`), `prepareResult` | Pure. |
| `sanitize/` | Strip control, bidi, zero-width and tag characters; truncate cells | Pure. |
| `db/` | `PgMetadataClient` (fixed parameterised queries), startup self-checks, `PgSession` + `PgSessionFactory`, `executeQuery`, safe error mapping, catalog origins | The only module that imports `pg` and `pg-cursor`. |
| `audit/` | Canonical JSON, HMAC chain, JSONL file sink (mode check, write loop), serialised `AuditWriter`, verify, summary | The only module that writes files. Fail-closed errors. |
| `pipeline/` | `startRuntime`, `runQuery`, metadata tool flows, semaphore, result framing, pipeline error codes | Connects the modules; no protocol code. |
| `logging/` | `Logger` contract, pino JSON logger to stderr with secret-field redaction, noop logger | The only module that imports `pino`. |
| `mcp/` | `McpServer` factory, three tools with strict schemas, `tools/call` middleware for `INVALID_INPUT` audit records, `serveStdio` | The only module that imports `@modelcontextprotocol/server`. |
| `cli/` | Argument parsing, output formatting, exit codes | Calls loader, policy, pipeline, audit, MCP stdio. |

Dependency rules in CI:

- no circular imports;
- only `src/db/` imports `pg` or `pg-cursor`;
- only `src/mcp/` imports the MCP SDK;
- only `src/logging/` imports `pino`;
- only `src/audit/` and `src/loader/` import `node:fs`;
- `config`, `policy`, `sql/validator`, `masking` and `sanitize` are pure: no filesystem, network,
  database, SDK or impure project modules.

## 3. Startup sequence (`pg-guard-mcp start`)

```mermaid
sequenceDiagram
  participant CLI
  participant Loader
  participant Policy
  participant DB as PgMetadataClient
  participant Checks as Self-checks
  participant Audit
  CLI->>Loader: loadConfig + loadSecrets
  Loader-->>CLI: strict config + secrets (mode/size checked on one handle)
  CLI->>Policy: compilePolicy
  Policy-->>CLI: frozen CompiledPolicy
  CLI->>DB: connect (TLS verify-full by default)
  CLI->>Checks: runStartupSelfChecks (role, settings, version, TLS, relations, grants, functions)
  Checks-->>CLI: pass / warn / fail report
  alt any fail
    CLI-->>CLI: refuse to start (exit 1, report on stderr)
  end
  CLI->>DB: server_version, catalog origins, column metadata
  CLI->>Audit: AuditWriter.open (file mode check, verify existing chain, resume)
  CLI->>CLI: serveOnStdio(runtime)
```

The metadata connection is closed before the server starts serving. User queries use their own
short-lived connections.

## 4. Query pipeline (`query` tool)

```mermaid
sequenceDiagram
  participant LLM as MCP client
  participant MCP as mcp/tools
  participant P as pipeline/runQuery
  participant V as validator
  participant A as audit writer
  participant E as executor
  participant DB as PostgreSQL
  participant M as masking/sanitize
  LLM->>MCP: tools/call query {sql, maxRows?}
  Note over MCP: SDK validates strict input schema;<br/>a schema refusal writes rejected INVALID_INPUT
  MCP->>P: runQuery
  P->>V: validateSql(sql, policy)
  alt rejected
    P->>A: rejected {reasonCode}
    P-->>LLM: error {code, message}
  end
  P->>P: acquire concurrency slot (timeout: requestDeadlineMs)
  P->>A: started (write-ahead)
  alt started record fails
    P-->>LLM: error AUDIT_UNAVAILABLE (query never runs)
  end
  P->>E: executeQuery(sql unchanged, effective policy)
  E->>DB: new connection, BEGIN READ ONLY, SET LOCAL search_path/timeouts
  E->>DB: extended protocol + cursor, fetch maxRows + 1, byte counter, Node deadline
  DB-->>E: raw text rows + field metadata (tableID, columnID)
  E-->>P: outcome (ok | safe error code)
  alt execution failed
    P->>A: error {reasonCode}
    P-->>LLM: error {code, message}
  end
  P->>M: prepareResult: origin check, mask, sanitise, truncate
  alt origin mismatch
    P->>A: error INTERNAL_POLICY_MISMATCH
    P-->>LLM: error INTERNAL_POLICY_MISMATCH (result dropped)
  end
  P->>P: frame result, cap JSON size at maxBytes (drop rows from the end)
  P->>A: completed {rowCount, truncated, bytes, durationMs}
  P-->>LLM: {columns, rows, rowCount, truncated, durationMs, notice}
```

Fail-closed order:

1. A query runs only after its `started` record is written.
2. A result is returned only after its `completed` record is written.
3. A refused or failed request still writes its terminal record; if that write fails, the caller
   gets `AUDIT_UNAVAILABLE`.
4. Every unexpected error becomes `INTERNAL`; database error text is never passed to the caller.

Metadata tools (`list_tables`, `describe_table`) write `started` and `completed` records, or one
`rejected` record for a refusal (`SCHEMA_NOT_ALLOWED`, `TABLE_NOT_ALLOWED`,
`METADATA_UNAVAILABLE`). The `describe_table` column types come from a catalog snapshot taken at
startup with a fixed parameterised query; schema changes made after startup are visible only after
a restart.

## 5. Executor details

- One new `pg.Client` per request (`PgSessionFactory`), never a pool.
- The Node deadline (`requestDeadlineMs`) starts before `connect()`, so a hanging connect is also
  bounded; on expiry the socket is destroyed and the outcome is `QUERY_TIMEOUT`.
- Inside `BEGIN READ ONLY`: fixed `SET LOCAL search_path = "pg_catalog", "<defaultSchema>",
  "pg_temp"`, `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`. The
  search path is built from the compiled policy so the server resolves unqualified names exactly as
  the validator does.
- Rows are fetched with `pg-cursor` (extended protocol, one statement per round trip) in raw text
  mode (type parsers disabled), at most `maxRows + 1` rows; row `maxRows + 1` only sets
  `truncated: true`.
- A counting stream wraps the socket. When received bytes exceed `maxBytes` plus a fixed overhead,
  the socket is destroyed and the request fails at once with `RESULT_TOO_LARGE`.
- Always `ROLLBACK`, then close or destroy the session. The session is never reused.
- Driver errors are mapped by SQLSTATE class to `QUERY_TIMEOUT`, `PERMISSION_DENIED`,
  `INVALID_QUERY`, `DATABASE_UNAVAILABLE` or `INTERNAL` (see `docs/policy-reference.md`).

## 6. Audit log

- JSON Lines, append-only, written by one serialised queue (concurrent requests cannot fork the
  chain).
- Chain: `mac = HMAC-SHA256(key, prevMac || canonicalJson(record))`; first `prevMac` is 64 zeros.
  Without a key, the same chain uses SHA-256 and startup prints a warning.
- Records: `seq`, `instanceId`, `id`, `ts`, `phase`, fields depending on phase, `prevMac`, `mac`.
  Result row data and secrets are never recorded.
- `sqlText: "full"` stores the raw SQL on `query` records; `hash-only` stores only `sqlSha256` and
  `sqlLength`.
- On open, an existing file is verified and the chain resumes from its last record; a file that
  does not verify is refused (`AuditIntegrityError`).
- Every `checkpointEvery` request records, a `checkpoint` record holds `recordCount` and `lastMac`.
  A second checkpoint sink is supported by the writer for operators who export checkpoints to
  another place.
- `audit verify` recomputes the chain (keyed when a key is available) and reports the first bad
  record; `audit summary` prints counts per phase and reason code.

## 7. Determinism and state

- The compiled policy is deeply frozen and sorted, so grants, mask rules and tool listings do not
  depend on config key order.
- Tool order is fixed: `list_tables`, `describe_table`, `query`. `tools/list` cache hint is
  `ttlMs: 60000`, `cacheScope: "private"`.
- In-memory state is per process: concurrency semaphore, audit chain position, open traces. One
  MCP client spawns one server process; there is one audit chain per process. Horizontal scaling is
  out of scope for v0.1.0.

## 8. Repository layout

```
src/                server code (see the module table above)
scripts/            demo replay and docs generator (plain Node ESM, import from dist/)
demo/               synthetic database: compose.yaml, init.sql, demo config (no real data)
tests/
  unit/             unit tests per module (no database)
  integration/      Testcontainers: PostgreSQL 16, 17 and 18
  attacks/          attack catalogue YAML (validator corpus + audit scenarios)
  property/         fast-check property tests
  mcp/              in-process MCP client tests
  support/          fixtures and fakes
docs/               plan, threat model, design, references, generated lists, logs
.github/workflows/  ci.yml (checks + integration), release.yml (npm publish with provenance)
```

`tests/` and `scripts/` are not part of the published package (`package.json` `files` lists `dist`,
`LICENSE`, `README.md`, `SECURITY.md`, `CHANGELOG.md`).
