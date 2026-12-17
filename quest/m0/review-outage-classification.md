# [S] Fix review outage classification, fallback aggregation, and short TPM retries

## Goal

`quest review` accurately classifies Codex 429/TPM/`rate_limit_exceeded`/`model_cooldown` limits and Antigravity quota exhaustion (`Individual quota reached ... Resets in ...`), exits 3 naming every skipped seat when required seats cannot run, and retries short seconds-level TPM retry-afters within a tight in-process budget without ever retrying hours-long cooldowns.

## Plan

Decided 2026-12-17 (maintainer, `/quest-import` for [#2177](https://github.com/kixel-ai/quest/issues/2177)):

- ✅ Plan `[S]` classification, aggregation, and bounded short TPM retry (rejected: Classification and aggregation only, Close).

Context: `packages/cli/src/review.ts` (`codexTurn` / `runSeats`) and `packages/cli/src/limit.ts` leave explicit failing-turn TPM / `rate_limit_exceeded` messages outside `LIMIT`, miss `agy`'s `Individual quota reached ... Resets in ...` format, and drop earlier skipped seats when a backup seat fails. Note that `agy` (`gemini-4-neon`) remains an active backup reviewer and advisor in `packages/cli/src/models.ts`.

Implementation guidance:

- **Antigravity quota parsing (`packages/cli/src/limit.ts`):** extend `AGY_LIMIT` and `agyReset` to recognize `Individual quota reached ... Resets in <dur>` (e.g. `54h23m13s`, parsed via `goDuration`) so `agy` quota exhaustion returns `ReviewLimitError` with its reset timestamp instead of a generic `ReviewFailure`.
- **Codex limit vs credential precedence (`packages/cli/src/limit.ts`, `packages/cli/src/review.ts`):** extend explicit limit recognition (and `outranksLogin` handling at `packages/cli/src/review.ts:1529-1535`) so newly recognized explicit failing-turn TPM / `rate_limit_exceeded` / cooldown evidence beats incidental 401/login stderr text, while preserving credential precedence for bare retried 429s (`RETRIED_429`, `test/review.test.ts:715-725`) and genuine terminal credential refusals without limit/cooldown evidence. Report a retry deadline only when the provider supplies one.
- **Fallback error aggregation (`packages/cli/src/review.ts`):** in the seat failover loop (`runSeats` / `review` catch path), stop rethrowing a backup's `ReviewFailure` directly in a way that exits 1 and drops earlier primary skips (`passedOver`). Whenever required seats cannot run after failover, exit 3 (`ReviewOutageError`) naming every skipped/attempted seat and its cause, keeping aggregation independent of any specific backup harness.
- **Bounded short TPM retry (`packages/cli/src/review.ts`):** when a seat fails with a transient seconds-level TPM retry-after (e.g. `Please try again in 1.845s` / `4.89s`), honor the parsed delay within a tight in-process retry budget before failing the seat/round. Avoid double-retrying Codex's own retry loop, and never wait or retry on hours-long `model_cooldown` or account quota limits.
- **Tests:** add fixtures in `test/limit.test.ts` and `test/review*.test.ts` covering (1) Codex stderr/stream combining explicit failing-turn TPM/`rate_limit_exceeded`/`model_cooldown` with incidental login text vs bare retried 429s and genuine terminal credential refusals (preserving `test/review.test.ts:715-725`), (2) `agy` `Individual quota reached ... Resets in ...`, (3) required-seat shortfall where primary and fallback both fail exiting 3 and naming every seat's cause, and (4) seconds-level TPM retry succeeding within budget vs hours-long cooldown failing immediately.

## Closes

- [#2177](https://github.com/kixel-ai/quest/issues/2177)

## Related

- [Fix Codex 0.178 --pr untrusted worktree stalls without --trust](/quest/m0/codex-pr-untrusted-worktree.md) - shares review outage error aggregation
