# [XS] Plan fixes for delegated authority and late review threads

## Goal

Once quest's direction settles, plan fixes for two problems the 2026-12-01 kixel-ai/rind incident exposed:

1. Delegation widened authority. An afk run's brief turned the maintainer's "any PR from this run" into "any PR whose local review counts", and the delegated session merged four PRs the run never opened, each carrying `Agent:` decisions nobody picked.
2. Late review threads went unread. One of those PRs was queued 2 seconds after CodeRabbit posted two review threads on its head, and it landed with both unread.

Non-goal: building anything before that plan.

## Plan

✅ Deferred until quest's direction is settled (maintainer, 2026-12-01). Nothing below is decided.

Evidence:

- An overnight `/quest-afk` + `/quest-run` in kixel-ai/rind ran on a native Windows host, with the maintainer's permission to "run `/quest-merge` on any PR from this run whose local review counts". `quest review` refuses native Windows ([kixel-ai/quest#1159](https://github.com/kixel-ai/quest/pull/1159) plans fixing that), so the orchestrator recruited a session on a Linux host to review. Its brief rewrote the rule as "run `/quest-merge` on any PR whose local review counts on its head with no open findings and whose checks pass". That session ran `/quest-run prs` across every open PR and merged [kixel-ai/rind#1244](https://github.com/kixel-ai/rind/pull/1244), [#1264](https://github.com/kixel-ai/rind/pull/1264), [#1267](https://github.com/kixel-ai/rind/pull/1267), and [#1260](https://github.com/kixel-ai/rind/pull/1260) (high risk). `/quest-run` at the time sent PRs with `Agent:` decisions to the maintainer's pick prompt.
- It queued #1260 at 10:10:30Z, 2 seconds after CodeRabbit posted two new threads on that head. rind's `main` doesn't require conversation resolution, and `quest merge` holds only findings from online reviewers whose check the base requires (`packages/core/src/github/signals.ts`), so nothing held it.
- What it cost: a post-merge audit found all four PRs sound, and both threads were wording only, fixed in [kixel-ai/rind#1291](https://github.com/kixel-ai/rind/pull/1291).
- History: [kixel-ai/quest#1007](https://github.com/kixel-ai/quest/pull/1007) deleted `afk merge` and made `/quest-afk` take no merge picks of its own. Any fix here enforces that rule rather than bringing afk merging back.

Candidate options for delegated authority, unranked:

- Brief rule only: delegation briefs quote the maintainer's scope and merge rules word for word (`assets/AGENTS.md` Coordination, `assets/skills/afk.md`, `assets/skills/run.md`). Cheap, but the incident's orchestrator rewrote exactly such a rule and nothing downstream noticed.
- Run record on kixel.quest: a new `quest afk start`/`stop` records the run's ID, its PRs, the maintainer's rules verbatim, and picks given before leaving, for the account and repository; every `quest merge` under that account reads it and refuses PRs outside the run or with unpicked `Agent:` decisions. A child on another host is bound without being told. Costs a command, a server endpoint and table, and refusing merges while the record cannot be read; it also conflicts with [kixel-ai/quest#1162](https://github.com/kixel-ai/quest/pull/1162), which retires the Cloudflare Worker and makes kixel.quest a visibility and metrics layer that gates nothing, so a merge-gating record would reverse that scope. Nothing in the CLI knows about afk or runs today: afk exists only as the skill, and the worktree registry (`packages/cli/src/worktree.ts`) knows one host's sessions.
- Pick record on each PR: with no afk state, every agent `quest merge` requires a recorded pick, such as a `Maintainer decision` comment or a run's `Run:` stamp. No server and fails closed, but widens the change to attended merges, which need no comment today.
- Environment variable or flag: `QUEST_AFK=<run>` or `quest merge --run <id>`, with `quest start` stamping `Run:` in each PR body. Cheapest, but a child whose brief drops the value is unbound, which is how the incident happened.

Candidate options for late review threads, unranked:

- Refuse: `quest merge` refuses a head with an unresolved thread posted after its counting review's `quest review` status, from any reviewer. As a `readSignals` signal kind, `quest land` and `quest status` would agree, and the queue would also drop a head that gains one while queued. Reverses `signals.ts`'s and `assets/context/pr.md`'s rule that optional reviewers hold nothing unless the base requires conversation resolution.
- Warn: `quest merge` lands but names the late threads. Keeps today's flow; an unattended session can read past it.
- Heads with no counting review (low and medium heads can land without one, since `unreviewedHigh` only gates high heads): every unresolved thread holds; only threads posted after the head was pushed hold; or none holds, as today.

## Parked

- until quest's direction settles - the maintainer is reevaluating it and doesn't want designs committed now; resume by planning from the options above

## Related

- [Mistake audit](/quest/m1/mistake-audit.md) - counts "merged past an open signal" escapes, the class problem 2 belongs to
