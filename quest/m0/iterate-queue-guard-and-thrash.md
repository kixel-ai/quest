# [S] Guard active merge-queue picks in quest iterate and stop writer thrash loops

## Goal

Eliminate avoidable merge-queue cancellations caused by `quest iterate` taking holds or disrupting PRs actively `testing` in the merge queue (122 drops/week in `moq-dev/moq` for disabled auto-merge or mid-build cancellations) and curb unbounded writer retry loops (single-session tails of 183–333 `quest gate` calls) with compaction-proof CLI signals.

Non-goals: enabling agent-host writes to the remote task cache (remote task-cache writes remain CI-only to preserve the trust boundary), editing Codex's `background_terminal_max_timeout` config (already investigated in `docs/spikes/codex-write-stdin-polling.md`, where model-chosen `yield_time_ms` sits below that cap and requires a Codex-side wait coalescing fix), or `packages/land` generator/conclusion fixes (tracked separately in [#2433](https://github.com/kixel-ai/quest/issues/2433), [#2446](https://github.com/kixel-ai/quest/issues/2446), and [#2426](https://github.com/kixel-ai/quest/pull/2426)).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` after fleet forensics showed 97 `auto-merge was disabled` + 25 `ended while building` drops/week in `moq-dev/moq` and writers running 183–333 `quest gate` calls across 10–17 compactions without noticing repeated failures, while `v_cache_repeats` came from workstations intentionally not writing to the CI-only remote task cache): ✅ guard active `testing` queue picks in `quest iterate`, emit compaction-proof repeated-failure notices in `quest gate`, and keep remote task-cache writes CI-only (rejected: opening remote task-cache uploads to local agent workstations; setting `background_terminal_max_timeout` in `quest setup`, dropped per `docs/spikes/codex-write-stdin-polling.md`).

Implementation:

- **Guard active queue picks in `quest iterate`** (`packages/cli/src/pr/hold.ts` / `packages/cli/src/commands/pr.ts`, `packages/cli/assets/skills/iterate.md`):
  - Before taking a hold in `quest iterate <pr>`, inspect the PR's live merge-queue / auto-merge state; refuse (exit 3) when the PR is currently `testing` in the merge queue with no failed check on its current head, naming the active queue state so agents do not disable auto-merge or push mid-build and cancel the candidate.
  - Add a clear escape hatch (e.g. only when the user explicitly requests cancelling or after the queue drops it) and ensure exit-3 refusals in `quest iterate` and `quest ready` print the exact actionable recovery command (such as `--takeover`, `--takeover-ended`, or the valid `## Caused by` template).
- **Compaction-proof repeated-failure notice in `quest gate`** (`packages/cli/src/ci/gate.ts`):
  - Track the last failing `git diff` tree/patch digest per `(workContext, exact command)` in a small standalone state file under `$XDG_STATE_HOME/quest/gate/failures.json` (decoupled from `gate-runs.ts`, which [collapse-gate.md](/quest/m0/collapse-gate.md) deletes); when the same command fails consecutively with an identical tree digest (no code change between retries) or repeats the exact same failure signature without progress, print a concise stderr notice reminding the agent to stop varying blindly and either attack the premise, checkpoint, or ask the user per `AGENTS.md` (advisory notice only, never a hard gate blocking execution, and never referring to retired `quest advise`).
- **Tests**: add unit tests in `packages/cli/test/iterate.test.ts` (or `packages/cli/test/cli.test.ts`) and `packages/cli/test/gate.test.ts` covering active-queue refusal in `quest iterate` and repeated unchanged-diff failure notices in `quest gate`.

## Related

- [Collapse quest gate and supervise into a slot semaphore and scope wrapper](/quest/m0/collapse-gate.md) - removes `gate-runs.ts`
- [Blow up review courtroom, tiebreaker, checkpoint locks, and quest advise](/quest/m0/drop-review-courtroom-and-advise.md) - retires `quest advise`
