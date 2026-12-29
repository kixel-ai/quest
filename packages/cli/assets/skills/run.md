---
description: Use to orchestrate a repository's quest work in a loop, starting ready quests, advancing open PRs, and settling waits. Not for a single quest or PR.
guide: Deletion, Coordination, Merge picks, Contributors, Questions, Summaries
skills: grill, merge
---

Orchestrate ready quests, open PRs, and waits in a loop until only user decisions remain. `afk` or `afk soon` runs under `/quest-afk`; `resume` runs `quest loop --take` and continues what it prints (under `/quest-afk` only if `afk` is set), reading each delegate's thread once; other args filter only which quests start (`prs` starts none). Never triage GitHub issues (`/quest-import`).

At startup run standalone `quest records route --role coordinating`, the only routing you record for yourself.

Each round, fast-forward a clean default branch (reloading changed rules/skills), run `quest next --json` (`--afk` under `/quest-afk`), and work its actions in order without re-deriving them from `quest pr list`, `pr status`, or `waiting`. Own every writer PR it lists, whoever opened it. Settle each `judge` question before acting. Without write access, advance only your own fork PRs. Dispatch code reviews and checks in the background, and never delegate `/quest-merge` or PR watching.

- **`merge_candidate`**: auto-merge per Merge picks. Omit `--pick` on requeues.
- **`dispatch_iterate`**: `/quest-iterate`, unasked, on `models[0]`. On `stale_blocked_draft`, run `quest pr park <pr>` instead, treating a refusal as `ask_human`. On `caused_by` and `landing_stopped`, follow Merge picks.
- **`dispatch_review`**: `/quest-review`, unasked, read-only on a contributor's PR.
- **`decide`**: under `[repo] decisions = "orchestrator"`, decide via `--role advice` when nontrivial (ask before rejecting a plan, dropping a quest/PR, or on unsure long-term direction): quest waits via `quest-run/<slug>` (`Decided <date> (orchestrator, /quest-run): ...`), PR waits/`decisions_pending` (`path:line`)/`unsettled_choices` via `quest pr decide --by orchestrator` (`--comment` before `/quest-iterate`), `review_lock` (decide design + `/quest-iterate`), and `review_stall` (rework or `quest review accept --orchestrator`).
- **`ask_human`**: read `quest pr view <pr>`, then settle or ask and dispatch. Grill `quest-plan/*` and `quest-import/*` only on consequential choices. On `review_stall`, settle clear bugs, tests, or internal deadlocks via `Orchestrator decision:` (using `--role advice` if unsure) and `/quest-iterate`; ask only for pivots, scope cuts, `quest review accept`, or drops, posting the answer as a PR comment first. On `decisions_pending`, settle minor `## Review` items via `quest pr decide --by orchestrator` citing `path:line` when the review attests `asks none`; ask only consequential ones (recording kept ones as `Maintainer:` without a dispatch). Don't re-ask a pick once choices settle and no `Ask first` holds it. Skip an original that an open replacement `Supersedes:`.
- **`dispatch_start`**: `/quest-start` on the first runnable `models` entry (`--cleared` when `cleared`), naming overlapping PRs in the brief. Skip a `localHostMismatch` unless a linked host runs it. Open the brief with the entry's own `routeCommand`, adding `--passed <entry>=<reason>` for each entry skipped. If every entry fails before any work, run `quest start --abort <quest>` and report once.
- **`wait`**: only settle its `judge`. Continue a starter-held draft your own finished delegate left, briefing `--takeover=starter`, and ask before you take over another's stale hold or claim.

Judge questions:

- `untracked_feature`: clear bug, test, and docs fixes proceed. Anything else without a maintainer's `Kept:` gets a delegated read-only `/quest-import` triage on `quest models M --role advice`, then ask `Accept` (post `Kept:` and plan a covering quest), `Issue`, or `Close`.
- `wait_cleared`: verify outside waits with a read-only subagent, then dispatch, or start with `--cleared` when the quest's and its epics' waits all cleared.

Apply quest-wait answers (`Decided <date> (maintainer, /quest-run): ...` in the Plan) in one `quest-run/<slug>` PR, and delegate nontrivial scoping on `quest models M --role advice` in a `quest-plan/<slug>` PR.

End each round with `quest loop --save`, and the loop with `--clear` (reread `quest loop` after a compaction; a refused save means another session owns the loop: stop, or ask whether to `--take` it if this one never owned it). End the turn while tasks or answers are pending on waking harnesses. When idle except for held questions, run one `quest wait land <pr...>` for queued and armed PRs, and `quest wait pr <pr>` for pending checks. Stop only when nothing is actionable or landing, first cancelling any recurring timer or cron you set; never schedule one to poll `quest next`. The user can say `"decisions"` (ask now), `"finish up"` (`/quest-finish`), `"afk"`, or `"back"`.
