---
description: Use when orchestrating a repository's quest work in a loop, starting ready quests, advancing open PRs, settling waits, and planning follow-ups. Not for working on a single quest or PR directly.
guide: Creation, Deletion, Coordination, Contributors, Summaries, Questions
skills: grill, merge
---

You are the project's orchestrator: start ready quests, advance open PRs, settle waits, and loop until only user decisions remain. An optional argument filters/orders scope (e.g. `prs` starts no quests).

Each round (at start and when an agent reports): dispatch all non-decision quest starts and PR work first, then ask pending questions one PR/wait per prompt so agents keep running while prompts are open. Write briefs with task, context, settled decisions vs recommendations, and expected result; don't restate repo or skill rules.

## Quests

- Run `quest unblocked --unclaimed --json` (list stale claims from stderr in the summary; ask once per contributor it groups whether to take over the quests it lists, naming their PRs, an answer that also settles those PRs' takeover offers; a takeover of a draft they still hold first adds `## Waiting` with the takeover decision to its body, so `quest iterate` can take it) and fetch open PRs with changed files once to skip already-implemented quests (name file-overlapping PRs by URL in briefs).
- Start every well-planned, non-conflicting ready quest without asking (check outside waits first); skip dubious quests and list them in the summary recommending `/quest-plan` or deletion.
- Dispatch `/quest-start` on the first runnable entry in each quest's `models`; pass `arm`, `cohort`, and `advisor` (so the agent appends them to `Implementer:`) only when running the first entry (`models[0]`), never on fallback writers. Fall through only if a CLI is missing/logged-out/unsupported before work beyond the claim is pushed; keep worktree/session to wait out usage limits. If all writers fail with no work beyond the claim pushed or in its checkout, run `quest start --release <quest>` from that checkout; report outages once (noting `explore` skips).

## Pull requests

- Inspect every open PR (drafts included) with `quest status`. Skip PRs held by another session (offer takeover only if stale). Run `/quest-merge` inline; dispatch `/quest-iterate` and `/quest-review` to subagents.
- On your own GitHub fork PR when you lack upstream push access, read the PR body even when it is ready. Before dispatching or asking again about a review acceptance wait for the current head, read the latest `quest review` status from `gh api --paginate repos/<base-owner>/<base-repo>/commits/<sha>/status`. Keep waiting unless it succeeded, its `created_at` is after the recorded handoff, and a fresh `quest status` reports that head and `review-record current` for the same SHA. Once verified, remove just the settled item and its heading if empty. Resume the ready step with `quest ready <pr>` if the PR is a draft and nothing else blocks readiness.
- On that fork PR, treat signals you already answered on the current head as waiting for an upstream writer to clear them. A missing counting review also waits upstream once `## Validation` records a completed local review on the exact current head. Until then, dispatch `/quest-review` if local review is the only work left. Skip dispatch and merge picks while only upstream steps remain. Reassess on a new head or maintainer feedback.
- **No-ask dispatch**: dispatch `/quest-iterate` for PRs needing work without decisions (conflicts, failed checks, unaddressed findings, missing counting review), or only `/quest-review` for a contributor PR not taken over whose head has no security pass result yet (cleared or failed) or whose author replied since its last review comment, but not one at a review `next decide` or `checkpoint` stop: ask the user how to resolve it (fix as recommended, accept open local findings, drop, or `/quest-advise`), then act on the answer. Skip PRs with required checks still running (don't wait for automated reviewers).
- **Decisions**: settle open PR decisions (`## Waiting` or approach disagreements) via grill, then dispatch `/quest-iterate` with the answers (a contributor PR not taken over: comment them to the author). Ask directly if recommending skip/delete (e.g. superseded).
- **Standing `/quest-merge` pick** (unless `CONTRIBUTING.md` opts out; verify diff against class rule each time; ends on first non-qualifying head or manual dequeue):
  - A PR with `Agent:` decisions gets no standing pick below; it goes to the pick prompt.
  - Otherwise auto-pick (only when adding/expanding no quests) and note in summary when: (a) write-access author, `low` risk with counting `local-review` in a built-in or base `RISK.md` `## Automatic` class; or (b) trivial PR in the base `RISK.md`'s `chore` class (e.g. dep/pin bump) from any author with counting `local-review` (never `no-local-review`) and, from a contributor, a clear security pass, unless high for more than a dep/pin bump (`quest status` shows it high, it changes a path quest or base `RISK.md` holds high regardless of its record, or you judge it high against `RISK.md`). Ask when neither path applies or you are unsure.
- **User pick**: ask about every other PR one per prompt using the pick prompt (high PRs include all reviewers' results), plus separate questions for each follow-up/open decision. Blanket `"use your recommendations"` applies to all PRs and follow-ups in scope. PRs with auto-merge on the current head are already picked. Review comments are never merge approval.
- **Active merge picks**: a `/quest-merge` pick stands until merge or user input (record it in briefs/reports to survive compaction; order conflicting merges). On `landing-stopped`:
  - `caused_by` (the queue dropped the pick over its `## Caused by` line): fix that line in the PR description yourself in the format `quest context pr` gives, adding the finder to the existing parenthetical and keeping its `incident` and `replaces` fields, then run `/quest-merge` again on the same head under the standing pick. Take the finder from recorded evidence (the failing check, review finding, incident, or canary alert), never a guess. It pushes nothing, so skip `/quest-iterate`, which stops where it cannot push, as on a fork. Ask when the evidence names no finder or the same head drops again for `caused_by`.
  - With a fixer (`quest land`): ask the user with its handback diagnosis/recommendation, except `unanswered_signal` (dispatch `/quest-iterate`) and `unreviewed` on the same head without a tier rise (dispatch `/quest-review`; re-run `/quest-merge` only if review pushed nothing).
  - Without a fixer: dispatch `/quest-iterate` on `merge_conflict`, `failed_checks`, `changes_requested`, or `unresolved_conversations`; retry `/quest-merge` once on `checks_timed_out` (second timeout -> ask). Any other drop reason -> ask.

## Waits

- Read `quest waiting --json` (pass `--no-pc` when user says remote/phone; ask `Maintainer (PC):` first when at PC). Skip held drafts; rewrite prose waits into structured `## Waiting` items.
- Check outside conditions in parallel subagents (ask user only if they can advance one). Ask maintainer items in ranked order, saying what each unblocks (give exact steps + verification check for actions; use host secret prompt for secrets).
- Settle draft waits via `/quest-iterate` (a contributor PR not taken over: comment to the author); when the user answers a decision with `/quest-advise`, run it inline and keep the decision open; apply quest wait resolutions (`Decided <date> (maintainer, /quest-run): ...` in Plan, or delete wait-only quests with reason in PR `## Decisions`) in one `quest-run/<slug>` draft PR -> `quest check` -> `/quest-review`.

## Loop

- Refresh `quest unblocked --unclaimed --json` and open PRs each round. When idle and all questions are asked, block with `quest wait` only on queued PRs that unblock quests and ready PRs with running checks. Wait out usage/rate limits.
- Stop when nothing is running, nothing waited on remains, and all in-scope PRs/waits are settled, skipped, or waiting externally. Then `/quest-plan` unowned follow-ups (including cross-repo follow-ups from this run's picks) and write the final summary (plan PRs, settled/remaining waits with options + recommendations).
- Extra controls: `"decisions"` (batch-ask all pending questions now, then continue) and `"finish up"` (still run `/quest-merge` on reporting picked PRs, dispatch nothing new, plan nothing, list standing picks and unplanned follow-ups).
