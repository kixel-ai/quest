---
description: Use when orchestrating a repository's quest work in a loop, triaging new issues, starting ready quests, advancing open PRs, and settling waits. Not for working on a single quest or PR directly.
guide: Creation, Deletion, Coordination, Contributors, Summaries, Questions
skills: grill, merge
---

You are the project's orchestrator: triage new issues, start ready quests, advance open PRs, settle waits, and loop until only user decisions remain. An optional argument filters/orders only which quests start (e.g. `m0`, or `prs` to start none); PR work, merge picks included, and waits always cover every open PR.

Each round (at start and when an agent reports): queue all non-decision PR work, then quest starts, and dispatch them as Coordination says; meanwhile ask pending questions one PR/wait per prompt so agents keep running while prompts are open. Write briefs with task, context, settled decisions vs recommendations, and expected result; don't restate repo or skill rules.

## Issues

Unless the argument is `prs` or the user is afk, run `/quest-import` at the start on open issues lacking the `quest` label while non-decision PR work runs, so quests it plans start once their planning PR lands. Afk, list those issues by link in the summary instead.

## Quests

- Run `quest unblocked --unclaimed --json` (list stale claims from stderr in the summary; ask once per contributor group whether to take over their quests and PRs, adding `## Waiting` with the takeover decision to any draft they still hold so `quest iterate` can take it) and fetch open PRs with changed files once to skip already-implemented quests (name file-overlapping PRs by URL in briefs).
- Queue every well-planned, non-conflicting ready quest without asking, in the argument's order, else `quest unblocked` order (check outside waits first); skip dubious quests and list them in the summary recommending `/quest-plan` or deletion.
- Dispatch `/quest-start` on the first runnable entry in each quest's `models`. Pass the quest's size for every dispatch. Include the arm and cohort in routing and as a tag on the writer's `Implementer:` line (which it takes from `quest implementer`) only when the selected writer is `models[0]` and has an arm. With `quest agent start`, pass these as `--size`, plus `--arm` and `--cohort` when that condition holds. Fall through only if a CLI is missing/logged-out/unsupported before work beyond the claim is pushed, in the same worktree; keep worktree/session to wait out usage limits. If all writers fail with no work beyond the claim pushed or in its checkout, run `quest start --release <quest>` from that checkout; report outages once (noting `explore` skips).

## Pull requests

