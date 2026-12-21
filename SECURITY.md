# Security Policy

## Supported versions

| Version | Supported                      |
| ------- | ------------------------------ |
| 0.1.x   | Yes (after v0.1.0 is released) |

v0.1.0 is not released yet. Security reports are welcome at any time.

## Reporting a vulnerability

Do not open a public GitHub issue for a security problem.
Report it privately through GitHub security advisories:
<https://github.com/rpchost/pg-guard-mcp/security/advisories/new>

Include:

- the affected version or commit;
- a short description of the problem;
- steps or a proof of concept to reproduce it;
- your assessment of the impact.

Keep the report private until a fix is released and we agree on a disclosure date.

## What to expect

- We aim to acknowledge a report within 3 business days.
- We aim to give a first assessment within 10 business days.
- We will tell you when the fix is released and credit you, unless you ask us not to.

## Scope

In scope: the pg-guard-mcp server, its config and policy compiler, the SQL validator, the executor,
masking, the audit log, and the generated database grants script.

Out of scope: problems that need a compromised host, a malicious database administrator, or a
vulnerable PostgreSQL server. See [docs/threat-model.md](docs/threat-model.md).

## Known limits

Some limits are by design. Read "What this does not protect against" (in the README when it is
published) and [docs/security-design.md](docs/security-design.md) before reporting.

Prompt injection in the LLM cannot be stopped by this server. The server limits the blast radius,
not the intent. A server is not a replacement for database permissions: the restricted database role
is the primary boundary for everything it can express.
