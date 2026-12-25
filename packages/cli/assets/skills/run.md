---
description: Use to orchestrate a repository's quest work in a loop, starting ready quests, advancing open PRs, and settling waits. Not for a single quest or PR.
guide: Deletion, Coordination, Rotation, Merge picks, Contributors, Summaries, Questions
skills: grill, merge
---

Orchestrate the repo in a loop until only user decisions remain: start ready quests, advance PRs, and settle waits. Optional arg `afk` / `afk soon` runs under `/quest-afk` from the start; `resume` runs `quest loop --take` and continues what it prints, under `/quest-afk` only if `afk` is set, reading each delegate's thread once for results the old session missed. Remaining args filter/order only which quests start (e.g. `m0`, or `prs` for none); PRs, picks, and waits cover all open PRs.

At startup, run standalone `quest records route --role coordinating` to record this session's own role (the only routing a coordinator records for itself). Add `--role iterating` or `--role reviewing` to the command an iterate or review brief opens with, unless it is a `routeCommand`, which already names its role.

Each round, run `quest next --json` (adding `--afk` under `/quest-afk`) and work its actions in order, never re-deriving them from `quest pr list`, `quest status`, or `quest waiting`. It sorts every open PR, ready quest, and wait, checks the gates a program can, and gives its `reasons`. Own every open writer PR it lists, whoever opened it. Settle each `judge` question from the PR, quest, or code before acting. Briefs give task, context, `reasons`, settled decisions vs recommendations, and expected result (never restate rules).

