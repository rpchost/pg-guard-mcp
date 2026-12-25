# pg-guard-mcp - Working Plan

This file is the source of truth for how we build the project.
Read it first in every session, then read the folder README for the area you change.

Claude's full technical plan (revision 2, after independent review) is kept unchanged in
`docs/source-plan.md`. Section numbers in this file that start with "source" point to that file.
This plan does not change the scope of the source plan.
It adds the part the source plan does not have: folder structure, module rules, design rules,
security mapping, verify-first list, risks and status tracking.

Status: M0 to M7 are done and pushed (latest commit 665f6ef, 2026-12-25). CI has an integration job
for PostgreSQL 16, 17 and 18. It passed for the M7 review work (the maintainer pushed it as commits
cc2f79f and 3f82c2f; the second commit message says "Implement M8" but its content is the M7 review
fixes). The CI result for the newest commit is not recorded here.
M7 (hardening) is done: the security review of the sensitive modules (checklist and 7 fixes), the
coverage gate in CI, the mutation gate over all validator files, the nightly fuzz workflow, the V6
TLS checks, the parser/server differential on PostgreSQL 16 to 18 and the load smoke test are in
place. The load smoke test is `tests/integration/load.test.ts` (2026-12-24, reviewed and simplified
on 2026-12-25). Startup self-checks run live on PostgreSQL 16, 17 and 18
(`tests/integration/self-check.test.ts`). The nightly fuzz workflow has not yet been confirmed on
GitHub.
M8 (demo, docs and release) is done and pushed (2026-12-22 to 2026-12-25), except for the items
below: `pnpm demo`, the full README, generated attack catalogue and function allowlist,
architecture, security design, policy reference, CONTRIBUTING, CODE_OF_CONDUCT, CHANGELOG, issue/PR
templates and the release workflow. While building the demo two validator defects were found and
fixed (see section 13 item 11). Structured pino logging is done in `src/logging/` (2026-12-24; see
section 13 item 17). Still open: npm publish with provenance and the `v0.1.0` release tag/GitHub
release (a maintainer step), the manual desktop MCP client test, the demo GIF, the launch article and directory submissions. Supply-chain gates were added to CI on 2026-12-25 (see section 9). Dependabot opened its first pull requests on 2026-12-25: typescript-eslint 8.77.0 and globals 17.15.1 passed CI; TypeScript 7.1.2 failed lint because typescript-eslint 8.x does not support TypeScript 7, so Dependabot now ignores TypeScript major updates (section 13 item 21). `CHANGELOG.md` is dated 2026-12-25 and the release workflow was reviewed before the tag (item 22 lists the release blockers).
Dependabot PR #1 (typescript-eslint 8.77.0) and PR #3 (globals 17.15.1) are merged on
2026-12-25. Local `main` is at commit `9a3c124` and shows no difference from `origin/main`.
All 6 checks pass on that commit: Checks (Node 24), Checks (Node 26), Integration (PostgreSQL 16,
17 and 18), Secret scan (gitleaks), Supply chain (audit and licenses) and CodeQL (section 13 item 24).

---

## 1. What we build

`pg-guard-mcp` is a security-first, open-source **MCP server for PostgreSQL**, written in TypeScript.
An LLM can query a database only through guardrails:

- read-only, exactly one `SELECT` statement;
- allowlisted schemas, tables, columns, functions, operators and types;
- masked sensitive columns;
- hard limits on rows, bytes, time and concurrency;
- a keyed audit log that detects edits;
- a generated SQL script for a restricted database role.

Goal: a credible, security-focused open-source project for AI recruiters and clients.
**Security and engineering quality are the product.**

Release scope: **v0.1.0 is a local stdio server only.**
HTTP transport, OAuth and all other extras are deferred (see section 12).
Non-goals and honest limits are in source sections 1.2 and 1.3. They must also appear in the README.

---

## 2. Environment facts (checked 2026-12-19 on this PC)

| Tool            | Found                   | Note                                                                                                                            |
| --------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Node.js         | v26.13.0                | Matches `engines: ">=24"`.                                                                                                      |
| npm             | 11.20.0                 | Present.                                                                                                                        |
| pnpm            | 12.30.1 (now installed) | Node 26.13 has no corepack. Installed with `npm install -g pnpm@12.30.1`. Lockfile is committed.                                |
| Docker          | 29.4.3                  | Needed for Testcontainers (M3) and the demo (M8). The daemon was **not running** on 2026-12-19. Start Docker Desktop before M3. |
| git             | 2.56.0                  | Present.                                                                                                                        |
| psql            | not found               | Not needed. Use the `pg` driver and the Testcontainers image.                                                                   |
| gh (GitHub CLI) | not found               | Not needed for M0. Install it only if we script repo setup.                                                                     |

The dev host is Windows (Git Bash). CI runs on Linux. Scripts must be cross-platform where it is easy.

---

## 3. Architecture and layers

Every query passes all layers in this order (source Appendix A):

