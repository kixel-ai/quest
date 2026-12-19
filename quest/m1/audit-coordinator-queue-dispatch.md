# [S] Audit coordinator dispatch pauses behind queued PRs

## Goal

Audit the 2026-12-12 to 2026-12-19 under-utilized `/quest-run` and `/quest-yolo` coordinator transcripts across hosts to isolate why coordinators paused independent unblocked quest dispatch behind queued PRs—separating real coordinator dispatch pauses from `#2238` merge-queue wedges, `#2124` host CPU caps, and explicit dependency blocks—and fix any verified CLI or skill cause (or retire the quest with findings if no bug remains beyond `#2238` and `#2124`).

Non-goals: duplicating the `#2238` contradictory-CheckRun fix or relaxing `#2095` host-compatibility filters and fresh `quest gate admit` reservations.

## Plan

Decided 2026-12-19 (maintainer, `/quest-import`): ✅ Audit-first `[S]` quest (`## Role: advice`) noting that `quest next` does not exist and `quest gate admit` (`packages/cli/src/admission.ts`) already ignores queued PRs, so any edit to `assets/skills/` or `assets/AGENTS.md` requires prior cross-host transcript evidence and maintainer approval per `AGENTS.md` (rejected: closing or deferring until the December 26 audit).

Observed evidence (2026-12-19 weekly mistake audit, [mistake-audit.md](/quest/m1/mistake-audit.md)): possible stalls, status checks, and low-concurrency nudges rose from 9 (7 media, 2 tooling) to 52 (42 media, 10 tooling), with users nudging coordinators that appeared idle while PRs waited in the merge queue. Note that `#2124` (Linux host CPU PSI admission guard) landed in PR `#2152`, and `#2238` (merge-queue wedge on contradictory CheckRun status) is tracked separately.

Implementation steps:
1. **Trace under-utilized coordinator timelines across hosts:** Sample the Dec 12–19 `/quest-run` and `/quest-yolo` coordinator transcripts across host roles (keeping private repository names, typed messages, and individual host identifiers local; publish only anonymous aggregates and public references). For each under-utilized window where a user nudged the coordinator, trace dispatch, claim, `quest gate admit`, `quest wait --land`, and queue events to partition pauses into: (a) `#2238` merge-queue wedges, (b) `#2124` host CPU/memory/gate admission refusals, (c) genuine `## Required` / epic dependency blocks or single-task unprobed remote caps, and (d) actual coordinator dispatch pauses where independent unblocked quests and host capacity were available.
2. **Isolate verified CLI or skill root cause:** Determine whether confirmed pauses came from CLI behavior or output (such as `quest wait --land` entered while ready quests remained, `quest unblocked` / `quest pr list` / `quest status` ambiguity, or `quest gate admit --probe` reporting) or coordinator skill wording (`assets/skills/run.md`, `assets/skills/yolo.md`, or `assets/AGENTS.md`).
3. **Fix or retire from evidence:**
   - If a CLI bug is confirmed, fix it with tests covering a queued PR with no live worker, an independent ready quest, a blocked dependent quest, and a worker actively repairing a queued/dropped PR, while preserving `#2095` compatibility filters and fresh `quest gate admit` reservations.
   - If the verified cause requires editing `assets/skills/` or `assets/AGENTS.md`, record the cross-host transcript evidence and obtain maintainer approval per `AGENTS.md` (leave as a `Maintainer:` decision in draft `## Waiting` if unattended).
   - If the audit confirms all observed pauses were explained by `#2238`, `#2124`, or legitimate dependency/capacity bounds with no separate coordinator bug remaining, document the findings in the PR and delete this quest to close `#2250`.

## Role

- advice

## Closes

- [#2250](https://github.com/kixel-ai/quest/issues/2250)

## Related

- [Reconcile contradictory GitHub CheckRuns](/quest/m0/reconcile-contradictory-check-runs.md) - tracks the `#2238` merge-queue wedge separately
- [Mistake audit](/quest/m1/mistake-audit.md) - source Dec 12–19 stall and low-concurrency nudge counts
