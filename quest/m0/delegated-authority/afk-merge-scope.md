# [L] Refuse out-of-run merges under afk

## Goal

While the maintainer is afk, `quest merge` refuses a PR the afk run did not open, and a PR whose `## Decisions` holds `Agent:` entries the maintainer never picked, whichever session or host runs it, so a child whose brief widened its authority still cannot land them. Outside afk, `quest merge` behaves as today.

Non-goal: restricting what a child may review.

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan`; see [the epic](/quest/m0/delegated-authority/README.md) for the incident): ✅ enforce in `quest merge` as well as in briefs (rejected: brief rule only, since the incident's orchestrator rewrote the rule in its brief and nothing downstream noticed).

From the code: nothing tells `quest merge` it runs under afk or which PRs a run opened. `/quest-afk` exists only as `assets/skills/afk.md`; no command, environment variable, or record marks afk or a run; `land()` in `packages/cli/src/hold.ts` reads only GitHub; and the worktree registry (`packages/cli/src/worktree.ts`) knows one host's sessions, not runs or PRs. So the mechanism is new, picked under Waiting. The size assumes the recommended record; the environment-variable or flag options would be [M].

Settled whatever the mechanism:

- The refusal sits in `land()` before every landing path (the `quest land` signal, GitHub's merge queue, auto-merge, `--direct`), and is read again just before submitting, as `unsignaled` is, so a PR body edited during the checks cannot slip through.
- A PR has unpicked `Agent:` decisions when its body's `## Decisions` holds a line opening `Agent:` (after any list marker) and the run has no pick of that PR recorded. The maintainer's blanket afk permission (such as "any PR from this run whose local review counts") picks none of them, matching `/quest-run`, which sends such PRs to the pick prompt.
- The refusal says the PR waits for the maintainer's pick and tells the agent to queue it, never to end afk itself. Only the maintainer's return ends afk (as `assets/skills/afk.md` already says), and a record left behind by a crashed session keeps refusing until then.
- `assets/skills/afk.md` and `assets/skills/merge.md` gain the one line each needs to start, end, or follow the mechanism; this quest authorizes those edits.
- Tests drive `land()` against a fake GitHub (and a fake Worker if the record lives there): out-of-run PR refused, run PR with unpicked `Agent:` decisions refused, picked or decision-free run PR lands, no afk active lands as today, and a PR body edited to drop the check mid-landing refused.

## Waiting

- Maintainer: How should `quest merge` learn that a run is afk and which PRs are its own? Today nothing records either (see Plan). The incident's merging session ran on another host from a brief that dropped "from this run", so a mechanism that relies on the brief or the child passing something along adds nothing over the brief rule.
  - Run record on kixel.quest (Recommended) - `/quest-afk` runs a new `quest afk start` that records, for the maintainer's account and the repository, the run's ID, start time, the maintainer's scope and merge rules word for word, each PR the run opens (added by `quest start` and the run's own plan PRs), and each pick given before leaving; `quest afk stop` clears it on return. Every `quest merge` under that account reads it, so a child on another host is bound without being told, and briefs can quote the rules from it. Costs a CLI command, a Worker endpoint and table, and while the record cannot be read `quest merge` refuses rather than risk landing out of scope.
  - Pick record on each PR - with no afk state at all, every agent `quest merge` requires the PR to carry a pick: a `Maintainer decision` comment naming the merge, or a `Run:` line a run stamped with the maintainer's standing rule. Needs no server and fails closed, but widens the change to attended merges, which today need no comment.
  - Environment variable - `quest afk` exports `QUEST_AFK=<run>` and `quest start` stamps `Run: <id>` in each PR body; children inherit it on the same host, and a child on another host only if its brief passes it along. Cheap, no server, but a brief that drops it leaves the child unbound, which is the incident.
  - `quest merge --run <id>` flag - the skills pass the run's ID and `quest merge` checks the PR's `Run:` stamp. Cheapest, and unbound the same way when a brief or child omits it.

## Related

- [Delegation briefs carry the maintainer's rules](/quest/m0/delegated-authority/brief-scope.md) - the prose half, landing first
- [Score-progress and dispute stall detection](/quest/m0/advise-stop.md) - its `QUEST_USER_ASKED=1` attestation is the existing pattern for a maintainer's answer gating a command