| Layer | Job                                                                                                                                                    | Where in the code                             | Assurance                                                                                            |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| L0    | Database role: no writes, column-level grants, limits                                                                                                  | `generate-grants` output, run by the operator | Primary boundary where the role can express the rule                                                 |
| L1    | Validator: parse, default-deny walk, resolve relations, columns, types, functions, operators, masked-column rules, limits                              | `src/sql/validator/`                          | Necessary guard; the only guard for catalogs, `PUBLIC` functions, masked columns and whole-row reads |
| L2    | Executor: one new `pg.Client` per request, forced extended protocol, `BEGIN READ ONLY`, fixed `SET LOCAL`, Node deadline, socket byte counter, row cap | `src/db/`                                     | Enforces single statement, read-only and resource limits                                             |
| L3    | Results: result-origin check, mask, sanitise, cap, frame as untrusted data                                                                             | `src/masking/`, `src/sanitize/`               | Second line for masking; limits prompt-injection risk                                                |
| L4    | Audit: append-only JSONL, write-ahead, keyed HMAC chain, checkpoints, `verify` and `summary`                                                           | `src/audit/`                                  | Tamper evidence with documented limits                                                               |
| L5    | Transport: stdio only; stdout is protocol, logs go to stderr; fail closed on unhandled errors                                                          | `src/mcp/`, `src/cli/`                        | v0.1 scope                                                                                           |

Key rule: the compiled policy is the one source of truth (source section 9.2).
The validator allowlists, masking rules, tool listings and generated grants all come from it.

---

## 4. Folder tree and module boundaries

```
pg-guard-mcp/
  PLAN.md                      <- this file
  README.md
  LICENSE
  SECURITY.md
  CONTRIBUTING.md
  CODE_OF_CONDUCT.md
  CHANGELOG.md
  package.json
  pnpm-lock.yaml
  tsconfig.json
  eslint.config.js
  vitest.config.ts
  .dependency-cruiser.cjs
  .github/workflows/          <- ci.yml (checks + integration), release.yml (npm publish with provenance)
  docs/
    source-plan.md            <- Claude's plan, unchanged
    threat-model.md
    security-review-checklist.md <- M7 review list, results and findings
    architecture.md
    security-design.md
    policy-reference.md
    function-allowlist.md     <- generated from config
    attack-catalogue.md       <- generated from tests/attacks
  src/
    index.ts                  <- CLI entry (start, config check, generate-grants, audit verify|summary)
    cli/                      <- argument parsing and command wiring only
    config/                   <- config schema and validation               (pure: no network, no pg)
    loader/                   <- read config and secret files from disk     (only file reader)
    policy/                   <- compile config into one frozen policy object (pure)
    sql/validator/            <- parse and default-deny AST walk, resolver, rules (pure)
    masking/                  <- mask strategies and origin check             (pure)
    sanitize/                 <- string cleaning and truncation               (pure)
    db/                       <- pg Client, executor, startup self-checks     (only module that imports pg)
    audit/                    <- JSONL writer, chain, verify, summary         (only module that writes files)
    mcp/                      <- three tools, schemas, annotations            (only module that imports the MCP SDK)
    logging/                  <- pino with redaction
  tests/
    unit/
    integration/              <- Testcontainers with real PostgreSQL
    attacks/                  <- attack catalogue YAML (written first, in M2)
    property/                 <- fast-check
    mcp/                      <- in-process SDK client tests
    support/
  scripts/                    <- demo replay (demo.js) and docs generator (generate-docs.js)
  demo/                       <- compose.yaml, init.sql, demo config: synthetic database for `pnpm demo`
```

Hard module rules (enforced by `dependency-cruiser` in CI, source section 9.1):

- `config`, `policy`, `sql/validator`, `masking`, `sanitize` are pure:
  no network, no filesystem, no `pg`, no SDK imports.
- Only `db/` imports `pg`. Only `loader/` reads config and secret files, and only `audit/` writes files.
  Only `mcp/` imports the MCP SDK.
- Clock, logger, random source and DB client are passed in (dependency injection).
- No global mutable state. The compiled policy is deeply frozen.

Start M0 with the folders that exist at that point. Add a folder when its milestone starts.
Do not create empty folders for later milestones.

---

## 5. Design rules (how we write the code)

Use the same rules as the skill in memory (Virtual Dressing Room): SOLID from the first line,
patterns only where they fit, clear names, short functions, exact edge-case handling.

SOLID, applied here:

- **Single responsibility:** one module, one job. Validator never touches the network. Executor never parses SQL.
  Audit never changes a decision.
- **Open for extension, closed for change:** add a new tool, mask strategy or DB client as a new file or class.
  Do not edit old working code for each new case. Contracts sit at the borders.
- **Liskov substitution:** any mask strategy behaves the same for the caller.
  The test DB client and the real client give the same result shape.
- **Interface segregation:** small contracts. Separate "validate", "execute", "mask", "audit".
  No one big "do everything" object.
- **Dependency inversion:** the pipeline depends on our own types and contracts.
  `pg`, the MCP SDK, the clock and the random source sit behind them.

GoF patterns that fit (use, do not force - say why in a code comment):

| Pattern        | Where                                                                                                                | Why                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Strategy       | Mask strategies (`redact`, `partial`, `null`)                                                                        | Each is a small class with one `mask(value)` contract.            |
| Adapter        | Audit sink (file, second checkpoint sink) and DB client wrapper                                                      | Lets tests swap the real file or socket without changing callers. |
| Chain of rules | Validator rules (one rule object per concern: relation, column, type, function, operator, masked column, complexity) | Default deny; each rule is tested alone; new rule = new file.     |
| Builder        | Policy compiler                                                                                                      | Builds the frozen policy step by step, then freezes it.           |
| Factory        | Safe error mapping by SQLSTATE class                                                                                 | One place that turns DB errors into safe codes.                   |

Do not add: Repository, Observer or pub-sub in v0.1. The server has no list storage, and a single process with a
request/response flow does not need events yet. Add them in v0.2 only if a real need appears.

Accuracy rules:

- Default deny. Anything not explicitly allowed is rejected.
- Fail closed. Any internal error becomes a refusal, never an unchecked query.
- The original SQL text is executed unchanged. Never run rewritten or normalised SQL.
- Check edge cases: missing joints of the AST (parser omits default fields), look-alike identifiers,
  empty input, lost DB, oversized cells.
