---
description: Finish up or wind down a quest loop without starting new quests.
guide: Merge picks, Summaries
skills: merge
---

Wind down `/quest-run` without asking. Start no quests and take over no stale claims. Keep workers alive across hosts and resume transient failures. Reread `quest loop` after compaction.

- Fast-forward a clean default branch. Run `quest next --json` without `--apply`, retaining `--hosts`, `--review-hosts`, and `--afk`. Act only on this loop's active PRs and standing picks.
- Dispatch `/quest-iterate` or `/quest-review` (pass on `readOnly: true` in the brief). On `wait` with `hold.starterHold` from your own finished delegate, brief `/quest-iterate` with `--takeover=starter` via `quest models <size> --pr <pr> --route` (`--role advice` for advice).
- Run `quest admit --try` on the target host. If busy, keep one background `quest admit` there and continue. Give each worker its own worktree, `target.providerInstanceId`, `target.model` and `target.options`. Open briefs with `routeCommand` for the worker to run first. Say it cannot prompt and the brief plus loaded rules are the whole bar. Transfer via `quest pr handoff <pr>` then `quest pr hold <pr> --token <id>`.
- Apply Merge picks inline per `/quest-run` or `/quest-afk`, including `landing_stopped`. Auto-merge `quest-plan/*` or `quest-import/*` only if this loop opened it. Run `quest loop --save` each round and stop if refused. When idle use `quest wait pr <pr>` for checks and `quest wait land <pr...>` for queued and armed picks.
- Once nothing is actionable or landing, sweep branches and worktrees you created. Remove worktrees only when clean, pushed, and free of nested `.git` checkouts. Cancel any recurring timer or cron you set, run `quest loop --clear`, and list landed and remaining PRs and any worktrees left.
