---
description: Use to run /quest-run across this machine and linked remote environments, spreading ready quests and PR work across available compute (add afk for unattended decisions). Not for a single quest, PR, or local-only run.
skills: run
---

Run `/quest-run` with its start, iterate, and review workers spread across this machine and reachable linked hosts (`t3_environment_links`; ask before running local-only if links are off). Keep `quest next`, questions, and `/quest-merge` local. Args that match link labels limit the remotes; skip a remote without this repository.

- **Schedule**: run each `quest next` with `--hosts <host,...>`, listing only hosts the repository's placement rules allow, in their order (`local` is this machine, first when no rule places it). Each `dispatch_*` action's `fleet.ranked` lists the hosts that can take it, best first, and `fleet.excluded` says why others cannot. Rank any other dispatch by piping `{hosts, work}` into `quest gate admit --rank -`. Place host-constrained quests first, and keep dirty local PRs local.
- **Pick** the first ranked host and run `quest gate admit --try` there even when `ready` is false; dispatch only once admitted. Give a host whose `error` is set, or that no SSH destination reaches, at most 1 active task.
- **Dispatch** remotes with `delegate_task` (`target.environmentId`, no `isolation`), running a start or iterate on the host's `models[entry]` with that host's `routeCommand` verbatim. For another entry use its own `routeCommand` in `models`, and for a review a line of `quest models <size> --route` with `--role reviewing`, adding `--passed <entry>=<reason>` for each entry skipped. Brief them to run `quest start` in a clean linked worktree or from a clean default branch, check out other PRs under `.worktrees/`, and clean up per Coordination. Fail over only with no unpushed work.

`"status"` names hosts. `/quest-finish`, `/quest-afk`, and `/quest-back` span all of them.
