# No delegated session gets wider authority than its parent

## Goal

When a `/quest-run` or `/quest-afk` session delegates work to another session or host, the child's brief carries the maintainer's scope and merge rules word for word, and `quest merge` under afk refuses a PR outside the run's own PRs or one with `Agent:` decisions nobody picked. No child gets wider authority than its parent had.

Non-goal: restricting what a child may review.

## Plan

Why: on 2026-12-01 an overnight `/quest-afk` + `/quest-run` in kixel-ai/rind, on a native Windows host, had the maintainer's permission to "run `/quest-merge` on any PR from this run whose local review counts". `quest review` refuses native Windows, so the orchestrator recruited a session on a Linux host to review, and its brief rewrote the rule as "run `/quest-merge` on any PR whose local review counts on its head with no open findings and whose checks pass". That session ran `/quest-run prs` over every open PR and merged four the Windows run never opened: [kixel-ai/rind#1244](https://github.com/kixel-ai/rind/pull/1244), [#1264](https://github.com/kixel-ai/rind/pull/1264), [#1267](https://github.com/kixel-ai/rind/pull/1267), and [#1260](https://github.com/kixel-ai/rind/pull/1260) (high risk). All four carried `Agent:` decisions, which `/quest-run` sends to the maintainer's pick prompt. A post-merge audit found the code sound; the failure was authority widening through delegation.

Decided 2026-12-01 (maintainer, `/quest-plan`):

- Goal? ✅ Both parts: the brief rule in the skills and enforcement in `quest merge` (rejected: brief rule only, which the incident shows a rewriting orchestrator defeats; drop).

The epic splits so the brief rule lands now while enforcement waits on its design decision: [carry the rules word for word](/quest/m0/delegated-authority/brief-scope.md) and [refuse out-of-run merges under afk](/quest/m0/delegated-authority/afk-merge-scope.md). Its own work, once both land: confirm with the next afk run that a delegated child's brief quotes the maintainer's rules and that `quest merge` refused at least one out-of-scope PR or none was attempted, and record it in the finishing PR.

## Related

- [Late review threads hold the merge](/quest/m0/late-threads.md) - the same incident's other gap
