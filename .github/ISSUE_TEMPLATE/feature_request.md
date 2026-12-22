---
name: Feature request
about: Suggest a change that fits the v0.1.0 scope
labels: enhancement
---

## Problem

## Proposed change

## Security effect

Does this widen what the model can read or do? Which layer would enforce it (L0 to L5)?

## Scope check

v0.1.0 is a local stdio server with no write access, no `SELECT *`, no recursive CTEs, no cost
guard and no HTTP transport. Is your request inside that scope, or a v0.2 idea? See `PLAN.md`
section 12.