- Hot path: no per-frame re-reads of files. Load the policy once. Do not parse JSON for large cells.
- Errors are handled near the cause. No empty catch blocks.
- Do not refactor code that is not part of the task.

---

## 6. Security plan

Security is a first-class requirement from the first task. Before each task, write down:
where can an attacker break in, send bad data, or make the system do harm?

Source section 2 maps threats T1 to T12 to layers. Source section 9.1 tags each threat as
**L0-provable** (the role alone stops it) or **L1-dependent** (only the validator stops it).
That tag drives the test matrix (source section 11.2).

OWASP Top 10 for LLM Applications in this project:

| Risk                             | How we reduce it                                                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prompt injection                 | Cannot be prevented. L3 frames data as untrusted; static tool text; sanitise control and bidi characters; small output. Documented in README.                                |
| Sensitive information disclosure | L0 column grants, L1 column policy, strict masked-column rules (no filter, sort, group or compare), L3 masking and origin check, safe error messages.                        |
| Excessive agency                 | Read-only role, one `SELECT`, no write path at all, fixed tool set.                                                                                                          |
| Unbounded consumption            | Role timeouts and `work_mem`; `SET LOCAL` timeouts; Node deadline; socket byte counter; row, cell and output caps; concurrency limit; function allowlist without amplifiers. |
| Supply chain                     | Lockfile, exact pins for security-critical packages, Dependabot/Renovate, pinned Actions SHAs, npm provenance (source section 10).                                           |

OWASP Top 10 (classic) in this project:

- **A01 Broken access control:** L0 grants; L1 relation and column allowlists; tool inputs are only names and SQL.
- **A02 Cryptographic failures:** TLS `verify-full` by default to PostgreSQL; audit HMAC key from env or file.
  No hardcoded secrets. No custom crypto.
- **A03 Injection:** parser-based AST validation, never regexes on raw SQL; original text is run only after L1;
  extended protocol forces one statement; fixed parameterised metadata queries on a separate path.
- **A04 Insecure design:** layered defense; single process assumption stated; config load-once (no hot reload).
- **A05 Security misconfiguration:** strict config schema, file permission check, empty policy refused,
  no debug output, stdout reserved for protocol, safe error mapping.
- **A07 Authentication failures:** the DB password comes from an env variable, a password file, or the `pg` driver's `PGPASSWORD` fallback (node-postgres does not read `PGPASSFILE`; client certificates are not in the v0.1 config schema).
  v0.1 has no user login. No secrets in config examples, logs or audit records.
- **A08 Data integrity:** config and catalog data checked at startup; audit chain keyed; `sqlText` hashes for
  unparseable input.
- **A09 Logging failures:** pino with redaction; every reject has a reason code and time; result data and
  secrets never logged; a log line cannot crash the server.
- **A10 SSRF:** no URL fetching. v0.1 talks only to the configured database.

Security rules of work:

- The attack catalogue is written before the validator and the executor (M2, M3).
- A test must back every README claim about what is blocked.
- Do not weaken a check to make a test pass.
- A risk that is not handled yet is named in the reply and in this file.
- Explain a security term in a few simple words the first time it is used.

---

## 7. Milestones

Work one milestone at a time. Do not build later milestones early.
For each milestone: state the plan in one short sentence, make the edits in one batch, run the smallest
check that covers it, look at the result, then update the status table below.

