# [S] Report a base-repository bot's security-pass exemption in quest status

## Goal

`quest status` prints `security-pass exempt` for a PR whose author is a bot and whose head is in the base repository itself, the one case `contributorClearance` trusts without a pass, so no agent reviews a Dependabot, bump, or flaky-test-disable PR only to clear a pass that nothing enforces. Every other PR prints what it prints today.

## Plan

Found reviewing [kixel-ai/quest#1629](https://github.com/kixel-ai/quest/pull/1629) and picked by the maintainer on 2026-12-08 (`/quest-run`). At its head `9a16d064`, `packages/core/src/github/status.ts` sets `securityPass` for every author without write access, and a bot never has it (`canPush` returns false for any bot), so `packages/cli/src/status.ts` prints `security-pass missing` for a bot's in-base head until a review status sits on that exact head. `contributorClearance` (`packages/core/src/github/review-trust.ts`) returns `trusted` for the same PR before it reads any status, so `quest merge --land`, `quest land`, and the land fixer never ask for the pass, while `/quest-run`'s no-ask dispatch starts a `/quest-review` on `security-pass missing`.

- ✅ Add `exempt` to `SECURITY_PASSES` (`packages/core/src/core/forge.ts`) and print it as `security-pass exempt` (rejected: omitting the line as for a writer, which reads the same as a field an older Kixel Quest server never sent, and that must keep reading as `missing`; printing `clear`, which claims a review that never ran).
- ✅ Decide the exemption in one exported predicate that `contributorClearance` and status both call with `{ bot, inBase }`, so the two cannot drift. Status never reimplements the rule.
- ✅ Status takes `bot` from the author's GraphQL `__typename` and `inBase` from repository identity: add `baseRepository { id }` and `headRepository { id }` to the status query and compare ids, never names, with a null `headRepository` (a deleted fork) not in base, matching `pullAuthor`'s REST `head.repo.id === base.repo.id`. A bot's fork head keeps `clear|failed|stale-body|missing`.
- `exempt` is reporting only: the landing paths keep reading `contributorClearance` live, and nothing reads `securityPass` to allow a run or a landing. `securityPass` stays null for an author who can push.
- The value is computed where `securityPass` is today, so the GitHub forge and Kixel Quest's indexed status report it alike. An older server still sends no field, which still prints `missing`.
- Docs and rules: add `exempt` to the `security-pass` row and status text in `README.md` and `quest status --help` (`packages/cli/src/main.ts`), and to the value list in `assets/AGENTS.md`'s `## Contributors` (`security-pass clear|failed|stale-body|missing|exempt`, with `exempt` named as a bot's head in the base repository, which needs no pass). `assets/skills/run.md` dispatches a review only on `missing` or `stale-body` and needs no edit; make `assets/skills/review.md` step 3's skip accept `exempt` as it accepts `clear`.
- Tests (`test/status.test.ts`, beside the existing `security-pass` cases): an in-base bot prints `exempt` with no review status and with a failed one; a bot's fork head and a bot's deleted fork print `missing`; a human contributor's in-base head (possible only after losing write access) prints `missing`; and one table of `{ bot, inBase, writer }` cases asserts status's `exempt` and `contributorClearance`'s `trusted` agree on each.

## Required

- [Contributor security-pass enforcement](/quest/m1/contributor-security-pass-enforcement.md) - adds `securityPass`, `contributorClearance`, and the `security-pass` line this changes
