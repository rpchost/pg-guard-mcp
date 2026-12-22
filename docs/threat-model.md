# Threat Model - pg-guard-mcp

Status: v0.1.0 (first version in M0, updated for M8). This expands section 2 of
[source-plan.md](source-plan.md). The controls are described in
[security-design.md](security-design.md).

## 1. Purpose and scope

This document lists the assets, the actors, the threats and the layer that must stop each threat.

Scope of v0.1.0: one local process that speaks MCP over stdio and connects to one PostgreSQL
database. HTTP transport, OAuth and network attackers are out of scope for v0.1.0 (v0.2 plan).

## 2. Assets

| Asset | Concern |
| --- | --- |
| Database contents | Confidentiality |
| Database contents | Integrity |
| Database availability | Availability |
| Database credentials | Confidentiality |
| Audit log | Integrity and availability |
| Host and server process | Integrity and availability |

## 3. Actors

| Actor | Capability |
| --- | --- |
| Manipulated or malicious LLM | Controls the SQL text and tool arguments, for example through prompt injection hidden in data, documents or web pages. |
| Malicious end user | Talks to the LLM and tries to make it issue harmful queries. |
| Curious insider | Has limited legitimate access and tries to see more (masked data, other tables). |
| Local attacker with file access | Can read or modify the audit file or config on the host (tamper evidence scope). |
| Network attacker | Out of scope in v0.1.0 (stdio only). Becomes relevant with the HTTP transport in v0.2. |

## 4. Data flow and trust boundaries

```mermaid
flowchart LR
  User(["User"]) --> LLM["MCP client + LLM"]
  LLM -- "tool call (SQL text, names)" --> TB1{{"Trust boundary 1: stdio"}}
  TB1 --> MCP["L5 stdio transport"]
  MCP --> V["L1 Validator (pure)"]
  V -- "rejected" --> A[("L4 Audit log (JSONL, keyed HMAC chain)")]
  V -- "accepted, write-ahead" --> A
  V -- "accepted" --> E["L2 Executor (new pg.Client per request)"]
  E -- "BEGIN READ ONLY, one SELECT, TLS verified" --> TB2{{"Trust boundary 2: TCP/TLS to PostgreSQL"}}
  TB2 --> DB[("PostgreSQL with L0 restricted role")]
  DB -- "raw text rows" --> E
  E --> R["L3 Result handling: origin check, mask, sanitise, frame"]
  R --> A
  R --> MCP
  MCP -- "structured result or safe refusal" --> LLM
```

Trust boundaries:

1. **LLM to server (stdio).** All SQL text and tool arguments are untrusted. L1 validates every
   value. Tool input schemas are strict. Nothing from the LLM is trusted.
2. **Server to PostgreSQL (TCP/TLS).** The database is a trusted service, but the connection uses a
   restricted role (L0) and TLS with certificate and hostname verification by default. The server
   treats database error text, cell values and metadata as untrusted output.
3. **Server to audit file (local filesystem).** One keyed chain per server instance. The HMAC key is
   stored outside the audit file's trust domain (env var or secret file). A local attacker who can
   write the audit file cannot forge records without the key. Truncation is detectable only with
   checkpoints exported to a second sink.

## 5. Threats and the layer that must stop each one

| # | Threat | Examples | Layers | Assurance tag |
| --- | --- | --- | --- | --- |
| T1 | Data modification or destruction | `DROP`, `UPDATE`, `COPY ... PROGRAM`, `WITH d AS (DELETE ...) SELECT` | L0 grants, L1, L2 read-only transaction | L0-provable |
| T2 | Stacked-statement escape from read-only | `COMMIT; DROP SCHEMA public CASCADE;` (a real bypass in an archived reference Postgres MCP server) | L1 one statement, L2 extended protocol, L0 limits the damage | L1-dependent (L0 limits damage) |
| T3 | Session-state leakage between requests | `SET statement_timeout TO 1;` persisting on a reused connection | L2 fresh connection per query, `SET LOCAL` only | L1-dependent (enforced by L2) |
| T4 | Reading forbidden relations or columns | `pg_shadow`, catalog reads, whole-row references, `search_path` hijack, system columns | L0 for tables and columns it can express; L1 for catalogs and the rest | Mixed: tables and columns are L0-provable; catalogs are L1-dependent |
| T5 | Dangerous or SQL-executing functions | `pg_read_file`, `lo_import`, `dblink`, `pg_sleep`, `set_config`, `query_to_xml('select ...')`, `table_to_xml`, `ts_stat` | L1 only (many are executable by PUBLIC, so the role does not stop them) | L1-dependent |
| T6 | Resource exhaustion (server and Node process) | Cartesian joins, huge cells, huge result sets, `repeat('x',1e9)`, slow cursors | L0 role limits; L2 timeouts, deadline, byte accounting; L1 function allowlist | Mixed: time, locks and memory are L0-provable; server-side caps are L1/L2-dependent |
| T7 | Sensitive data disclosure and inference | emails, phone numbers, ordering or grouping by masked values | L1 masked-column rules, L3 masking, result-origin check | L1-dependent |
| T8 | Prompt injection through returned data or metadata | a row or a table comment saying "ignore previous instructions" | L3 framing, sanitisation, static tool descriptions, small output | Mitigation only (not a security boundary) |
| T10 | Credential leakage | DB password in config, logs, errors | env or file secrets only, redaction, safe error mapping | Server design (L1/L2/L4), not a DB grant |
| T11 | Repudiation and log tampering | "the AI never ran that" | L4 keyed, write-ahead audit chain (with documented limits) | Server design (L4), not a DB grant |
| T12 | Supply-chain compromise | malicious dependency or release | Section 10 of the source plan: lockfile, exact pins, provenance | Process control |

Note: T9 is not used in the source plan; the numbering follows the source plan.

Why the assurance tag matters: an **L0-provable** threat is stopped by the database role alone, so
the test matrix proves it with the validator bypassed. An **L1-dependent** threat is stopped only by
the server. The README must say this plainly and must not claim the database role stops it.

## 6. Anti-goals: what this design does not protect against

These limits must appear in the README:

- **Prompt injection cannot be prevented by this server.** If the LLM is manipulated into asking for
  data it may read, the server returns it. The server limits the blast radius but cannot judge intent.
  Result framing is a mitigation, not a security boundary.
- Exfiltration within the allowed scope is possible slowly through many allowed queries. Audit makes
  it detectable, not impossible.
- Inference on masked data is reduced by strict rules but not eliminated (for example `partial` masks
  reveal the kept characters).
- Masked columns cannot be protected by the database (they must be `SELECT`-granted). Their protection
  rests on the validator and on the result-origin check. This is a different assurance level than L0
  and is documented as such.
- PostgreSQL has no per-query memory cap. Resource protection relies on timeouts, size limits and the
  host's limits.
- A compromised host, a malicious administrator, or a vulnerable PostgreSQL server is out of scope.
- Configuration is trusted input: the operator must protect the config file and the secrets. The
  server refuses to start if the config file is group- or world-writable.

## 7. Assumptions

- One MCP client spawns one server process. Each process has its own audit file and audit chain.
- The server process, the host and the audit key storage are not compromised.
- The operator reviews and runs the generated grants script.
- The database server version is in the supported range (16 to 18 by default) and is not newer than
  the SQL parser major version.
- State in memory (concurrency queue, audit chain) is per process. Horizontal scaling is not a v0.1.0
  goal.
