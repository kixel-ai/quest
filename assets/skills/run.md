---
description: Use to orchestrate a repository's quest work in a loop, triaging new issues, starting ready quests, advancing open PRs, and settling waits. Not for a single quest or PR.
guide: Deletion, Coordination, Contributors, Summaries, Questions
skills: grill, merge
---

Orchestrate the repo in a loop until only user decisions remain: triage issues, start ready quests, advance PRs, and settle waits. Optional arg filters/orders only which quests start (e.g. `m0`, or `prs` for none); PRs, picks, and waits cover all open PRs.

Check `permissions.push` once on the base repo `quest pr list` targets (following forks while upstream has `quest/README.md`). Without write access, skip `## Issues`, takeovers, quest waits, `Maintainer` PR waits (except your fork PR's handoff), merge picks, and `/quest-merge`; still run `/quest-start`, `/quest-iterate`, and local `/quest-review` on your fork PRs, handing ready PRs upstream as waiting.

Each round (start + agent reports): dispatch non-decision PR work (including un-waited drafts and cleared outside waits), then eligible triage and quest starts (per Coordination); while agents run, batch pending questions per Questions. Briefs give task, context, settled decisions vs recommendations, and expected result (never restate rules).

## Issues

- Under `prs`, `/quest-afk`, or `/quest-finish`, start no new triage; finish in-flight triage/`quest-import/*` PRs (`/quest-afk`: report triage as blockers, land only confirmed `quest-import/*` PRs without `Agent:` decisions).
- Each round without an in-flight triage child or `quest-import/*` PR, check open issues lacking `quest` (excluding ones left open this run or in an open PR). If none exist, spawn nothing.
- Dispatch one async read-only triage child via `delegate_task` on `quest models M --role advice` (`isolation: "worktree"` at fetched base): verify via `/quest-import` read-only and return per-issue facts, URL, `Plan` (one-sentence Goal, milestone/size or fold target, case against) or `Close` (reason), conflicts, and consequential decisions; fall back inline if unavailable/limited.
- Ask one self-contained question per issue (grouping only exact duplicates), batched into multi-question calls, recommending `Plan` or `Close`.
- Close `Close` picks with reason; label/comment issues already in `## Closes`. For other `Plan` keepers, confirm one-sentence Goals for `Close`-overridden/reshaped issues before dependent design questions, then dispatch one worktree child (`quest models <size> --role advice`) with settled picks/goals/decisions to open one `quest-import/<slug>` PR, add `quest`, and run `/quest-review`. Once clean with no open or `Agent:` decisions, run `/quest-merge` inline and post tracking comments once queued/merged. If it records any `Agent:` decisions, use the normal pick prompt.

## Quests

- Run `quest unblocked --unclaimed --json` (list stderr stale claims; ask once per contributor group to take over quests/PRs, adding takeovers to draft `## Waiting` for `quest iterate`); reuse open-PR files to skip implemented quests (name overlapping PRs in briefs).
- Queue well-planned, non-conflicting ready quests (arg order, else `quest unblocked`); list dubious ones for `/quest-plan` or deletion. Also queue unclaimed `ready: true` quests from `quest waiting --json` whose `## Waiting` items (epics included) are all cleared outside waits, via `/quest-start --cleared` on `quest models <size> --role <role>` (`advice` for `## Audit`/`## Role: advice`, else `code`; no arm/cohort). Settle epic-with-children and other waits under `## Waits`.
- Dispatch `/quest-start` on first runnable `models` entry with size; pass arm/cohort (routing + `Implementer:`, or `--arm`/`--cohort` on `quest agent start --size`) only if `models[0]` has an arm. On unavailable/limited CLIs, fall through in that worktree: with no work beyond the claim pushed or in its checkout, run `quest start --release <quest>` (re-dispatch `/quest-start`, or report outages once if all fail); else add handoff to draft `## Waiting` and dispatch `/quest-iterate <pr>`. Wait out usage limits only when all entries are limited.

## Pull requests

- Read open PRs via one `quest pr list --json` (not `gh pr list`; `reviewStatus` is advisory; missing fields unknown; report `hold` with null `holdTakenAt`, no takeover) and one unfiltered `quest waiting --check --json` (reused under `## Waits`; fallback `quest waiting --json`). Run `quest status` (sole authority for review trust, checks, findings, `autoMerge` pin, landing) on ready PRs not `inMergeQueue`, un-waited drafts without fresh `holdTakenAt` (`updatedAt` if not `handedBack`), and before wait prompts/rewrites, cleared waits, picks, or dispatch. Skip held PRs; offer takeover only on stale `quest status` age (`starter-hold` if starter-held). On takeover, `quest release` `quest:active` with its old token, or record it in `## Waiting` on starter-held drafts.
- Be adversarial with untracked PRs (no base quest Goal covers it, not a writer's `quest-<skill>/` branch in base, no maintainer pick like `Kept:`): before dispatch/pick, judge once per run if it earns its cost; if not, ask to close (with reason) or keep (post `Kept:`, then handle normally).
- On your fork PR without write access, verify `## Waiting` acceptance handoffs (even on ready PRs) via succeeding upstream `quest review` status after handoff + `review-record current` for that SHA; drop settled items, calling `quest ready` once all blockers clear. Skip dispatch/picks while only upstream steps remain.
- **No-ask dispatch**: `/quest-iterate` for decision-free work (conflicts, failed checks, unaddressed findings, missing counting review), or `/quest-review` on non-takeover contributor PRs needing a security pass (no result/body-length refusal yet, or author replied/body changed since last comment), but not one at a review `next decide` or `checkpoint` stop: ask the user how to resolve it (fix, accept local findings, drop, or `/quest-advice`). Skip PRs with required checks running (never wait on automated reviewers).
- **Decisions**: settle open PR decisions (`## Waiting` or approach disagreements) via grill, then `/quest-iterate` (per Contributors if not taken over). Ask directly to skip/delete.
- **Standing `/quest-merge` pick** (unless `CONTRIBUTING.md` opts out; re-verify head paths; ends on first non-qualifying head or manual dequeue):
  - A PR with `Agent:` decisions gets no standing pick; use the pick prompt.
  - Otherwise auto-pick (only when GitHub reports each changed `quest/` file as `removed`, or `modified` with deletions and no additions, so a rename needs a pick) and note in summary when a write-access author's PR is `low` with counting `local-review` and every changed path, both sides of a rename, is under the base `RISK.md`'s `## Low` list or the built-in `quest/`, none being `RISK.md`, `CODEOWNERS` or `docs/CODEOWNERS`, under `.github/`, or held high. Ask otherwise, dependency bumps included, or when unsure.
- **User pick**: ask about every other ready PR (except `quest-import/*` PRs already picked via `## Issues` with no open decisions and no `Agent:` decisions) via one pick-prompt per PR (high PRs include all reviewers' results) plus separate questions for open decisions. Each answer applies only to its PR (blanket `"use your recommendations"` covers all only if explicit). Current-head auto-merge is picked; review comments never approve merge; `## Follow-ups` never gates a pick.
- **Active merge picks**: a `/quest-merge` pick stands until merge or user input (record for compaction; order conflicting merges). On `landing-stopped`:
  - Body-only drop (e.g. `caused_by`): fix body from recorded evidence in `quest context pr` format (keep fields like `incident`/`replaces`; no push) and re-run `/quest-merge`; ask if evidence missing or it drops again.
  - With fixer (`quest land`): ask with its diagnosis/recommendation, except `unanswered_signal` (`/quest-iterate`) and same-head `unreviewed` without tier rise (`/quest-review`; re-run `/quest-merge` if nothing pushed).
  - Without fixer: `/quest-iterate` on `merge_conflict`, `failed_checks`, `changes_requested`, `unresolved_conversations`; retry `/quest-merge` once on `checks_timed_out` (second -> ask). Else ask.

## Waits

- Hide `Maintainer (PC):` prompts only when remote/phone, never from dispatch checks (ask them first at PC). Keep all PR wait kinds (`decision`, `action`, `prose`, malformed choices). Skip held drafts; rewrite prose waits into structured `## Waiting` items.
- Verify draft outside/prose waits in Round 1 via read-only subagent(s), flagged items (`evidence`/`problems`) first; skip only if `evidence` proves the whole condition (else check unread refs, git ancestry, outages, releases, agent work), re-verifying on ref/condition changes. Prioritize `/quest-iterate` on cleared drafts without stalling starts. Check quest outside waits next (ask only if user can advance). Ask maintainer items in ranked order, open PRs first, noting what each unblocks and grouping shared blockers (steps + check for actions; host secret prompt for secrets).
- Settle draft waits via `/quest-iterate` (per Contributors if not taken over); when the user answers a decision with `/quest-advice`, run it inline and keep the decision open. Apply quest wait answers (`Decided <date> (maintainer, /quest-run): ...` in Plan, plus PR `## Decisions` if multi-quest; or delete wait-only quests with reason) in one `quest-run/<slug>` draft PR -> `quest check` -> `/quest-review`.

## Loop

- Each round, fast-forward default-branch checkout to fetched upstream (leave other/dirty/diverged checkouts; report once); if rules/tooling/skills changed, re-read rules and reload this skill from updated tooling. Refresh `quest unblocked --unclaimed --json`, open PRs, and eligible untagged issues. When idle and all questions asked, `quest wait` only on queued PRs unblocking quests and ready PRs with running checks. Wait out rate limits, and usage limits per Quests.
- Stop when idle with all open PRs, waits, and eligible untagged issues settled, skipped, or externally waiting. Summarize own `quest-run/*`/`quest-import/*` PRs, untagged issues still open (by link, recommending `/quest-import`), and settled/remaining waits with options/recommendations.
- Controls: `"decisions"` (batch-ask pending questions, continue) and `"finish up"` (run `/quest-finish`).
