# [S] Stop putting fork counted-review reminders in PR bodies; derive handoff from quest status

## Goal

Stop instructing non-writer fork PRs to write a `## Waiting` counted-review handoff line into the PR body (where `quest review`'s untrusted-body security pass repeatedly flags it as a `high` agent-steering finding and removing it afterwards voids body-digest clearance), and derive the missing counted-review handoff from `quest status`'s live `review-record` / `security-pass` state instead.

Non-goals: weakening `quest review`'s untrusted-body security pass (`#1036`, `#1629`), having `quest review` mutate contributor PR bodies after review, or removing `bodyDigest` binding from contributor clearance.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1753](https://github.com/kixel-ai/quest/issues/1753)):

- ✅ Remove the fork PR-body `## Waiting` counted-review reminder from `assets/AGENTS.md` (and matching skill/status guidance) and derive the missing counted-review handoff from `quest status` (`review-record -` / `security-pass missing`) rather than weakening `contributorPrompt` or auto-editing PR bodies (rejected: relaxing `contributorPrompt` to whitelist review-request lines; closing and accepting false lockouts).

Implementation design (`assets/AGENTS.md`, `assets/skills/`, `packages/cli/src/status.ts`, `test/`):

1. **Update fork handoff instructions (`assets/AGENTS.md`, `assets/skills/`):**
   - Remove the instruction telling non-writer fork PRs to add `- Maintainer (action): record a counted review on head <sha>` under `## Waiting` in the PR body.
   - Point maintainers and `/quest-run` to `quest status <pr>`'s live `review-record` and `security-pass` lines for detecting fork PRs awaiting a counted review on the current head.
2. **Verify `quest status` / handoff visibility (`packages/cli/src/status.ts`, `test/`):**
   - Confirm `quest status` and `quest pr list` / waiting summaries surface fork PRs lacking a counted review without requiring a PR-body `## Waiting` entry, and update any tests asserting the old body-reminder text.

## Closes

- [#1753](https://github.com/kixel-ai/quest/issues/1753)