| #   | Milestone                  | Main outputs                                                                                                                                                                                                                                                                           | Done when                                                                                                                                                            | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M0  | Foundation                 | pnpm; repo files; TS strict; ESLint, Prettier, Vitest; dependency-cruiser rules; CI skeleton; LICENSE; `SECURITY.md`; first `docs/threat-model.md`; verify-first tests for the `[VERIFY]` list that need no DB                                                                         | `pnpm lint`, `pnpm typecheck`, `pnpm test` pass; dependency-cruiser blocks a test violation; CI green                                                                | done locally (2026-12-19). CI green on Node 24 and 26 since 2026-12-21                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| M1  | Config and policy compiler | Zod schema (unknown keys fail); loader with file permission check and secret sources; `policy/compile.ts` frozen object; `config check`; `generate-grants`; unit tests                                                                                                                 | Grants and validator data come from one compiled policy; bad configs (unknown key, empty policy, world-writable file) are refused; tests pass                        | done locally (2026-12-19). The generated grants SQL now runs against a real PostgreSQL 18 role in the M3 integration tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| M2  | SQL validator              | Parser integration with the pinned parser; default-deny walk on node types and fields; relation and column resolution; whole-row, type, function, operator rules; masked-column rules; complexity limits; reason codes; **attack catalogue first**; property tests; first mutation run | Every attack case is rejected with the expected reason code; allowed cases pass; mutation score recorded                                                             | done locally (2026-12-21). Catalogue has 179 cases (138 reject, 41 allow). Coverage 98.1% statements / 96.52% branches. Mutation score 80.94% on `src/sql/validator/validator.ts` only; details in `docs/verify-log.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| M3  | Database layer             | Startup self-checks; executor (one new client per request, forced extended protocol, read-only transaction, `SET LOCAL`, Node deadline, socket byte counter, row cap); safe error mapping; driver pin tests; Testcontainers tests on PG 16 to 18; L0-provable bypass tests             | Driver pins hold (for example `SELECT 1; SELECT 2` fails with the validator bypassed); L0-provable attacks leave the database checksum unchanged                     | done locally (2026-12-21). 43 unit tests and 27 integration tests. Driver pins hold: only the extended protocol rejects `SELECT 1; SELECT 2`. L0 bypass leaves the row checksum unchanged. V6 bad-certificate and wrong-hostname checks are done in `tests/integration/tls.test.ts`. Self-checks run live on PostgreSQL 16, 17 and 18 (`tests/integration/self-check.test.ts`, 2026-12-25).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| M4  | Masking and result checks  | Mask strategies; origin tracking from the AST; result-origin second check with `INTERNAL_POLICY_MISMATCH`; sanitiser (control, bidi, zero-width, tag block); inference-resistance tests                                                                                                | Masked columns are masked through aliases; forbidden positions are rejected; origin mismatch drops the result; sanitised cells pass tests                            | done locally (2026-12-21); reviewed 2026-12-22. 17 new attack cases (catalogue 196). 39 new unit tests; 33 integration tests pass on PG 16 to 18. V8 confirmed: tables and views report ids. Review fixes: unpredicted column source rejected without a snapshot; line and paragraph separators replaced; `keepDomain` with `keepFirst`/`keepLast` refused. Wired into the request pipeline in M6.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| M5  | Audit log                  | Write-ahead JSONL writer; one serialised writer; keyed HMAC chain; checkpoints; `audit verify` and `audit summary`; fail-closed when the started record cannot be written; redaction tests                                                                                             | Verify detects edits and reordering; a checkpoint catches tail truncation; no secret appears in any log; concurrent requests keep a valid chain                      | done locally (2026-12-22). 24 attack cases in `tests/attacks/audit/` written first. 51 new unit tests; `pnpm check` passes (447 passed, 2 skipped). Wired into the request pipeline in M6; see `docs/verify-log.md` for limits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| M6  | MCP server (stdio)         | Three tools (`list_tables`, `describe_table`, `query`) with strict Zod schemas, output schemas, annotations; deterministic order; `server/discover`; `ttlMs`/`cacheScope`; static tool text; in-process client tests; manual test with one client                                      | Spec 2026-07-28 behaviours pass in-process tests; an end-to-end attack gets a safe refusal and the expected audit records; manual client test recorded               | done locally (2026-12-22). Validator, executor, masking and the audit writer are connected in `src/pipeline/`; `start` serves the tools over stdio. 47 new unit tests; 5 new integration tests on PostgreSQL 18, including a spawned stdio client. All three tools are audited, and requests rejected by the SDK input schema get a `rejected` audit record (`INVALID_INPUT`) through `tools/call` middleware. `pnpm check` passes (502 passed, 2 skipped); integration passes (38 tests). Pino logging is done on 2026-12-24 (see section 13 item 17). Not done: manual test with Claude Desktop or Claude Code.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| M7  | Hardening                  | Nightly fuzz loop; mutation gate; load smoke test; parser/server differential on PG 16 to 18; review checklist for security-sensitive modules; fix findings                                                                                                                            | Coverage >= 90% with every validator branch; mutation >= 80% on validator; no leaks in load test; differential shows no accepted statement is rejected by the server | done locally (2026-12-24) and pushed (2026-12-25); earlier parts pushed (2026-12-22; CI green per the maintainer). Security review checklist in `docs/security-review-checklist.md`; 7 findings fixed with tests (GROUP BY alias, pinned search path, deadline for connect, loader open-handle read, audit file mode check and short-write loop, metadata client error listener). Coverage gate in CI, mutation gate over all validator files (80% break), nightly fuzz workflow, V6 TLS checks and parser/server differential on PG 16 to 18 are done. Load smoke test is done in `tests/integration/load.test.ts` (2026-12-24, reviewed 2026-12-25): 3 rounds of 100 concurrent requests plus 10 warmup on PG 18; peak sessions stay at or below `maxConcurrent`, sessions and TCP sockets return to baseline, heap/RSS growth stays under smoke-test limits, and the audit chain verifies with exactly 500 request records plus 5 checkpoints. Pre-release mutation run on 2026-12-25: 80.23% (pass; break at 80%), 3060 mutants in 35m47s (section 13 item 23).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M8  | Demo, docs and release     | `pnpm demo` with synthetic data and attack replay; GIF; README; threat model, security design, policy reference; generated catalogue and function allowlist; release v0.1.0 with npm provenance; launch article                                                                        | Definition of Done (source section 16) is met; a new user goes from install to working server in under 10 minutes                                                    | done and pushed (2026-12-22 to 2026-12-25). `pnpm demo` runs on Docker PostgreSQL 18 with synthetic data, replays all 200 catalogue cases (153 rejected by L1, 47 allowed, 17 of 17 L0-provable stopped with the validator bypassed), shows masked rows and verifies the audit chain. README rewritten (quick start, layers, tools, limits); `docs/architecture.md`, `docs/security-design.md`, `docs/policy-reference.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, issue/PR templates and `.github/workflows/release.yml` (OIDC provenance) added; `pnpm docs:generate` / `docs:check` keep `docs/attack-catalogue.md`, `docs/function-allowlist.md` and the README attack summary current; CI now runs `docs:check`. Demo found and fixed two validator defects: expression output names and base origins through derived tables/CTEs (a must-pass query used to fail with `INTERNAL_POLICY_MISMATCH`). `pnpm check` passes (525 passed, 3 skipped); integration passes (217 tests on PostgreSQL 16, 17 and 18). V6 checks, the parser/server differential, the load smoke test, the fuzz workflow file and the self-checks on PostgreSQL 16 and 17 are done (see M3, M7 and section 13). Supply-chain gates in CI were added on 2026-12-25 (see section 9). Still open: npm publish with provenance and the `v0.1.0` release tag/GitHub release (maintainer), the manual desktop MCP client test, the demo GIF, the launch article and directory submissions. Dependabot ignores TypeScript major updates until typescript-eslint supports TypeScript 7 (section 13 item 21). `CHANGELOG.md` is dated 2026-12-25; release workflow review and blockers are in section 13 item 22. |

