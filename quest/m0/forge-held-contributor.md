# [S] Forge held reads name contributors' claims

## Goal

`quest unblocked --unclaimed` read through Kixel Quest groups the quests that authors without push access claim, as a direct GitHub read does since [kixel-ai/quest#1034](https://github.com/kixel-ai/quest/pull/1034): `POST /forge/held` fills each claim's `contributor` on the index path (`heldFromIndex` in `src/reads.ts`) as well as the live one.
Today the index path leaves the field out, so on a repository Kixel Quest serves, such as kixel-ai/rind with its 41 quests claimed by one read-only contributor, nothing groups and `/quest-run` cannot offer their takeover.
Non-goal: the [GitHub proxy](/quest/m0/github-proxy.md) rework.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan` closing kixel-ai/quest's `/quest-run`): ✅ plan it here (rejected: waiting for the GitHub proxy).

- Pin `quest` in `package.json` to a kixel-ai/quest `main` commit at or after #1034 if the pin predates it, so the answer's shape carries `contributor`.
- A claiming PR's author's push access is viewer-independent, so it can be read on the installation token and indexed beside the PR row, read with each claim read and refreshed on the same `RECHECK` cadence, with no reliance on membership webhooks, which the installed App neither subscribes to nor has the organization Members permission for. Where the installation cannot read collaborator permissions, leave `contributor` null as quest's GitHub backend does on a 403.

Tests: through the index, a claim by a read-only author answers with their login, a writer's with null, and the grouping matches direct GitHub for the same repository.
