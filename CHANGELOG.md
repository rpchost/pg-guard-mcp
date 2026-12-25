# Changelog

All notable changes to this project are recorded in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

First release. A local stdio MCP server for PostgreSQL 16, 17 and 18.

### Added

- **SQL validator (L1)**: `libpg-query` 18.3.0 (real PostgreSQL parser, WASM) with a default-deny
  AST walk on node types and fields. One plain `SELECT`; allowlisted relations, columns,
  functions, operators and types; no `*`, whole-row references, recursive CTEs, `INTO`, locking
  clauses or parameters; complexity limits; masked columns only as plain select items; stable
  reason codes. 200-case attack catalogue in `tests/attacks/`.
- **Policy compiler and strict config (Zod)**: unknown keys fail; one deeply frozen compiled
  policy drives the validator, masking, tool listings and the generated database role script.
- **Config and secret loader**: mode, type and size checks on one open handle; env or file secrets;
  no secret values in errors.
- **Database layer (L0/L2)**: `generate-grants` SQL for a restricted role (column-level grants,
  role defaults, connection and time limits); startup self-checks (role, memberships, settings,
  server version, TLS, relations, grants both ways, schema create, function allowlist); executor
  with one new connection per query, `BEGIN READ ONLY`, fixed `SET LOCAL` search path and
  timeouts, extended protocol via `pg-cursor`, raw text rows, row cap, socket byte counter, Node
  deadline covering connect and fetch, safe error codes.
- **Masking and result checks (L3)**: `redact`, `partial` (keep first/last characters or e-mail
  domain) and `null`; result-origin check by column ids that drops mismatches with
  `INTERNAL_POLICY_MISMATCH`; cell sanitisation (control, bidi, zero-width, tag characters);
  cell truncation; output size cap; fixed untrusted-data notice.
- **Audit log (L4)**: append-only JSON-Lines sink with a serialised writer, write-ahead
  `started`/terminal records, keyed HMAC-SHA256 chain, checkpoints, fail-closed errors, chain
  resume and verification at startup, `audit verify` and `audit summary`. Refuses unsafe file
  modes on POSIX and handles short writes.
- **MCP server (L5)**: `list_tables`, `describe_table` and `query` with strict Zod schemas and
  output schemas, static tool text, read-only annotations, deterministic order, cache hints,
  `server/discover`, stdio transport. Requests rejected by the input schema and metadata tool
  calls are audited.
- **Structured logging**: pinned `pino` 10.4.0 writes JSON lines to stderr with a fixed service name, ISO time and redaction of secret field names. Rejections log `traceId`, `tool`, `reasonCode` and time; SQL text, arguments, result rows and database error text are never logged. A failing log stream cannot crash the server.
- **Load smoke test (M7)**: `tests/integration/load.test.ts` sends 300 concurrent requests in three rounds plus warmup on PostgreSQL 18 and checks the concurrency cap, that database sessions and TCP sockets close, bounded memory growth, and exact audit records (request and checkpoint records) with a valid chain.
- **Startup self-checks on PostgreSQL 16, 17 and 18**: `tests/integration/self-check.test.ts` runs every startup self-check on each supported major (6 tests per major), including a real `startRuntime` startup, the view-owner warnings, and refusals for a superuser role and a grant on a denied column.
- **CLI**: `start`, `config check`, `generate-grants`, `audit verify`, `audit summary`, `help`.
- **Demo and docs**: `pnpm demo` (Docker PostgreSQL 18 with synthetic data, attack replay,
  L0 bypass checks, audit verify); generated `docs/attack-catalogue.md`,
  `docs/function-allowlist.md` and README attack summary; threat model, security design,
  architecture, policy reference, security review checklist, verification log.
- **Engineering**: strict TypeScript, ESLint type-checked, Prettier, Vitest with 90% coverage
  thresholds, fast-check property tests, dependency-cruiser boundaries, Stryker mutation run over
  all validator files, CI on Node 24 and 26 with a coverage gate and integration tests on
  PostgreSQL 16, 17 and 18, Dependabot, CodeQL, gitleaks secret scan, `pnpm audit --audit-level=high`,
  dependency license check and SHA-pinned Actions, nightly fuzz workflow, release workflow with npm
  provenance.

### Fixed

- The audit writer closed the audit file handle when startup refuses an existing file (a bad chain
  or a different instance id). The leaked handle became an unhandled error in Node 24 and later.

### Security

- Fail closed on audit errors, origin mismatches and unexpected errors.
- Original SQL text is executed unchanged; no rewriting.
- No write path, no HTTP transport and no OAuth in this release.

### Known limits

See "What this does not protect against" in the README and section 7 of
`docs/security-design.md`.
