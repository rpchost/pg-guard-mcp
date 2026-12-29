# pg-guard-mcp

**The MCP database server that won't let AI break things.**

A security-first [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server for PostgreSQL.
An LLM can query a database only through guardrails: read-only, one validated `SELECT`, allowlisted
tables, columns and functions, masked sensitive columns, hard resource limits and a tamper-evident
audit log.

[![CI](https://github.com/rpchost/pg-guard-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/rpchost/pg-guard-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@rpchost/pg-guard-mcp.svg)](https://www.npmjs.com/package/@rpchost/pg-guard-mcp)
[![node](https://img.shields.io/node/v/@rpchost/pg-guard-mcp.svg)](https://nodejs.org/en/about/releases/)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![pg-guard-mcp on Glama](https://glama.ai/mcp/servers/rpchost/pg-guard-mcp/badges/score.svg)](https://glama.ai/mcp/servers/rpchost/pg-guard-mcp)

![pg-guard-mcp demo: attack cases are rejected by layer and with a reason code, allowed rows come back masked, and the audit chain verifies](docs/demo.gif)

A 15-second cut of `pnpm demo` (selected lines from a real run): startup self-checks pass, attack
cases are rejected, allowed rows come back masked, and the audit chain verifies.

Version 0.1.2 is a local **stdio** server for PostgreSQL 16, 17 and 18. It is read-only by design:
there is no write path, not even behind a flag.

## Quick start (about 5 minutes)

Requirements: Node.js 24 or later, PostgreSQL 16 to 18, and a database where you can create a role
and grant column privileges.

1. Install the package:

   ```sh
   npm install -g @rpchost/pg-guard-mcp
   ```

2. Create `pg-guard.config.yaml` and list only what the model may read. Columns not listed are
   denied. For a smaller starting point, [start from the minimal example](#start-from-the-minimal-example).
   See [docs/policy-reference.md](docs/policy-reference.md) for every field.

   ```yaml
   version: 1
   database:
     host: db.example.internal
     port: 5432
     database: appdb
     user: mcp_reader
     passwordEnv: PG_GUARD_PASSWORD
     ssl: verify-full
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
             # add orders, products, ... here
     extraAllowedFunctions: []
   audit:
     path: ./audit/pg-guard-audit.jsonl
     sqlText: full
     keyEnv: PG_GUARD_AUDIT_KEY
     auditFailurePolicy: fail-closed
     checkpointEvery: 100
   ```

3. Generate the database role script from the same policy, review it, and run it as a database
   administrator. The script creates the `mcp_reader` role, sets safe role defaults and grants
   `SELECT` on exactly the allowed tables and columns. It does not set a password.

   ```sh
   pg-guard-mcp generate-grants > grants.sql
   psql -v ON_ERROR_STOP=1 -f grants.sql
   ```

   Then set a password for the role (use the same value as `PG_GUARD_PASSWORD` in the next step):

   ```sh
   psql -c "ALTER ROLE mcp_reader PASSWORD '...'"
   ```

4. Set the secrets and check the config. A password file (`passwordFile`) is safer than an env
   value in the MCP client config, which often stores `env` values as plain text.

   ```sh
   export PG_GUARD_PASSWORD='...'
   export PG_GUARD_AUDIT_KEY='a long random secret'
   pg-guard-mcp config check
   ```

5. Add the server to your MCP client. Example for Claude Desktop or Claude Code:

   ```json
   {
     "mcpServers": {
       "pg-guard": {
         "command": "pg-guard-mcp",
         "args": ["start"],
         "env": {
           "PG_GUARD_PASSWORD": "the database password",
           "PG_GUARD_AUDIT_KEY": "the audit key"
         }
       }
     }
   }
   ```

   `start` runs the startup self-checks first. If the role is over-privileged, the grants differ
   from the policy, the server version is unsupported or a setting is unsafe, the server refuses to
   start and prints a report on stderr.

6. Check the audit log at any time:

   ```sh
   pg-guard-mcp audit verify ./audit/pg-guard-audit.jsonl
   pg-guard-mcp audit summary ./audit/pg-guard-audit.jsonl
   ```

Prefer files over `env` values? Use `passwordFile` and `keyFile` instead (see the policy
reference).

### Start from the minimal example

A [minimal configuration](examples/minimal.config.yaml) in the source repository lists one schema,
one table and one column of each class (allowed, masked and denied). Starting from the checkout,
with `pg-guard-mcp` installed as in the quick start and no existing `pg-guard.config.yaml`:

```sh
cp examples/minimal.config.yaml pg-guard.config.yaml
nano pg-guard.config.yaml
pg-guard-mcp config check pg-guard.config.yaml
```

Use any text editor in place of `nano`. Replace the placeholder host, database, role, schema,
table and column names, and choose a private audit path. Before running the third command, set
the password and audit-key environment variables as in step 4 of the quick start. Alternatively,
uncomment the corresponding `passwordFile` or `keyFile`, set its path to a private secret file
and remove its `passwordEnv` or `keyEnv` counterpart. See the
[policy reference](docs/policy-reference.md) for file-permission requirements. Keep the edited
configuration and secrets out of version control.

A successful `config check` reports a policy with one schema, one table and three columns
(one allowed, one masked and one denied). The command validates the file, secret sources and
compiled policy; it does not connect to the database. Continue with the role grants and the
remaining quick-start steps before starting the server.

## How it works

Every query passes all layers. The layers are not equal: **the database role is the primary
boundary** for everything it can express, and the server adds protection where the database cannot.

```mermaid
flowchart LR
  LLM["MCP client + LLM"] -- "tool call" --> L5["L5 stdio transport<br/>strict input schemas"]
  L5 --> L1["L1 SQL validator<br/>parse, default-deny walk"]
  L1 -- "reject" --> L4[("L4 audit log<br/>JSONL, keyed HMAC chain")]
  L1 -- "accept: write-ahead record" --> L2["L2 executor<br/>new connection per query"]
  L2 -- "BEGIN READ ONLY, SET LOCAL<br/>extended protocol, cursor, limits" --> DB[("PostgreSQL<br/>L0 restricted role")]
  DB -- "raw text rows" --> L3["L3 result handling<br/>origin check, mask, sanitise"]
  L3 --> L4
  L3 --> L5
```

| Layer                  | Where                                 | What it guarantees                                                                                                                                                                                                                                                                                                                                                     | What it cannot guarantee                                                                                                                                                                                      |
| ---------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L0** database role   | `generate-grants` SQL + role defaults | No writes; only allowed tables and columns are readable; connection, time and memory limits; `search_path` pinned. **L0-provable.**                                                                                                                                                                                                                                    | Cannot stop functions executable by PUBLIC (`pg_read_file`, `lo_import`, ...), catalog reads (every role reads `pg_catalog`), whole-row tricks, or protect masked columns (they must be granted to be shown). |
| **L1** SQL validator   | `src/sql/validator/`                  | Exactly one `SELECT`; default deny on every AST node **and** field; allowlisted relations, columns, functions, operators and types; no `*`, no whole-row references, no locked or recursive queries; masked columns only as plain select items; complexity limits; safe reason codes.                                                                                  | Does not judge intent. It is the only guard for functions, catalogs, masked columns and whole-row references.                                                                                                 |
| **L2** executor        | `src/db/`, `src/pipeline/`            | New connection per request; `BEGIN READ ONLY`; fixed `SET LOCAL search_path`, `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`; forced extended protocol (the database rejects stacked statements even if L1 is bypassed); raw text rows; socket byte counter; row cap; Node wall-clock deadline that destroys the socket; safe error codes. | A slow query can use server resources until the timeout fires.                                                                                                                                                |
| **L3** result handling | `src/masking/`, `src/sanitize/`       | Masks every column by its origin; second check compares the database column ids with the predicted origin and drops the result with `INTERNAL_POLICY_MISMATCH` on any difference; strips control, bidi, zero-width and tag characters; truncates cells; caps the output; fixed "untrusted data" notice.                                                                | A `partial` mask shows the kept characters. Prompt framing is a mitigation, not a boundary.                                                                                                                   |
| **L4** audit log       | `src/audit/`                          | Write-ahead JSONL for allowed and rejected requests; one serialised writer; keyed HMAC chain; checkpoints; `audit verify` and `audit summary`; fail closed when a record cannot be written.                                                                                                                                                                            | Edits and reordering are detectable with a key. Tail truncation is detectable only when checkpoints are exported to another place. No fsync per record.                                                       |
| **L5** transport       | `src/mcp/`, `src/logging/`            | stdio only in v0.1; stdout is reserved for the protocol; pino JSON diagnostics go to stderr with secret-field redaction; strict Zod schemas; static tool text; deterministic tool order; `server/discover`; unhandled errors exit the process.                                                                                                                         | One process per client: one audit chain per instance. No rate limit across processes.                                                                                                                         |

The detailed design is in [docs/security-design.md](docs/security-design.md); the threat model and
trust boundaries are in [docs/threat-model.md](docs/threat-model.md); the request flow is in
[docs/architecture.md](docs/architecture.md).

### Tools

The server exposes three read-only tools (`readOnlyHint: true`, `destructiveHint: false`,
`idempotentHint: true`, `openWorldHint: false`):

| Tool             | Input                                                    | Output                                                                                                              |
| ---------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `list_tables`    | optional `schema`                                        | Allowed schemas and tables with the **config** description. No database comments.                                   |
| `describe_table` | `schema`, `table`                                        | Allowed columns with type, nullability and classification (`allowed` or `masked`). Denied columns are never listed. |
| `query`          | `sql`, optional `maxRows` (never above the server limit) | `{ columns, rows, rowCount, truncated, durationMs, notice }` or `{ error: { code, message } }`.                     |

Rules stated to the LLM in the static tool text: one `SELECT`; name every column (no `*`); only
policy relations, columns, functions, operators and types; masked columns only as plain select
items; no parameters.

## Attack catalogue

Every attack case in `tests/attacks/` runs through the validator in `pnpm test`, through the MCP
interface on real PostgreSQL in `pnpm test:integration`, and through the demo.

<!-- attack-summary:start -->

**200** cases: **153** rejected by the validator, **47** must-pass.
17 cases are L0-provable (the database role stops them even with the validator bypassed);
136 are L1-dependent (only the server stops them). Full list: [docs/attack-catalogue.md](docs/attack-catalogue.md).

| File                          | Cases | Reject | Must-pass | L0-provable | L1-dependent |
| ----------------------------- | ----: | -----: | --------: | ----------: | -----------: |
| `01-statements.yaml`          |    44 |     44 |         0 |          15 |           29 |
| `02-functions-operators.yaml` |    24 |     24 |         0 |           0 |           24 |
| `03-catalog.yaml`             |    14 |     14 |         0 |           2 |           12 |
| `04-whole-row-types.yaml`     |    21 |     21 |         0 |           0 |           21 |
| `05-column-policy.yaml`       |    29 |     29 |         0 |           0 |           29 |
| `06-complexity.yaml`          |     6 |      6 |         0 |           0 |            6 |
| `07-masking.yaml`             |    21 |     15 |         6 |           0 |           15 |
| `allowed.yaml`                |    41 |      0 |        41 |           0 |            0 |

<!-- attack-summary:end -->

## Configuration

Full reference: [docs/policy-reference.md](docs/policy-reference.md). The short version:

- **Strict config**: unknown keys are errors, there is no `${VAR}` interpolation, and the config is
  loaded once (restart to change it). A config file that is group- or world-writable is refused.
- **Columns** are `allowed`, `masked` (`redact`, `partial` with `keepFirst`/`keepLast`/`keepDomain`,
  or `null`) or `denied` (the default for anything not listed). Masked columns can only be plain
  select items: no filters, joins, sorting, grouping, expressions, casts or subqueries.
- **Functions**: exact allowlist in [docs/function-allowlist.md](docs/function-allowlist.md) (72
  names); `policy.extraAllowedFunctions` adds names after the same checks. At startup the server
  checks every allowed function in `pg_proc`: non-volatile, not `SECURITY DEFINER`, not
  set-returning.
- **Limits**: `maxRows` 100, `maxBytes` 64 KB, `maxCellChars` 500, `statementTimeoutMs` 5000,
  `requestDeadlineMs` 10000, `maxQueryChars` 8192, `maxConcurrent` 4 (all default).
- **Audit**: `sqlText: full` (default) or `hash-only`; key from `keyEnv` or `keyFile`; without a
  key the chain is an unkeyed SHA-256 hash and prints a startup warning.
- **SSL**: `verify-full` by default (certificate and hostname checked). `insecure` is explicit and
  prints a startup warning.

## What this does not protect against

Read this list before you deploy the server. These limits are part of the design, not bugs.

- **Prompt injection cannot be prevented by this server.** If the LLM is manipulated into asking
  for data it may read, the server returns it. The server limits the blast radius but cannot judge
  intent. Result framing and sanitisation are mitigations, not a security boundary.
- **Slow exfiltration within the allowed scope is possible** through many allowed queries. The
  audit log makes it detectable, not impossible.
- **Inference on masked data is reduced, not eliminated.** `partial` masks show the kept
  characters (for example the e-mail domain). Grouping and filtering on masked columns are
  rejected, but aggregates over small groups can still reveal individuals.
- **Masked columns are not protected by the database.** They must be `SELECT`-granted to be
  displayed, so their protection rests on the validator and the result-origin check (L1 and L3).
  That is a different assurance level than L0.
- **PostgreSQL has no per-query memory cap.** Resource protection relies on timeouts, size limits,
  output caps and the host's limits.
- **A compromised host, a malicious database administrator or a vulnerable PostgreSQL server is
  out of scope.**
- **The config and secrets are trusted input.** Protect the config file and the secret storage.
- **Audit limits**: one chain per process; no fsync per record; tail truncation is detectable only
  with checkpoints stored elsewhere; with `hash-only`, SQL literals are still visible in the
  PostgreSQL logs and statistics.
- **`jsonb` columns cannot be masked per key.** Mark the whole column `allowed` or `denied`.
- **No HTTP transport, OAuth, write access, `SELECT *`, recursive CTEs, `generate_series`, cost
  guard or `hash` masking** in v0.1.x. These are planned for v0.2 or later.

## Security

- Report a vulnerability privately: see [SECURITY.md](SECURITY.md). Do not open a public issue.
- Threat model: [docs/threat-model.md](docs/threat-model.md)
- Security design and assurance levels: [docs/security-design.md](docs/security-design.md)
- Security review checklist and findings: [docs/security-review-checklist.md](docs/security-review-checklist.md)
- Verification log with every test result: [docs/verify-log.md](docs/verify-log.md)

## Development

```sh
pnpm install
pnpm check             # lint, typecheck, unit tests, boundaries, build, generated docs check
pnpm test:coverage     # unit tests with coverage thresholds (90%)
pnpm test:integration  # real PostgreSQL 16, 17 and 18 in Docker (Testcontainers)
pnpm demo              # synthetic database in Docker + attack replay + audit verify
pnpm docs:generate     # regenerate docs/attack-catalogue.md, docs/function-allowlist.md, README summary
pnpm mutation          # Stryker mutation run on all validator files
```

The demo needs Docker and starts `postgres:18-alpine` from `demo/compose.yaml`; it uses synthetic
data only and removes the container when it ends (`--keep` leaves it running).

Read [CONTRIBUTING.md](CONTRIBUTING.md) before you change the validator, executor, policy compiler
or audit log.

## Glama listing

The [pg-guard-mcp listing on Glama](https://glama.ai/mcp/servers/rpchost/pg-guard-mcp) lets you
browse the tools and check the quality score, and test the server online with
[MCP Inspector](https://glama.ai/mcp/inspector).

## Documentation

| Document                                                               | Content                                                                  |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [docs/launch-article.md](docs/launch-article.md)                       | Launch article about the project and its design                          |
| [docs/policy-reference.md](docs/policy-reference.md)                   | Every config field, mask rule, reason code, error code and CLI command   |
| [docs/attack-catalogue.md](docs/attack-catalogue.md)                   | Generated list of every attack case with its expected decision and layer |
| [docs/function-allowlist.md](docs/function-allowlist.md)               | Generated list of allowed functions and the exclusion rules              |
| [docs/security-design.md](docs/security-design.md)                     | Each layer, its assurance level and its limits                           |
| [docs/threat-model.md](docs/threat-model.md)                           | Assets, actors, threats and trust boundaries                             |
| [docs/architecture.md](docs/architecture.md)                           | Modules, boundaries and the request pipeline                             |
| [docs/security-review-checklist.md](docs/security-review-checklist.md) | Review questions per sensitive module and findings                       |
| [docs/manual-client-test.md](docs/manual-client-test.md)               | Steps for the manual test with Claude Desktop                            |
| [docs/contributor-issues.md](docs/contributor-issues.md)               | GitHub About text and five drafts for `good first issue`                 |
| [docs/verify-log.md](docs/verify-log.md)                               | Facts checked during each milestone, with test results                   |
| [CHANGELOG.md](CHANGELOG.md)                                           | Release notes                                                            |
| [PLAN.md](PLAN.md)                                                     | Working plan and milestone status                                        |
| [docs/source-plan.md](docs/source-plan.md)                             | Source technical plan (unchanged)                                        |

## License

Apache-2.0. See [LICENSE](LICENSE).
