# m1: run

## Goal

Kixel Quest runs the work itself on GitHub and T3 is turned off.
Each person's hosts join with one command; the `quest` binary runs the host and its jobs; the start loop puts every ready quest on a free host; the complete loop takes each PR to a merge card; agents' questions arrive as prompts; and a person types a request such as `/quest-plan` into the app and answers its prompts there.
No agent outlives its job, and nothing spends tokens while no work is outstanding.

The standalone CLI continues to ship public releases, with its native Windows suite running nightly. The factory's hosts, jobs, and prompts serve the internal deployment.

## Plan

Decided 2026-11-10 (maintainer, `/quest-plan`, see the [questline](/quest/README.md)): ✅ this follows [m0](/quest/m0/README.md) (rejected: in m0 with it; ahead of it). The `## Required` below holds every quest here until m0 is done, since `quest unblocked` ranks by what a quest unblocks, not by milestone, and [hosts](/quest/m1/host.md) would otherwise be ready as soon as sign-in lands.

- **No long-running agents.** ✅ "We should try to avoid any long running agents like currently" (rejected: one orchestrator session per repository). From 2026-11-08 to 2026-11-10, 33 orchestrator sessions took 15% of all tokens and their subagents another 27%; about 27% of the orchestrators' own tokens went to turns that woke, looked, and waited.
- **Reuse a session only while its cache is warm.** ✅ "Reusing an agent while the cache is active is also a good idea, because it avoid paying for context.md again. So maybe the decision making agents are relatively long-lived." [Agent prompts](/quest/m1/prompts.md) holds the rule and its arithmetic.
- **Each person's own hosts and accounts.** ✅ A job runs on a host its person owns, on that person's AI accounts, and pushes as that person (rejected: teammates sharing runners).

This milestone owns the end-to-end test, with a host, a stub model, and a fake GitHub: a ready quest is started on the host and its draft PR appears; a failing check dispatches an iterate; the agent's question arrives as a prompt, and the answer resumes its session; the reviewed PR gets a merge card with a brief, and a tap lands it; the quest that merge unblocks starts with no one asking; a `/quest-plan` request typed in the app asks its questions as prompts and its PR lands itself; and through all of it no host holds a GitHub token and no agent is running once the work is done.

When it passes on real repositories, T3 comes off the maintainer's machines, which is host configuration's change (`nixos/modules/t3code.nix`).

## Required

- [m0: see, decide, merge](/quest/m0/README.md) - the app, index, inbox, and queue every quest here builds on, and the milestone the maintainer put first
