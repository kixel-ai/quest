---
description: Run a local loop over ready quests, open PRs and waits.
guide: Deletion, Coordination, Merge picks, Contributors, Questions, Summaries
skills: grill, merge
---

Loop over ready quests, open PRs, and waits until only user decisions remain. `afk` or `afk soon` runs under `/quest-afk`; `resume` runs `quest loop --take` and continues what it prints (under `/quest-afk` only if `afk` is set), reading each delegate's thread once; other args filter only which quests start (`prs` starts none). Never triage GitHub issues (`/quest-import`).

At startup run standalone `quest records route --role coordinating`, the only routing you record for yourself.

Each round, save the checkpoint without finished delegates, then run `quest next --apply --json` (with `--exclude <PRs/globs>` if told of another loop, kept in `command`; `--help` for flags and schema). Reload changed rules/skills after `ff_pull`. For `prs`, `/quest-finish`, another filter, or a loop `/quest-afk` started, fast-forward a clean default branch, omit `--apply`, and work actions like `remaining[]`. Never re-derive them from `quest pr list`, `pr status`, or `waiting`. Own every listed writer PR except another loop's. Dispatch code reviews and checks in the background, and never delegate PR watching.

- **`dispatches[]`**: launch each `item` at once on `host` with `item.models[entry]`, `routeCommand`, and `env`, saving the thread in `delegates` before the next round.
- **`deferred[]`**, **`errors[]`**: on `busy`, keep one background `quest admit` per host, then dispatch the first target there from a read-only `quest next --json`. Report `no_eligible_host` and `errors[]`, then work the rest.
- **`remaining[]`**: settle each `judge`, then act. `merge_candidate` auto-merges per Merge picks (omit `--pick` on requeues), but a `quest-plan/*` or `quest-import/*` one only if this loop opened it. `dispatch_iterate` runs `/quest-iterate` (on `stale_blocked_draft`, run `quest pr park <pr>`, treating a refusal as `ask_human`) and `dispatch_review` `/quest-review`, unasked. On `caused_by`, `conventional_title`, and `landing_stopped`, follow Merge picks.
- **`decide`**: decide via `--role advice` when nontrivial: quest waits via `quest-run/<slug>` (`Decided <date> (orchestrator, /quest-run): ...`), `unsettled_choices` by listing via `quest pr decide <pr> --settle` and settling each with `quest pr decide <pr> --settle <index>:<8-hex> --by orchestrator`, PR waits and `decisions_pending` (`path:line`) via `quest pr decide --by orchestrator` (`--comment` before `/quest-iterate`), `review_lock` (decide design + `/quest-iterate`), and `review_stall` (rework or `quest review accept --orchestrator`).
- **`ask_human`**: read `quest pr view <pr>`, then settle or ask and dispatch. Grill `quest-plan/*` and `quest-import/*` only on consequential choices. On `review_stall`, settle clear bugs, tests, or internal deadlocks via `Orchestrator decision:` and `/quest-iterate`; ask only for pivots, scope cuts, `quest review accept`, or drops. On `decisions_pending`, settle minor `## Review` items via `quest pr decide --by orchestrator` citing `path:line` when `asks none`; ask consequential ones (record kept ones `--by maintainer`, without `--comment`). Don't re-ask a pick once choices settle and no `Ask first` holds it. Skip an original that an open replacement `Supersedes:`.
- **`dispatch_start`**: `/quest-start` on the first runnable `models` entry, naming overlapping PRs in the brief. Skip a `localHostMismatch` unless a linked host runs it. For any non-`dispatches[]` dispatch, use the chosen `fleet.ranked[]` host's `item.models[entry]` and `routeCommand` (or without `fleet`, add `--passed <entry>=<reason>` per skipped entry). If every entry fails before any work, run `quest start --abort <quest>` and report once.
- **`wait`**: only settle its `judge`. Continue a starter-held draft your own finished delegate left, briefing `--takeover=starter`, and ask before you take over another's stale hold or claim.

Judge questions:

- `untracked_feature`: anything beyond the question's exemptions without a maintainer's `Kept:` gets a delegated read-only `/quest-import` triage on `quest models M --role advice`, then ask `Accept` (post `Kept:` and plan a covering quest), `Issue`, or `Close`.
- `wait_cleared`: verify outside waits with a read-only subagent, then dispatch or start with `--cleared`.

Apply quest-wait answers (`Decided <date> (maintainer, /quest-run): ...` in the Plan) in one `quest-run/<slug>` PR, and delegate nontrivial scoping on `quest models M --role advice` in a `quest-plan/<slug>` PR.

End each round with `quest loop --save` (reread `quest loop` after compaction), and the loop with `--clear`. When idle except for held questions, run one `quest wait land <pr...>` for queued and armed PRs, and `quest wait pr <pr>` for pending checks. Stop only when nothing is actionable or landing, cancelling any recurring timer or cron you set. The user can say `"decisions"` (ask now), `"finish up"` (`/quest-finish`), `"afk"`, or `"back"`.