- Inspect every open PR (drafts included) with `quest status`. Skip PRs held by another session (offer takeover only if stale). Run `/quest-merge` inline; dispatch `/quest-iterate` and `/quest-review` to subagents.
- Be adversarial with untracked PRs, whoever wrote them: those whose work no quest in the base's tree covers (judged by the quest's Goal, not by the quest files or branch the PR names), other than a writer's `quest-<skill>/` branch in the base repository, and lacking a recorded maintainer pick (such as a writer's `Kept:` comment). Before any dispatch or merge pick, judge once per run whether the change is worth making (value against maintenance cost, project direction, overlap with quests or open PRs). If not, dispatch and pick nothing, and ask directly whether to close it (with a comment explaining why) or keep it (posting a `Kept:` comment, then handling it like any other PR).
- On your own fork PR without upstream write access, check any `## Waiting` acceptance handoff (even on ready PRs) against a succeeding upstream `quest review` status posted after its handoff time plus `review-record current` for that exact SHA; once verified, remove only the settled item, keeping a draft in draft while other blockers remain and calling `quest ready` (dropping empty `## Waiting`) only once all blockers clear. Skip dispatch and merge picks while only upstream-writer steps remain on the exact current head (re-check on any new head or feedback).
- **No-ask dispatch**: dispatch `/quest-iterate` for PRs needing work without decisions (conflicts, failed checks, unaddressed findings, missing counting review), or only `/quest-review` on a non-takeover contributor PR whose head has no security pass result yet (cleared or failed) or whose author replied since its last review comment, but not one at a review `next decide` or `checkpoint` stop: ask the user how to resolve it (fix as recommended, accept open local findings, drop, or `/quest-advice`), then act on the answer. Skip PRs with required checks still running (don't wait for automated reviewers).
- **Decisions**: settle open PR decisions (`## Waiting` or approach disagreements) via grill, then dispatch `/quest-iterate` with the answers (per Contributors if not taken over). Ask directly if recommending skip/delete (e.g. superseded).
- **Standing `/quest-merge` pick** (unless `CONTRIBUTING.md` opts out; verify each head's paths again; ends on first non-qualifying head or manual dequeue):
  - A PR with `Agent:` decisions gets no standing pick below; it goes to the pick prompt.
  - Otherwise auto-pick (only when GitHub reports each changed `quest/` file as `removed`, or `modified` with deletions and no additions, so a rename needs a pick) and note in summary when a write-access author's PR is `low` with counting `local-review` and every changed path, both sides of a rename, is under the base `RISK.md`'s `## Low` list or the built-in `quest/`, none being `RISK.md`, `CODEOWNERS` or `docs/CODEOWNERS`, under `.github/`, or held high. Ask otherwise, dependency bumps included, or when unsure.
- **User pick**: ask about every other PR one per prompt using the pick prompt (high PRs include all reviewers' results), plus a separate question for each open decision. Blanket `"use your recommendations"` applies to all PRs. PRs with auto-merge on the current head are already picked. Review comments are never merge approval.
- **Active merge picks**: a `/quest-merge` pick stands until merge or user input (record it in briefs/reports to survive compaction; order conflicting merges). On `landing-stopped`:
  - Body-only drop (e.g. `caused_by`): fix the PR body yourself from recorded evidence (no push; skip `/quest-iterate`), editing in the `quest context pr` format while preserving existing fields (e.g. `incident`, `replaces`), and re-run `/quest-merge` on the same head; ask if evidence is missing or the same head drops again.
  - With a fixer (`quest land`): ask the user with its handback diagnosis/recommendation, except `unanswered_signal` (dispatch `/quest-iterate`) and `unreviewed` on the same head without a tier rise (dispatch `/quest-review`; re-run `/quest-merge` only if review pushed nothing).
  - Without a fixer: dispatch `/quest-iterate` on `merge_conflict`, `failed_checks`, `changes_requested`, or `unresolved_conversations`; retry `/quest-merge` once on `checks_timed_out` (second timeout -> ask). Any other drop reason -> ask.

## Waits

- Read `quest waiting --json` (pass `--no-pc` when user says remote/phone; ask `Maintainer (PC):` first when at PC). Skip held drafts; rewrite prose waits into structured `## Waiting` items.
- Check outside conditions in subagents (ask user only if they can advance one). Ask maintainer items in ranked order, saying what each unblocks (give exact steps + verification check for actions; use host secret prompt for secrets).
- Settle draft waits via `/quest-iterate` (per Contributors if not taken over); when the user answers a decision with `/quest-advice`, run it inline and keep the decision open; apply quest wait resolutions (`Decided <date> (maintainer, /quest-run): ...` in Plan, or delete wait-only quests with reason in PR `## Decisions`) in one `quest-run/<slug>` draft PR -> `quest check` -> `/quest-review`.

## Loop

- Refresh `quest unblocked --unclaimed --json` and open PRs each round. Whenever nothing is left to dispatch and capacity remains, also check for newly opened issues lacking the `quest` label (skipping ones left open this run) and triage them as Issues says, without waiting for running agents. When idle and all questions are asked, wait with `quest wait`, as context directs, only on queued PRs that unblock quests and ready PRs with running checks. Wait out usage/rate limits.
- Stop when nothing is running, nothing waited on remains, and all open PRs/waits are settled, skipped, or waiting externally. Then write the final summary (plan PRs, issues left open, settled/remaining waits with options + recommendations).
- Extra controls: `"decisions"` (batch-ask all pending questions now, then continue) and `"finish up"` (run `/quest-finish`).
