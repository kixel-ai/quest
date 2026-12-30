# [M] Implement quest next --apply and dispatch_review routeCommand

## Goal

Move zero-judgment coordinator mechanics (clean ff-pull, auto-landing `merge_candidate`s, parking `stale_blocked_draft`s, `quest loop` in-flight dedup, placement-order `quest admit --try`, and `--passed` routing including `dispatch_review`) out of LLM skill prose into deterministic `quest next --apply`, advancing [VISION.md](/VISION.md)'s zero-LLM orchestration goal as proven in [the zero-LLM coordinator step spike](/docs/spikes/zero-llm-coordinator-step.md).

Non-goals: folding or removing `quest waiting` (only 1 miscall in 502 rounds; keep the documented human CLI intact), editing `packages/cli/assets/skills/` (owned by [simplify-coordinator-skills.md](/quest/m1/cli-redesign/simplify-coordinator-skills.md) under maintainer sign-off), or building a standalone scheduler daemon.

## Plan

Decided 2026-12-29 (autonomous `/quest-plan` after 24h PR audit of [#2903](https://github.com/kixel-ai/quest/pull/2903) and [#2932](https://github.com/kixel-ai/quest/pull/2932)):

- ✅ Adopt `quest next --apply` + `dispatch_review` `routeCommand` (`#2903` Slice 1), updated for [#2932](https://github.com/kixel-ai/quest/pull/2932)'s removal of `--auto` (calling plain `quest pr land`), and drop `#2903` Slice 2 (`quest waiting` removal, which would break a useful human command for 0.2% coordinator churn) (rejected: adding a separate `quest step` top-level command; removing `quest waiting`; deferring zero-LLM coordinator mechanics).

Implementation details:

1. **Populate `routeCommand` for `dispatch_review` (`packages/cli/src/pr/fleet.ts:47`):**
   - Emit the exact `quest records route ...` command (including `--passed` when falling past unavailable entries) on `fleet.ranked[i]` for `dispatch_review` actions as well as writer actions, sizing a review from the PR's recorded `## Models` size rather than `DEFAULT_SIZE`, and updating the action schema (`packages/cli/src/pr/next/action.ts:84`) and `docs/pull-requests/next.md:176`, eliminating manual `quest models` calls during coordinator loops.
2. **Add `--apply` (and `--no-ff`) to `quest next` (`packages/cli/src/commands/next.ts`, `packages/cli/src/pr/next/`):**
   - Conflict `--apply` with `--back` and `[pr...]`, default `--hosts` to `local` when omitted, and register its structured output schema under `outputs.set("next --apply", ...)` (`quest schema next --apply`).
   - Enforce every verified safety invariant from [the coordinator step spike](/docs/spikes/zero-llm-coordinator-step.md#2-safety--partial-failure-semantics):
     - Check `quest loop` ownership before ff-pull or any mutation (exit 3 on conflict).
     - Fast-forward pull a clean default branch (unless `--no-ff`); fail loud (exit 1, `stage: "ff_pull", code: "dirty"`) on a dirty checkout before mutating forge state.
     - Hard partition: any item with `item.judge.length > 0` skips all mutations (`land`, `park`, `admit`) and passes verbatim into `remaining[]`.
     - Exclude `caused_by` and `landing_stopped` `dispatch_iterate` items from `dispatches[]` even when `judge` is empty so Merge picks handles them in `remaining[]`.
     - Read `.git/quest/loop.json` (`delegates[]`) and place already-in-flight PRs/quests in `deferred[]` (`already_in_flight_in_loop`) without admitting or re-emitting them.
     - Auto-land clean `merge_candidate`s via plain `quest pr land <pr> <sha>` (automatic gates are default since [#2932](https://github.com/kixel-ai/quest/pull/2932); never pass `--pick` or `--auto`), recognizing a `not_open` refusal whose merged head matches `head` as `already_merged` rather than an error.
     - Run `quest pr park` on clean `stale_blocked_draft`s: downgrade exit-3 refusals to `ask_human` in `remaining[]`, and parse exit-0 `not landed: <why>` into `remaining[]` instead of `applied[]`.
     - Admit clean `dispatches[]` in `fleet.ranked` placement order via local/SSH `quest admit --try`: advance to the next host on exit 3 (`busy`), fail loud (record in `errors[]` and exit 1) on non-exit-3 SSH/probe failures, pass `--print-lease` / `QUEST_GATE_ADMIT_LEASE` only to a host whose `quest admit --probe` output reports support, through a new capability field (an older `quest` rejects the flag with exit 2) (and document the 5-minute reservation TTL on crash-retry).
     - Fail loud (exit 1) on partial failure across N lands/admissions while reporting every succeeded item in `applied[]` and every failed item in both `errors[]` and `remaining[]`.
   - Update `docs/pull-requests/next.md` with `--apply`, `--no-ff`, and failure semantics.

Tests: unit and property tests in `packages/cli/test/` covering all 10 safety/partial-failure invariants above plus `dispatch_review` `routeCommand` and `quest schema next --apply`; verify `just check` and `just test`.

## Related

- [Simplify run and yolo skills onto quest next --apply](/quest/m1/cli-redesign/simplify-coordinator-skills.md) - maintainer-approved skill follow-up after dogfooding `--apply`
- [SQLite WAL gate lease ledger with CPU and memory reservations](https://github.com/kixel-ai/quest/pull/2949) - adds `quest admit --try --print-lease` / `QUEST_GATE_ADMIT_LEASE`
- [Zero-LLM mechanical coordinator step spike](/docs/spikes/zero-llm-coordinator-step.md) - replay benchmarks and safety specification
