# [S] Delegation briefs carry the maintainer's rules word for word

## Goal

Every brief a `/quest-run` or `/quest-afk` session writes for another session or host, whether a native subagent, `delegate_task`, `quest agent`, or a session on another host recruited for a step the parent cannot run (such as `quest review` on native Windows), quotes the maintainer's scope and merge rules word for word, and the child acts within them. A child never gets wider authority than its parent had.

Non-goal: restricting what a child may review.

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan`; see [the epic](/quest/m0/delegated-authority/README.md) for the incident): ✅ the brief rule ships alongside enforcement in `quest merge`, not alone (rejected: brief rule only).

This quest authorizes the edits below in `assets/AGENTS.md` and `assets/skills/`; follow `quest guide prompting` (widen an existing rule, leave the incident out of the rule text).

- `assets/AGENTS.md` Coordination: widen the delegation-brief rule so a brief quotes the user's scope and merge rules verbatim, never paraphrased, and a child's brief grants no merge, `--accept`, or decision the parent lacks. Today Prompting's brief line says "user picks, scope", which the incident's orchestrator satisfied while rewriting "from this run" away.
- `assets/skills/afk.md`: its "Tell dispatched agents the user is away" line also passes the maintainer's merge permission word for word, including which PRs it covers.
- `assets/skills/run.md`: its brief line ("Write briefs with task, context, ...") points at the same rule rather than restating it. A child running `/quest-run` (as the incident's review host did with `prs`) merges only what the quoted merge rule covers, never applying `/quest-run`'s standing pick or a pick of its own; what it reviews stays unrestricted.
- Extend `test/skills.test.ts` with assertions that the rule stays in each skill, and keep `assets/CONTEXT.md` unchanged unless the rule must be always loaded (it has the 10,000-character hook budget).

## Related

- [Refuse out-of-run merges under afk](/quest/m0/delegated-authority/afk-merge-scope.md) - enforces the merge half in `quest merge`
