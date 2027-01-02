---
description: Run the quest loop across local and linked hosts.
skills: run
---

Run `/quest-run` across this machine and linked hosts (`t3_environment_links`; ask before local-only if links are off). Keep questions and `/quest-merge` local. Link-label args limit the remotes; skip those without this repository.

- **Schedule**: give every `quest next` `--hosts <host,...>`, only hosts the placement rules allow, in their order (`local` first by default), plus `--review-hosts <host,...>` when the repository's placement rules name review hosts. Keep a PR with unpushed local work local.
- **Other dispatches**: run `quest admit --try` down `fleet.ranked`, or for ad-hoc work down `--hosts` from the top, dispatching on exit 0 else trying the next. Only when no healthy host remains, give a failed or SSH-less host 1 active task.
- **Dispatch** remotes with `delegate_task` (`target.environmentId`, no `isolation`). Brief clean linked worktrees (PRs under `.worktrees/`). For a `readOnly: true` review dispatch, launch installed `quest --root <clean-base> review <pr-url>` only—with no edits, base merge, build, or check—leaving any findings for the next round's `dispatch_iterate` on `--hosts`. Fail over only with no unpushed work.

`"status"` names hosts. `/quest-finish`, `/quest-afk`, and `/quest-back` span all of them.
