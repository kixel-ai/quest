# [S] Scope quest next WIP budget by --scope and --hosts eligibility

## Goal

Prevent scoped runs (e.g. `/quest-run m1`) and host-constrained runs (`quest next --hosts ...`) from leaving `max_open_drafts` slots unused when higher-ranked ready quests fall outside the requested scope or have no eligible host, while preserving repository-wide PR counts, `max_waiting_prs`, PR actions, and unfiltered priority ordering.

Non-goals: relaxing repository-wide `max_waiting_prs` or `max_open_drafts` counts, filtering open PR actions by `--scope`, or changing `quest unblocked`'s priority ranking.

## Plan

Decided 2026-12-26 (maintainer, `/quest-import`): ✅ add `--scope <path...>` to `quest next`, skip any start whose `fleet.ranked` is empty before applying `max_open_drafts`, and update `packages/cli/assets/skills/run.md` (after a cross-host transcript audit per `AGENTS.md`) to pass path arguments as `--scope` (rejected: adding `--scope` without host-eligibility awareness; having scoped `/quest-run` pass `--no-wip-cap` and enforce draft caps in prose; keeping the skill update optional).

Implementation:

- **CLI flag (`packages/cli/src/commands/quest.ts`)**:
  - Add repeatable/comma-separated `--scope <prefix...>` on `quest next` (accepting milestone/epic/quest paths such as `m1`, `quest/m1`, or `quest/m0/ci/`, normalized against `quest/` and validated loudly on invalid/unknown prefixes or conflicts with positional `[pr...]`/`--back`).
  - Document `--scope` in `quest next --help`, `docs/pull-requests.md`, `llms.txt`, and `quest schema next` (if output metadata changes).
- **Pre-budget start filtering and output contract (`packages/cli/src/pr/next/plan.ts`, `packages/cli/src/pr/fleet.ts`)**:
  - Keep `startRoom(facts)` computing `waiting`, `drafts`, and `room` across the whole repository (unchanged repo-wide WIP accounting) and keep all open PR actions intact.
  - Omit out-of-scope quests entirely before applying `max_open_drafts` when `--scope` is set, so out-of-scope quests neither consume draft slots nor clutter scoped output.
  - When `--hosts` is passed, rank candidate starts through `place()` (`packages/cli/src/pr/fleet.ts`) before capping by `max_open_drafts`: any start whose `fleet.ranked` is empty — whatever the reason (whether `## Hosts`/platform mismatch OR missing, logged-out, or rate-limited reviewers/writers) — does **not** consume a draft slot, while remaining visible in the output with its empty `fleet.ranked` and `fleet.excluded` reasons (matching today's visibility contract).
  - Runnable in-scope starts beyond `room` print as `wait` with `wip_capped` as today. Preserve exact existing ordering and output when neither `--scope` nor `--hosts` excludes a higher-ranked start.
- **Update `/quest-run` skill (`packages/cli/assets/skills/run.md`)**:
  - Per `AGENTS.md`, run a cross-host transcript audit of recent `/quest-run` sessions before editing `packages/cli/assets/skills/run.md` (maintainer explicitly approved this planned skill edit on 2026-12-26). Pass milestone/epic/quest path arguments directly via `quest next --scope ...` instead of running unscoped `quest next` and filtering starts afterward, keeping `packages/cli/test/skills.test.ts` green.
- **Tests (`packages/cli/test/next.test.ts`)**:
  - Reproduce the exact `#2708` case (`max_open_drafts = 1`, 0 open drafts, ready `quest/m0/x.md` and `quest/m1/y.md`): unfiltered `quest next` starts `x` and caps `y`; `quest next --scope m1` omits `x` and starts `y`.
  - Add `--hosts` tests in `packages/cli/test/next.test.ts` covering BOTH a platform exclusion (`x` requires `macos`, `--hosts` only lists a `linux` host -> `x` remains visible with empty `fleet.ranked` + `fleet.excluded`, `y` gets the slot) AND a non-platform exclusion (`x` is `[L]` and no listed host can run its required reviewers/writers, while `y` is `[S]` and runnable -> `x` stays visible with `fleet.excluded` and `y` gets the slot).
  - Verify repo-wide `max_waiting_prs`, repo-wide open draft count, PR actions, and `--no-wip-cap` stay unchanged.
  - Run `just check` and `just test`.

## Closes

- [#2708](https://github.com/kixel-ai/quest/issues/2708)
