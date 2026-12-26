# [M] Spike T3 Code durable workflow as deterministic orchestrator

## Goal

Validate T3 Code's built-in durable workflow engine (`T3.workflow`, `T3.step`, `T3.agent`, `T3.ask`, `T3.withdraw`, `T3.within`, `T3.signal`) as a deterministic replacement for LLM coordinator loops (`/quest-run`, `/quest-yolo`, `/quest-afk`, `/quest-back`) in a time-boxed spike on one real repository across local and linked remote hosts, and record measured coordinator spend, dispatch latency, crash/restart recovery, **Needs you** inbox ergonomics, and any Labs limitations in `docs/spikes/t3-workflow-orchestrator.md` with a clear go/no-go recommendation.

Non-goals: merging throwaway workflow code into `packages/cli`, deleting `/quest-run` or `/quest-yolo` skills (slimmed skills stay for non-T3 users), deleting `quest loop` or `quest wait decisions` inside this spike, or building a standalone non-T3 daemon.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`): ✅ spike T3 Code's durable workflow engine (`~/.t3/workflows/quest.ts`) first as the primary deterministic orchestrator while keeping slimmed `/quest-run` skills for non-T3 users, before committing to shipping it via `quest setup` and deleting `quest loop` / `Rotation` / `quest wait decisions` (rejected: building the production T3 workflow directly without spiking; building a standalone headless daemon in `quest` instead of using T3 Workflows; keeping the LLM coordinator permanently).

Implementation guidance:

1. **Throwaway prototype (`~/.t3/workflows/quest-spike.ts`, outside `packages/cli`)**:
   - Enable T3 Workflows (`workflowsEnabled: true`) on one host running T3 Code with at least one linked remote environment.
   - Build a minimal durable workflow script calling `quest next --hosts <local,remote> --json` (adding `--afk` whenever AFK mode is toggled on) inside `T3.step`, enforcing concurrency via `T3.within(...)` and idempotency via `--key`:
     - **`merge_candidate`**: run `quest pr land <pr> <head> --auto` directly in `T3.step` **only when `judge` is empty**; route any `merge_candidate` with non-empty `judge` (including `ASK_FIRST` gates before [deterministic-next-gates.md](/quest/m1/orchestrator/deterministic-next-gates.md) lands, or `untracked_feature`, `plan_choices`, `trivial_edits`) to `T3.ask` so nothing bypasses a gate.
     - **`dispatch_start` / `dispatch_iterate` / `dispatch_review`**: for `dispatch_start` items with non-empty `judge` (`wait_cleared`, `implemented_elsewhere`), route to a read-only verifier agent or `T3.ask` before claiming. Otherwise invoke `T3.agent` in an isolated worktree on the first admitted `fleet.ranked` host (`environmentId` for remote hosts), passing `routeCommand` and typed `returns` so the workflow owns the child's lifecycle, failover on 2 consecutive quota/disconnect failures, and worktree cleanup.
     - **`ask_human`**: surface each pending decision via `T3.ask` (with `kind`, PR `links`, and structured choices) in T3's **Needs you** inbox, and wire `T3.signal` + `T3.withdraw` to test toggling AFK mode (polling with `--afk`, recording each auto-pick durably via `quest pr decide --by afk` or `--by afk-unsure` for `afk: "decide"` items, and holding `afk: "hold"` items for `/quest-back`).
2. **Behaviors to verify and measure**:
   - **Zero-LLM coordination**: confirm coordinator token spend drops from the ~$2.3K/wk LLM baseline to ~$0 on routine dispatch/merge/wait cycles, and compare dispatch-to-start latency against `/quest-yolo`.
   - **Crash & restart recovery**: restart the T3 server mid-run while workers are active and questions are open; verify SQLite replay resumes without duplicate `quest start` claims, double dispatches, or orphaned holds.
   - **Remote linked execution**: confirm `T3.agent` cleanly launches, streams, and returns results on a linked remote `environmentId` alongside local runs.
   - **Decision UX**: compare `T3.ask` in **Needs you** (including `t3 workflow questions` / `signal` / `withdraw`) against blocking `ask_question` + `quest wait decisions` (`t3_background_wait`), verifying whether `quest/m1/t3-async-questions-upstream.md` can be retired outright.
   - **Labs gaps**: document every rough edge or missing T3 Workflows API in the spike report and ask the maintainer before filing any upstream issue on `pingdotgg/t3code`.
3. **Deliverable**:
   - Commit `docs/spikes/t3-workflow-orchestrator.md` with observed numbers, failure modes, the exact `quest` / `quest setup` / skill-deletion surface if go (retiring `quest loop`, `Rotation`, and `quest wait decisions` while keeping slimmed skills for non-T3 harnesses), and file a follow-up GitHub issue for the production rollout if the spike recommends go.

## Related

- [Honor review askFirst and close remaining mechanical judge gates in quest next](/quest/m1/orchestrator/deterministic-next-gates.md) - removes the remaining LLM `judge` gates so the workflow needs zero coordinator LLM calls on routine merges
- [Replace quest wait decisions with T3's async question MCP tool](/quest/m1/t3-async-questions-upstream.md) - retired if `T3.ask` proves out for coordinator decisions

Implementation result (2026-12-26, Agent): the spike is documented in [spike report](https://github.com/kixel-ai/quest/blob/main/docs/spikes/t3-workflow-orchestrator.md) with a **no-go** recommendation. T3 replayed durable steps and open questions across a service restart, but workflow code cannot invoke a shell command because `Bun` is unavailable. Keep `quest loop`, `Rotation`, and `quest wait --decisions` until a reviewed command-step API and a successful linked-remote typed-return run are available. Agent: do not file an upstream issue until the maintainer reviews those gaps.