Order rule from the source plan: attack cases are written before the code they test (M2, M3, M4).

---

## 8. Verify-first list (do not assume library behaviour)

The source plan marks these items `[VERIFY]`. Each one gets a small test that pins the real behaviour.
If reality differs from the source plan, tell the user and record the difference in this file.

| #   | Item                                                                                                                                                        | Milestone                                                                                                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1  | Node.js release table: v24 and v26 are LTS in December 2026                                                                                                 | M0 - **done**: v26 Active LTS, v24 Maintenance LTS, v22 Maintenance LTS                                                                                                             |
| V2  | MCP TypeScript SDK v2 package names, spec 2026-07-28 support, and whether Zod is a peer dependency                                                          | M0 done (packages 2.6.0, spec 2026-07-28 confirmed, Zod is a direct dependency); SDK API details in M6                                                                              |
| V3  | `libpg-query` dist-tag per PostgreSQL major; which features exist in the chosen build                                                                       | M0 done (PG18 tag = 18.3.0); M2 done (exports `loadModule`, `parseSync`, `parse`, `fingerprint`, `normalize`, `scan` and sync variants)                                             |
| V4  | `pg` protocol choice for `query(text)` and `query(text, [])`; `pg-cursor` uses the extended protocol; stacked statement is rejected with validator bypassed | M3                                                                                                                                                                                  |
| V5  | Counting stream passed to `pg` for socket byte accounting                                                                                                   | M3                                                                                                                                                                                  |
| V6  | `ssl` settings really verify certificate and hostname (bad-certificate and wrong-hostname tests)                                                            | M3                                                                                                                                                                                  |
| V7  | `transaction_timeout` support on PostgreSQL 17 and later                                                                                                    | M3                                                                                                                                                                                  |
| V8  | Result field metadata `tableID` and `columnID` availability and behaviour for views                                                                         | M4 - **done**: tables report the table OID, views report the view OID, expressions report 0 (PG 16 to 18)                                                                           |
| V9  | `server/discover` provided by the SDK; `resultType`, `ttlMs`, `cacheScope` behaviour                                                                        | M6 - **done**: `serveStdio` and `createMcpHandler` answer `server/discover`; a pinned 2026-07-28 client negotiates `modern`; `cacheHints` sets `ttlMs`/`cacheScope` on `tools/list` |
| V10 | `pino` version and behaviour: redaction paths, custom timestamp, `safe`, and a throwing stream                                                              | M6/M7 - **done**: `pino` 10.4.0; redaction covers top-level and one nested level; a throwing stream throws out of pino, so each log call is wrapped in `try`/`catch`                |

---

## 9. Quality gates (CI)

- lint, typecheck, unit tests, integration tests with Testcontainers on PostgreSQL 16, 17 and 18
  (Node 24 and 26), coverage >= 90% lines, every validator rule branch covered.
- mutation testing on the validator: score >= 80%.
- dependency-cruiser boundary check; `pnpm audit` / OSV-Scanner; CodeQL; gitleaks; license check; build.
- release: npm publish with provenance, signed tags, branch protection, 2FA.
- Nightly: seeded, time-bounded mutation fuzz loop over the validator (M7).

