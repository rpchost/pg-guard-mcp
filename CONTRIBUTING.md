# Contributing

Thanks for your interest in `pg-guard-mcp`. This project is security-sensitive: changes are
reviewed for what they could weaken, not only for what they add.

## Ground rules

- **Attack cases first.** For a change to the validator, executor or masking, add or update the
  case in `tests/attacks/` (or the matching unit test) **before** the fix, and show that it failed
  before the change. A bug fix needs a test that would fail without it.
- **Security review for sensitive changes.** A change to `src/sql/validator/`, `src/db/`,
  `src/policy/`, `src/audit/`, `src/loader/`, `src/masking/`, `src/sanitize/`, `src/pipeline/` or
  `src/logging/` needs a maintainer security review and a line in `docs/verify-log.md`. Update
  `docs/security-review-checklist.md` when you review a module.
- **Do not weaken a check to make a test pass.** Fail closed: if in doubt, reject.
- **One source of truth.** The compiled policy drives the validator, masking, tool listings and
  generated grants. Do not duplicate allowlists by hand.
- **Every claim in the README must be backed by a test.** Do not add a security claim without one.
- **Generated docs are not edited by hand.** `docs/attack-catalogue.md`,
  `docs/function-allowlist.md` and the summary block in `README.md` come from
  `pnpm docs:generate`; CI runs `pnpm docs:check`.
- **Keep dependencies small.** Ask before adding a runtime dependency. Security-relevant packages
  (`pg`, `libpg-query`, the MCP SDK) are pinned to exact versions.
- **No new scope.** v0.1.0 is a local stdio server. HTTP transport, write access, `SELECT *`,
  recursive CTEs and cost guards are out of scope until v0.2. See `PLAN.md` section 12.

## Development setup

```sh
pnpm install
pnpm check             # lint, typecheck, unit tests, boundaries, build, generated docs check
pnpm test:coverage     # unit tests with 90% thresholds
pnpm test:integration  # PostgreSQL 16, 17 and 18 in Docker (Testcontainers)
pnpm demo              # synthetic database in Docker, attack replay, audit verify
pnpm format            # prettier --write
pnpm mutation          # Stryker mutation run on all validator files (about 30 minutes)
```

Node.js 24 or later and pnpm 12 are required (see `package.json`). The integration tests and the
demo need a running Docker daemon. CI runs on Node 24 and 26 and on PostgreSQL 16 to 18.

## What CI checks

- `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test:coverage` (coverage gate at 90%),
  `pnpm boundaries`, `pnpm build`, `pnpm docs:check` (Node 24 and 26);
- `pnpm test:integration` on ubuntu-latest with Testcontainers (PostgreSQL 16, 17 and 18);
- the nightly fuzz workflow runs the validator fuzz and property tests (`fuzz.yml`).
- `pnpm mutation` is not in CI because it is slow. Run it before you change the validator;
  it fails below a 80% mutation score.

## Module boundaries

`pnpm boundaries` enforces the rules in `.dependency-cruiser.cjs`: no circular imports; only
`src/db/` imports `pg`; only `src/mcp/` imports the MCP SDK; only `src/logging/` imports `pino`;
only `src/audit/` and `src/loader/` use `node:fs`; `config`, `policy`, `sql/validator`, `masking`
and `sanitize` are pure. `tests/` and `scripts/` are outside `src/`.

## Commits and pull requests

- Use Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- One topic per pull request. Describe the security effect of the change.
- Fill in the pull request template, including the tests you ran and any check you could not run.
- Do not commit secrets, audit files, or a real database config.

## Releasing (maintainer)

1. Update the version in `package.json` (and `SERVER_INFO` in `src/mcp/server.ts`), and
   `CHANGELOG.md`.
2. Run `pnpm check` and `pnpm test:integration`.
3. Commit, tag `v<version>`, push the tag, and create a GitHub release for it.
4. The `Release` workflow (`.github/workflows/release.yml`) runs the checks and publishes to npm
   with provenance. The job verifies that the tag matches `package.json` and that the tag commit
   is on `main`.
5. First publish: npm trusted publishing can be configured only after the package exists, so set
   the `NPM_TOKEN` repository secret (an npm granular token with publish access) for `v0.1.0`.
   After the first publish, add the trusted publisher for `rpchost/pg-guard-mcp` and workflow
   `release.yml` on npmjs.com, then remove the `NODE_AUTH_TOKEN` line from the workflow and
   delete the secret.

## Security reports

Do not open a public issue for a vulnerability. Follow [SECURITY.md](SECURITY.md).

## Code of conduct

Participation is covered by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
