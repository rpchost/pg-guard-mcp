# pg-guard-mcp

A security-first [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server for PostgreSQL.
An LLM can query a database only through guardrails: read-only, one validated `SELECT`, allowlisted
tables and columns, masked sensitive columns, resource limits and a tamper-evident audit log.

Status: early development. Milestone M0 (foundation) is done. v0.1.0 is not released yet.
The full README (quick start, architecture, attack catalogue, limits) comes in M8.

- Working plan and status: [PLAN.md](PLAN.md)
- Source technical plan: [docs/source-plan.md](docs/source-plan.md)
- Threat model: [docs/threat-model.md](docs/threat-model.md)
- Verification log: [docs/verify-log.md](docs/verify-log.md)
- Security policy: [SECURITY.md](SECURITY.md)

License: Apache-2.0.
