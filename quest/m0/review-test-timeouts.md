# [S] Split multi-run review classifier and checkpoint tests that time out at 20s

## Goal

Eliminate the 20s timeout and mid-git teardown flakes in `test/review-classifier.test.ts` and `test/review-rounds.test.ts` by splitting the packed multi-invocation tests into smaller independent cases while preserving full behavioral coverage.

Non-goals: masking timeouts by raising the 20s caps without splitting the packed multi-invocation tests, or dropping coverage of any classifier fallback or checkpoint rule.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1592](https://github.com/kixel-ai/quest/issues/1592)): ✅ plan in `m0` as active `just test` flake breakage.

Verified on `main`:

- `test/review-classifier.test.ts:183-223` ("a classifier whose turn fails on its login or usage limit, or replies unusably, passes the turn to the next") packs 7 full `quest review --new` CLI invocations (each running git and fake CLIs) into one test with a hardcoded `20_000` ms timeout. When the 20s deadline hits under shared-host load, Bun tears down the temp repo while a `git --attr-source=...` subprocess is still running, producing the line 195 unhandled git error.
- `test/review-rounds.test.ts:932-982` ("a Round 3 checkpoint locks the branch until the user's pick attests each further window of two rounds") packs 13 sequential `quest review` CLI invocations (Rounds 1 through 7, 5 refusal checks, `--new`, and Round 2) into one test with a hardcoded `20_000` ms timeout.

Implementation notes:

- Split `test/review-classifier.test.ts:183-223` into independent, focused test cases (e.g., passing the turn on rejected/limited/unusable primary replies, both-limited reset ordering, missing-CLI fallback, mixed outage reporting, and both-unusable usage error), or move the outcome matrix to a lower-level seam while keeping end-to-end CLI handoff coverage.
- Split `test/review-rounds.test.ts:932-982` so redundant refusal-flag variants (`--size`, `--new`, `--accept`) and `--new` checkpoint reset run in smaller focused cases, while keeping end-to-end coverage of the ordered Round 3 lock, attested Rounds 4-5 unlock, Round 5 re-lock, and zero classifier/reviewer calls on blocked turns.
- Check sibling tests in `test/review-*.test.ts` for similar packed `20_000` ms multi-review loops and verify the split tests pass reliably under single-core pinning (`taskset -c 0`) or injected fake-CLI delay without hitting timeouts or teardown races.

## Closes

- [#1592](https://github.com/kixel-ai/quest/issues/1592)