Status (2026-12-25): CI runs lint, format check, typecheck, unit tests with the coverage gate,
boundaries, build, docs check, integration on PostgreSQL 16 to 18, Dependabot (`.github/dependabot.yml`),
CodeQL (`.github/workflows/codeql.yml`), a gitleaks secret scan (`.gitleaks.toml`), a supply-chain job
(`pnpm audit --audit-level=high` and `pnpm run check:licenses`; allowlist in
`scripts/check-licenses.js`) and all Actions are pinned to commit SHAs. The release workflow runs the
audit and license check before publish. Confirmed on GitHub on 2026-12-25 (push to `main` and
Dependabot pull requests): CI, CodeQL, the gitleaks secret scan and the supply-chain job pass.
On `main` at `9a3c124` (2026-12-25, after Dependabot PR #1 and PR #3 were merged) all 6 checks pass:
Checks (Node 24), Checks (Node 26), Integration (PostgreSQL 16, 17 and 18), Secret scan (gitleaks),
Supply chain (audit and licenses) and CodeQL.
Dependabot ignores TypeScript major updates because typescript-eslint 8.x does not support
TypeScript 7 (peer range `>=4.8.4 <6.1.0`).
After release:

- Fix the 6 moderate `pnpm audit` advisories in the dev-only Stryker dependencies (`qs`, `minimatch`).
  The CI audit gate fails on high and critical only; these packages are not in the shipped package.
- Add OSV-Scanner as a second advisory source (`pnpm audit` covers npm advisories now).
- Revisit the TypeScript 7 major update when typescript-eslint supports it (tracking issue
  `typescript-eslint/typescript-eslint#10940`). Dependabot ignores TypeScript major updates for now.
- The gitleaks action needs a `GITLEAKS_LICENSE` secret only for repositories owned by an
  organization account; this repository is under a personal account.

The mutation gate stays a manual `pnpm mutation` run before release (last score 80.23% on
2026-12-25, pass; break at 80%); it is not in CI because a run takes about 30 to 36 minutes. Branch protection, signed tags and 2FA are repository
settings to confirm before release. The first publish (`v0.1.0`) needs the `NPM_TOKEN` secret:
npm trusted publishing can be set up only after the package exists on npm. After the first
publish, configure the trusted publisher and remove the token (section 13 item 22).

Full list: source section 10 and section 11.

---

## 10. Risks and how we handle them

| Risk                                                   | Effect                            | Response                                                                                                      |
| ------------------------------------------------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| API drift in MCP SDK v2 and spec 2026-07-28            | Rework in M6                      | Verify in M0 (V2); keep all SDK use inside `src/mcp/`; pin the SDK version.                                   |
| Parser (WASM) behaviour differs from PostgreSQL        | Validation gap or false rejects   | Default deny on fields; differential tests on PG 16 to 18; refuse if server major is newer than parser major. |
| Driver protocol behaviour differs from the source plan | Stacked-statement or byte-cap gap | Pin tests in M3 before building on the driver (V4, V5, V6).                                                   |
| Vendor and operator misconfiguration of the DB role    | L0 boundary weaker than expected  | Startup self-checks; generated grants; documented limits; honesty about L1-dependent threats.                 |
| Windows dev host differs from Linux CI                 | Tests pass locally, fail in CI    | Use Docker for the test DB; keep scripts portable; check CI early in M0.                                      |
| Scope creep from v0.2 items                            | v0.1 never ships                  | The deferred list (section 12) is closed for v0.1. Ask before adding anything.                                |
| Mutation and fuzz runs are slow                        | CI waits                          | Run mutation on validator only; fuzz nightly, seeded and time-bounded.                                        |

---

## 11. Open questions for Joseph (with proposed defaults)

These come from source section 14. Proposed defaults let us start M0 without waiting.

| #   | Question                                                        | Proposed default                                             | Needed by |
| --- | --------------------------------------------------------------- | ------------------------------------------------------------ | --------- |
| Q1  | Final project and package name? License?                        | **Answered:** `pg-guard-mcp`, Apache-2.0                     | M0        |
| Q2  | GitHub account or organisation and npm package name to reserve? | **Answered:** GitHub owner `rpchost`, package `pg-guard-mcp` | M0        |
| Q3  | Supported PostgreSQL versions?                                  | Servers 16, 17, 18; parser built for PG 18                   | M2        |
| Q4  | Default `maxRows` 100 and `maxBytes` 64 KB?                     | Yes                                                          | M3        |
| Q5  | Audit `sqlText` default: `full` or `hash-only`?                 | `full` (forensics), option `hash-only` for privacy           | M5        |
| Q6  | Which MCP clients for the README quick start?                   | Claude Desktop and Claude Code, then Cursor                  | M6        |
| Q7  | Hosting for demo and docs site?                                 | None in v0.1; demo runs locally                              | M8        |

---

## 12. Out of scope for v0.1 (do not build)

Source section 1.2 and section 15:

- no write access of any kind, not even behind a flag;
- no HTTP transport, OAuth, per-scope policy profiles;
- no `SELECT *` support, no recursive CTEs, no `generate_series`, no cost guard, no `hash` masking;
- no OpenTelemetry, Docker image of the server, SBOM, Trivy, OpenSSF Scorecard;
- no other databases;
- no resources or prompts; no Roots, Sampling or Logging.

These wait for v0.2 and a new plan.

---

## 13. Next steps

1. Q1 and Q2 are answered: `pg-guard-mcp`, Apache-2.0, GitHub owner `rpchost`.
2. M0 is done: repo skeleton, strict TypeScript and tool configs, dependency-cruiser rules, CI skeleton,
   `SECURITY.md`, first `docs/threat-model.md`, and the V1 to V3 checks in `docs/verify-log.md`.
3. M1 is done: config schema (Zod), loader with file permission and secret checks, policy compiler,
   `config check`, `generate-grants` and their tests. See `docs/verify-log.md` for choices made in M1.
4. M2 is done: attack catalogue (179 cases) written first, then the PG18 parser, default-deny AST walk,
   relation and column rules, masking rules, limits, reason codes, unit, property and AST-robustness tests.
   See `docs/verify-log.md` for parser facts, choices and the mutation result.
5. M3 is done locally: `src/db/` has the executor (fresh session, read-only transaction, fixed `SET LOCAL`,
   cursor fetch, row cap, deadline, byte counter, immediate byte-limit stop), safe error mapping, startup
   self-checks and a separate `MetadataClient` (no raw text parsers). `pnpm test:integration` runs 27 tests
   on PostgreSQL 16, 17 and 18 with Testcontainers. Driver pins hold, and L0 bypass leaves the checksum
   unchanged. V6 bad-certificate and wrong-hostname checks are done in `tests/integration/tls.test.ts`. Self-checks run live on PostgreSQL 16, 17 and 18 (`tests/integration/self-check.test.ts`, 2026-12-25).
6. M4 is done locally: `src/masking/` (strategies, origin check, `prepareResult`), `src/sanitize/`
   (`sanitizeCell`), `src/db/catalog-origins.ts` and result field metadata from the driver. 17 masking attack
   cases were written first. V8 is confirmed on PostgreSQL 16 to 18. Later wired into the request pipeline in M6;
   mutation runs cover the validator only.
7. M5 is done locally: `src/audit/` (canonical JSON, HMAC chain, JSONL file sink, serialised writer,
   verify, summary) and `audit verify` / `audit summary` in the CLI. 24 audit attack cases were written
   first. Checkpoints go to the log and to an optional second sink. Later wired into the request pipeline
   in M6. The file sink does not fsync each record.
8. M6 is done locally: `src/pipeline/` connects validator, concurrency slot, write-ahead audit,
   executor, result check and masking; `src/mcp/` has the three tools and `serveStdio`; `start` runs
   the self-checks and serves over stdio. V9 is confirmed. Pino logging was done later (item 17). Still open: manual test with a
   desktop client.
9. On 2026-12-22 the two M6 audit gaps were closed: `list_tables` and `describe_table` write audit
   records (`started` then `completed`, or one `rejected` record for a refusal), and tool calls
   rejected by the SDK input schema write one `rejected` record with reason code `INVALID_INPUT`
   (through a `tools/call` middleware on the low-level server). CI has a new `integration` job
   that builds and runs `pnpm test:integration` on ubuntu-latest with Testcontainers images for
   PostgreSQL 16, 17 and 18. The job has since run on GitHub and passed for the M7 review work
   (see item 10).
10. M7 started on 2026-12-22: security review checklist in `docs/security-review-checklist.md`. Seven
    findings were fixed: the validator GROUP BY alias bug (masked/denied input column hidden by an
    output alias), the query session search path, the Node deadline for a hanging connect, the
    loader file check/read race, the audit file mode check, the audit short-write check and the
    metadata client error listener. The maintainer pushed this work (commits cc2f79f and 3f82c2f;
    the second one is mislabelled "Implement M8") and CI passed. The other M7 checks were added later
    (items 14 to 18).
11. M8 is done locally on 2026-12-22: `scripts/demo.js` with `demo/compose.yaml`, `demo/init.sql`
    and `demo/pg-guard.config.yaml` (`pnpm demo`); `scripts/generate-docs.js` (`pnpm docs:generate`,
    `pnpm docs:check`, also in CI) for `docs/attack-catalogue.md`, `docs/function-allowlist.md` and
    the README attack summary; full README; architecture, security design and policy reference;
    CONTRIBUTING, CODE_OF_CONDUCT, CHANGELOG, issue/PR templates; release workflow with npm
    provenance. Building the demo ran every must-pass case against real PostgreSQL and found two
    validator defects, both fixed with tests: (a) the validator named every expression `?column?`
    while PostgreSQL reports the function or type name, so allowed queries such as `SELECT
lower(country) FROM customers` failed with `INTERNAL_POLICY_MISMATCH`; (b) the validator
    dropped the base-column origin through derived tables, CTEs and LATERAL, so PostgreSQL reported
    an origin the validator had not predicted and those queries failed the same way. The generated
    grants comment no longer claims `PGPASSFILE` or client certificates, because the `pg` driver
    and the config schema do not support them (the password comes from `passwordEnv`,
    `passwordFile` or `PGPASSWORD`).
    Still open from M8: npm publish and the `v0.1.0` release tag/GitHub release (maintainer step), the
    10 to 15 s demo GIF, the manual desktop MCP client test, the launch article and directory
    submissions.
12. After each milestone: update the status table in section 7 and tell Joseph what changed and what differs from the source plan.
13. On 2026-12-22 the first CI run of the coverage gate failed on two unhandled
    `FileHandle` errors from `tests/unit/audit/writer.test.ts`. Cause: `AuditWriter.open` threw on
    a refused resume (bad chain, different instance id) without closing the audit file it had
    opened. Fix: close the owned sink before the rethrow, with a spy test that checks the close.
    `pnpm test:coverage` now passes with no unhandled errors.
14. On 2026-12-22 three M7 gates were added locally: CI runs the unit tests with coverage
    (`pnpm test:coverage`, thresholds 90% in `vitest.config.ts`), `pnpm mutation` mutates all
    validator files (`src/sql/validator/*.ts` without `types.ts` and `index.ts`, break at 80%,
    JSON report in `reports/mutation/`; run: 80.62% over 6 files in 28m07s), and
    `.github/workflows/fuzz.yml` runs the validator fuzz
    and property tests every night and on demand. At that point the load smoke test was still open; it was added on 2026-12-24 (item 18). The
    parser/server differential on PostgreSQL 16 to 18 is done in `tests/integration/differential.test.ts`.
15. On 2026-12-22 V6 TLS tests were added: `tests/integration/tls.test.ts` (bad certificate,
    wrong host name, and a matching accepted case) with a test CA in
    `tests/integration/fixtures/tls/` and `scripts/gen-test-certs.sh`. The test CA is trusted through
    `tls.setDefaultCACertificates`; no CA option was added to the config.
16. On 2026-12-22 the parser/server differential test was added:
    `tests/integration/differential.test.ts` (159 tests on PG 16, 17 and 18). It checks UTF-8 and
    standard_conforming_strings, the server major is not newer than the parser, every statement the
    validator accepts parses and plans on the real server, and every parse-level rejection is rejected
    by the server. Policy-only rejections are out of scope.
17. On 2026-12-24 structured logging was added: `src/logging/` uses pinned `pino@10.4.0` to write JSON
    lines to stderr (stdout is protocol-only), with ISO time, service `pg-guard-mcp` and redaction of
    secret field names. Every rejection logs `traceId`, `tool`, `reasonCode` and time; SQL text,
    arguments, result rows, database error text and secrets are never logged. Each log call is wrapped
    so a failing stream or a late stream error cannot crash the server; Node streams get an `error`
    listener. `start` passes the logger into the runtime. The
    dependency rule `only-logging-imports-pino` is in `.dependency-cruiser.cjs`. See
    `docs/verify-log.md`.
18. On 2026-12-24 the load smoke test (last M7 gate) was added: `tests/integration/load.test.ts`.
    On PostgreSQL 18 it sends 10 warmup queries and 3 rounds of 100 concurrent requests (60 allowed
    with masking, 40 rejected) through `runQuery` and the real executor. It checks:
    - peak PostgreSQL sessions for the reader role <= `maxConcurrent` (4);
    - all sessions close and Node TCP sockets return to the baseline after the run;
    - heap growth < 64 MiB and RSS growth < 192 MiB after a forced GC (generous smoke-test limits,
      not a benchmark);
    - every allowed query returns the masked rows, every rejected query gets `COLUMN_DENIED`;
    - the audit chain verifies with exactly 500 request records (190 started, 190 completed, 120
      rejected) plus 5 checkpoints (default `checkpointEvery: 100`) and 310 unique trace ids.
      See `docs/verify-log.md`.
19. On 2026-12-25 the load smoke test was reviewed with fresh eyes and simplified: one shared
    session-count query helper, no manual allowed/rejected counters (each result is checked in
    `runLoadRound`), and no duplicate socket assertion. No limit or check was removed.
    `tests/integration/self-check.test.ts` now runs on PostgreSQL 16, 17 and 18: 6 tests per major
    (18 total), including a real `startRuntime` startup and the refusal cases. The startup
    self-checks pass live on all three majors. See `docs/verify-log.md`.
20. On 2026-12-25 the remaining supply-chain gates were added: `.github/dependabot.yml` (npm and
    GitHub Actions, weekly); `.github/workflows/codeql.yml` (CodeQL for JavaScript and TypeScript on
    push, pull request, weekly schedule and manual dispatch); a gitleaks secret scan job in `ci.yml`
    with `.gitleaks.toml` that allows only the test-only TLS keys in `tests/integration/fixtures/tls/`;
    a supply-chain job that runs `pnpm audit --audit-level=high` and `pnpm run check:licenses` (license
    allowlist in `scripts/check-licenses.js`); and all Actions in every workflow pinned to full commit
    SHAs. The release workflow runs the audit and license check before publish. See section 9 for the
    items left for after release and `docs/verify-log.md` for the check results.
21. On 2026-12-25 Dependabot opened its first pull requests after the supply-chain commit. PR #1
    (typescript-eslint 8.76.0 to 8.77.0) and PR #3 (globals 17.15.0 to 17.15.1) passed CI and CodeQL.
    PR #2 (typescript 5.9.3 to 7.1.2) failed CI in the Lint step on Node 24 and 26. Reproduced
    locally on `origin/pr/2`: `pnpm lint` exits 2 with `typescript-eslint does not support TS 7.0.`
    `typescript-eslint@8.77.0` declares the peer range `typescript >=4.8.4 <6.1.0`. The TypeScript 7
    bump must wait until typescript-eslint supports it. `.github/dependabot.yml` now ignores
    TypeScript major updates; PR #2 should be closed. Integration, supply-chain and gitleaks jobs
    passed on that PR. On 2026-12-25 PR #1 and PR #3 were merged into `main`; no pull request is
    open now.
22. On 2026-12-25 `.github/workflows/release.yml` was reviewed before the `v0.1.0` tag. Changes:
    the workflow checks that the tag commit is on `main` (checkout uses `fetch-depth: 0`), the job
    has `timeout-minutes: 20`, and the publish comment now says that the first publish needs
    `NPM_TOKEN` because npm trusted publishing can be set up only after the package exists on
    npm. `CHANGELOG.md` now shows the release date `2026-12-25` instead of `Unreleased`.
    Release blockers left: manual desktop MCP client test; npm account 2FA; set the `NPM_TOKEN`
    secret for the first publish; configure trusted publishing and remove the token after the first
    publish; GitHub branch protection, tag ruleset and signed tags; manual `pnpm mutation` run
    (last score 80.23%, item 23); commit and push the dated changelog and workflow change (done,
    `9a3c124`); PR #1 and PR #3 (merged) and PR #2 (closed); then create the signed `v0.1.0` tag
    and GitHub release on a green `main`. `pg-guard-mcp` is not on npm yet (`npm view pg-guard-mcp` returns 404), so the name
    is free but not reserved.
23. On 2026-12-25 the pre-release `pnpm mutation` run passed (exit 0): score **80.23%** (covered
    81.10%) against the 80% break. Counts: 2446 killed, 9 timed out, 572 survived, 33 no coverage,
    0 errors over 3060 mutants in 6 files; run time 35m47s. Per file: `allowlists.ts` 79.03%,
    `errors.ts` 75.00%, `fingerprint.ts` 60.00%, `limits.ts` 100%, `parser.ts` 100%, `validator.ts`
    80.66%. The score is 0.39 points lower than the 2026-12-22 run (80.62%): `validator.ts` went up,
    while `allowlists.ts`, `fingerprint.ts` and `errors.ts` went down. The margin to the break is
    small (7 detected mutants). No code or test changed in this step. This closes the manual
    mutation blocker from item 22. See `docs/verify-log.md`.
24. On 2026-12-25 Dependabot PR #1 (typescript-eslint 8.77.0) and PR #3 (globals 17.15.1) were
    merged into `main`. The merges are commits `c50525a` (PR #3) and `9a3c124` (PR #1). Local
    `main` is at `9a3c124` and equals `origin/main`; the tree is clean and no pull request is open.
    All 6 checks pass on `9a3c124`: Checks (Node 24), Checks (Node 26), Integration (PostgreSQL 16,
    17 and 18), Secret scan (gitleaks), Supply chain (audit and licenses) and CodeQL. This closes
    the "decide on PR #1 and #3" blocker in item 22. The release blockers that remain are the
    manual desktop MCP client test, npm 2FA and `NPM_TOKEN`, GitHub branch protection, tag ruleset
    and signed tags, then the signed `v0.1.0` tag and GitHub release. See `docs/verify-log.md`.
