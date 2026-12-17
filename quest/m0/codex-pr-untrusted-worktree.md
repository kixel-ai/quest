# [S] Fix Codex 0.178 --pr untrusted worktree stalls without --trust

## Goal

`quest review --pr` runs Codex 0.178 reliably against untrusted detached worktrees without weakening review isolation (never passing `--trust`), shares [#2177](https://github.com/kixel-ai/quest/issues/2177)'s outage error aggregation, and terminates stalled reviewer turns within a bounded timeout.

## Plan

Decided 2026-12-17 (maintainer, `/quest-import` for [#2178](https://github.com/kixel-ai/quest/issues/2178)):

- ✅ Plan `[S]` without `--trust` (rejected: Fold into `#2177` `[M]`, Close as upstream regression).

Isolation constraint: **never pass `--trust`** and never persist a Codex project-trust entry for reviewed worktrees. [kixel-ai/quest#341](https://github.com/kixel-ai/quest/pull/341) and `test/live/review-sandbox.test.ts` enforce that a review runs no candidate-controlled hooks or MCP servers and keeps the read-only sandbox intact.

Implementation guidance:

- **Reproduce on a disposable fixture:** run Codex 0.178 through `quest review --pr`'s exact detached worktree launch path (`packages/cli/src/review.ts` `codexFlags`: `sandbox_mode="read-only"`, `approval_policy="never"`, `--ignore-rules`, `--ignore-user-config`, `project_doc_max_bytes=0`, `skills.include_instructions=false`), recording whether it starts, produces a verdict, exits, or goes idle (without recording credentials or prompts). Determine whether `warning: Untrusted project-local configuration is disabled` is non-fatal noise vs an exit/hang trigger, and identify the exact root cause of the ~55-minute hang.
- **Isolation-preserving launch fix:** fix `--pr` Codex execution using only trusted base or explicit read-only launcher settings (never `--trust`), preserving `#341`'s containment and no-trust invariants.
- **Bounded turn / idle timeout (`packages/cli/src/review.ts`):** `quest review` currently lacks a per-turn/idle timeout on reviewer subprocesses. Add a bounded timeout that cleanly terminates a stalled reviewer turn and classifies idle timeout distinctly from provider cooldown and skipped project config.
- **Outage aggregation:** when a seat stalls or fails and the required reviewer count becomes unreachable, fail fast with exit 3 naming every attempted seat's actual cause, sharing [review-outage-classification.md](/quest/m0/review-outage-classification.md)'s aggregation path.
- **Tests:** fake-CLI tests for idle/stalled reviewer termination, distinct classification of timeout vs cooldown vs untrusted-config warning, and multi-seat outage reporting; live verification via `just review-sandbox` on Codex 0.178 for `#341` containment checks (which runs on a trusted clone) plus a live untrusted detached-worktree `--pr` check (or new case in `test/live/review-sandbox.test.ts`) confirming Codex 0.178 completes without `--trust`.

## Closes

- [#2178](https://github.com/kixel-ai/quest/issues/2178)

## Related

- [Fix review outage classification, fallback aggregation, and short TPM retries](/quest/m0/review-outage-classification.md) - shares review outage error aggregation (parallelizable)
- [Prepare review-sandbox for scheduled weekly and CLI-upgrade runs](/quest/m1/review-sandbox-schedule.md) - live Codex sandbox containment suite
