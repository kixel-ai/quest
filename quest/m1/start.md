# [M] Start loop

## Goal

Whenever something changes (a merge, a quest edit, a job ending, a host gaining room), the control plane starts every unclaimed ready quest, in `quest unblocked` order, on a host that has room and runs the OS the quest names, and stops when none is ready or no host has room.
No agent decides what to start, and an idle repository costs no tokens.
A person can pause a repository, hold one quest, or start one by hand, and the app lists each quest that is ready but not started with the reason.

## Plan

Decided 2026-11-10 (maintainer, `/quest-plan`): ✅ "Ideally we just automate the orchestrators, like we run quest-start on each unblocked quest when there's compute available", and "the start one would keep going until there are no unblocked quests" (rejected: a `/quest-run` or `/quest-spawn` session per repository deciding what to start).
"We would spawn the orchestrators only when there's outstanding work so we're not wasting tokens": here nothing is spawned at all until a quest is ready.

- The loop's rules are mechanical. Readiness comes from the tree, a quest's `## Required` and those of every epic and milestone above it (kept from 2026-11-08), and order comes from `quest unblocked`.
- Judgment stays in the job's agent. `/quest-start` already questions whether the quest is still needed and checks for an open PR doing its work; when it declines, the job ends with that reason and the quest is held, a stored row like a person's own hold, so the loop does not start it again. The hold lifts when the quest's file or what blocks it changes, or when the person lifts it, and they get a prompt offering `/quest-plan` or `/quest-delete` once [agent prompts](/quest/m1/prompts.md) lands.
- A quest that `quest start` refuses because someone claimed it first is skipped, not failed.
- Room is the host's measured headroom ([hosts](/quest/m1/host.md)) and an [AI account](/quest/m1/ai-accounts.md) that is not at its limit. There is no configured count of agents.
- Hold starts at the constraint. Decided 2026-11-22 (maintainer, `/quest-plan`, "every measurement is acted on"): ✅ the loop starts nothing new while PRs waiting on review or the queue outnumber what that stage cleared recently, read from the workflow series (`src/workflow.ts`), and the app shows that reason (rejected: measure only). More PRs in flight means more conflicts and longer waits for every PR, and an agent start is cheap while that cost lands downstream. The hold comes from measured saturation, so it keeps the rule of no configured count.
- Run inside the repository's Durable Object, on the index's changes and the hosts' reports, with the reconcile sweep as the backstop. [Symphony](https://github.com/openai/symphony/blob/main/SPEC.md) reconciles before every dispatch for the same reason.
- The loop takes no milestone horizon. A milestone that should wait requires the quest that cuts the one before it (kept from 2026-11-08).
- A quest with a `## Waiting` section is not started. Its `Maintainer:` items are prompts in the inbox. Settle before coding how an outside party's condition is rechecked, which today is an agent's judgment in `/quest-complete`, without a job that burns tokens to find nothing changed.

Tests: with two hosts and a seeded tree, ready quests start in `quest unblocked` order until both hosts are full; a merge that removes a `## Required` starts the quest it unblocked; a paused repository and a held quest start nothing; a quest its agent declined is not started again when that job ends, and is once its file changes; a quest naming macOS waits when only Linux hosts have room; an account at its limit takes no job; a saturated review stage holds new starts until it clears; and with nothing ready no job exists.

## Required

- [AI accounts](/quest/m1/ai-accounts.md) - the accounts and limits that decide whether a host has room
