# [S] Stop putting fork upstream handoffs in PR bodies; derive handoff from quest status

## Goal

Stop instructing non-writer fork PRs to write upstream handoff items (counted-review reminders, attestation requests, `--accept` requests, and clearing signals in `assets/AGENTS.md:95`) into the PR body under `## Waiting`, where `quest review`'s untrusted-body security pass flags agent-directed body text as a `high` finding and removing it afterwards voids body-digest clearance, and derive pending fork handoffs from `quest status`'s live `review-record` / `security-pass` state and review-counting rules instead.

Non-goals: weakening `quest review`'s untrusted-body security pass (`#1036`, `#1629`), having `quest review` mutate contributor PR bodies after review, or removing `bodyDigest` binding from contributor clearance.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1753](https://github.com/kixel-ai/quest/issues/1753)):

- ✅ Remove fork PR-body upstream handoffs (including the `## Waiting` counted-review reminder and other writer-action handoffs) from `assets/AGENTS.md` and matching skill/status guidance, and derive pending fork handoffs from `quest status` (`review-record -` / `security-pass missing`) and live review-counting rules rather than weakening `contributorPrompt` or auto-editing PR bodies (rejected: relaxing `contributorPrompt` to whitelist review-request lines; closing and accepting false lockouts).

Implementation design (`assets/AGENTS.md`, `assets/skills/`, `packages/cli/src/status.ts`, `test/`):

1. **Update fork handoff instructions (`assets/AGENTS.md`, `assets/skills/`):**
   - Remove the instructions telling non-writer fork PRs (`assets/AGENTS.md:95`) to place upstream writer handoffs (counted-review reminders, attestation/`--accept` requests, and clearing signals) into the PR body under `## Waiting`; direct non-writer fork PRs to report those waits in PR comments or let live status surface them instead.
   - Specify in `/quest-run` (`assets/skills/run.md`) and maintainer guidance that fork PRs awaiting a counted review or clearance on the current head are surfaced from `quest status <pr>`'s live `review-record` and `security-pass` lines plus the review-counting rules, rather than relying on `quest waiting` body lines.
2. **Verify `quest status` / handoff visibility (`packages/cli/src/status.ts`, `test/`):**
   - Confirm `quest status` and `quest pr list` / `/quest-run` status summaries visibly surface fork PRs lacking a counted review on the current head without requiring a PR-body `## Waiting` entry, and update any tests asserting the old body-reminder text.

## Closes

- [#1753](https://github.com/kixel-ai/quest/issues/1753)