- Without write access it advances only your own fork PRs: run `/quest-start`, `/quest-iterate`, and local `/quest-review` there, iterate on writer feedback left in comments too, leave the body untouched when handoffs settle, and skip takeovers, quest waits, `Maintainer` PR waits, and `/quest-merge`.
- Batch questions per Questions. Prefer `request_user_input_async`; continue independent work with answers pending.
- Never run `quest review` or repo checks in the foreground: dispatch code PRs' `/quest-review` (with fix rounds) as background tasks; run own `quest-run/*` wait answers and read-only contributor passes as background shell tasks.
- Never delegate `/quest-merge` or PR watching. Run independent approved `quest merge <pr> --land <sha>` in parallel background tasks, handling refusals on completion.
- Prefer Claude at `medium` effort for coordinators (never override `quest models`'s worker routing).

Never triage or list GitHub issues (`/quest-import`'s job).

## Actions

- **`rotate`**: follow Rotation, starting the fresh session at `medium` effort. If that keeps this session running, work the rest.
- **`merge_candidate`**: once every `judge` question is settled, auto-merge per Merge picks.
- **`dispatch_iterate`**: `/quest-iterate`, unasked, on `models[0]`, opening the brief with its `routeCommand` verbatim (never sizing it yourself or running `quest writer`); fall through as `dispatch_start` does. Release an approved stale hold by token, then brief `--takeover` if starter-held. On `stale_blocked_draft`, dispatch nothing: run `quest pr park <pr>`, and on a refusal treat its waits as `ask_human`. On `caused_by` and `landing_stopped`, follow Active merge picks. After a Workspace checkpoint start fresh unless work remains unpushed.
- **`dispatch_review`**: `/quest-review`, unasked and without takeover on another contributor's PR. Skip one whose body-length refusal stands since the author's last edit or reply.
- **`ask_human`**: read current-head comments (`quest pr view <pr>`) first, then ask, dispatching `/quest-iterate` with the answer. Grill on `quest-plan/*`/`quest-import/*` PRs, and rewrite prose waits into structured `## Waiting` items. Ask directly to skip/delete. On `review_stall`, ask whether to change approach, accept the findings, or drop the PR, and post the answer as a PR comment before dispatching, which restarts the count. On `decisions_pending`, ask each `## Review` decision lacking a `Maintainer:` entry in `## Decisions`, recording a kept one there without a dispatch. On `contributor_pick`, skip an original a writer's open replacement PR names in `Supersedes:` (it closes when that lands), and surface pending `--accept` proposals and signal requests (neither approves).
- **`dispatch_start`**: `/quest-start` on the first runnable `models` entry with its size (arg order, else as listed; `prs` starts none), adding `--cleared` when `cleared`, and naming PRs with overlapping files in briefs. Skip one with a `localHostMismatch` unless a linked host runs it. List dubious quests for `/quest-plan`/deletion instead.
  - Open the brief with the entry's own `routeCommand`, adding `--passed <entry>=<reason>` for each entry skipped. On unavailable/limited CLIs or 2 consecutive capacity/429/disconnect failures on that quest, fall through: with no work past the claim, `quest start --release <quest>` (re-dispatch, or report outages once if all fail); else handoff in draft `## Waiting`, then `/quest-iterate <pr>`. Wait only if all entries are blocked.
- **`wait`**: nothing to do but settle its `judge`. Never skip `starter-hold` on a draft your own delegate finished: brief `quest iterate --takeover`, then `/quest-review`/`/quest-iterate`. Ask before taking over another's stale hold or claim, once per contributor group.

`untracked_feature`: be adversarial with PRs no base quest covers. Clear bug/test/docs fixes proceed. Before any dispatch or pick on anything else (features, refactors, public API/wire changes) without a maintainer pick like `Kept:`, triage it with a delegated read-only `/quest-import` on `quest models M`, then ask: `Accept` (post `Kept:`, `/quest-plan` a covering quest held by a `## Waiting` item naming the PR, which deletes it—or `quest rm` in a follow-up PR if it merges without takeover—then handle normally), `Issue` (file a base issue capturing the need, crediting/linking the PR, then close pointing at it), or `Close` (with reason).

## Waits

- Hide `Maintainer (PC):` prompts only when remote/phone, never from dispatch checks (ask them first at PC).
- `wait_cleared`: verify outside waits via read-only subagent(s), draft PRs first and those with `evidence` first (also check unread refs, git ancestry, outages, releases, agent work), re-verifying on ref/condition changes and without stalling starts. On a cleared one, dispatch `/quest-iterate`, or `/quest-start --cleared` when the quest is ready and its epics' waits cleared too. Ask only if the user can advance it.
- For a base quest wait with nonzero `gates`, recommend settling it or ask whether the stalled quests' `## Required` links should become `## Related`. Note what each ask unblocks and group shared blockers (steps + check for actions; host secret prompt for secrets).
- Delegate nontrivial feature scoping to a worktree child on `quest models M` that expands the quest's Plan in a `quest-plan/<slug>` PR, leaving only genuine forks in `## Waiting`. Apply other quest wait answers (`Decided <date> (maintainer, /quest-run): ...` in Plan, plus PR `## Decisions` if multi-quest; or delete wait-only quests with reason) in one `quest-run/<slug>` draft PR -> `quest check` -> `/quest-review`.

## Loop

- End each round with `quest loop --save` (`quest loop --help` gives the JSON), and the loop with `--clear`.
- Each round, fast-forward the default branch to fetched upstream (skip dirty/diverged; report once); if rules/tooling/skills changed, reload. On waking harnesses, end turn when only pending answers/tasks remain; never poll (`t3_thread_wait`, `wait_agent`, `write_stdin`, `sleep`), and keep looping after merges while open PRs or ready quests remain actionable. When idle except for held or unanswered questions, run one `quest wait --land <pr...>` for queued/armed PRs without another hold (active picks and queued PRs unblocking/adding quests) and `quest wait` on ready PRs awaiting required PR checks, handling `landing-stopped` handbacks per Merge picks before exiting. Wait out rate/usage limits per `dispatch_start`.
- Stop only when idle with no tracked queued/armed PRs still landing and every other open PR and wait settled, skipped, held by another session, or externally waiting. Summarize own `quest-run/*` PRs and settled/remaining waits with options/recommendations.
- Controls: `"decisions"` (batch-ask pending questions, continue), `"finish up"` (run `/quest-finish`), `"afk"` / `"afk soon"` (run `/quest-afk`), and `"back"` (run `/quest-back`).
