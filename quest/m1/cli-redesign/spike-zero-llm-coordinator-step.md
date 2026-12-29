# [S] Spike: zero-LLM mechanical coordinator step (quest next --apply) and CLI consolidation

## Goal

Run a time-boxed throwaway spike evaluating moving zero-judgment coordinator mechanics out of `/quest-run` and `/quest-yolo` skill prose (`packages/cli/assets/skills/run.md`, `yolo.md`, `AGENTS.md`) into a deterministic CLI driver, paired with consolidating overlapping read commands across Quest's ~50-command CLI surface (`packages/cli/src/main.ts`, `packages/cli/src/commands/pr.ts`), and deliver a clear adopt-vs-drop recommendation in `docs/spikes/` without changing production code or skills in this spike.

Specifically, prototype and evaluate:

1. **Deterministic mechanical execution before waking the coordinator LLM:** Starting from the gaps left by [the T3 workflow orchestrator spike](/docs/spikes/t3-workflow-orchestrator.md) (`quest pr land` replay safety, empty vs non-empty `judge`, and missing coordinator spend baseline), test executing every zero-judgment transition in TypeScript — strictly acting **only on items whose `judge` list is empty**, whatever the action:
   - Fast-forwarding a clean default branch,
   - Auto-landing clean `merge_candidate` PRs (`quest pr land --auto`),
   - Parking `stale_blocked_draft` PRs (`quest pr park`),
   - Running placement-order `quest admit --try` across `--hosts` inside the CLI to actually claim the winning host + runnable `models[i]` entry (making prose-drift bugs like [#2891](https://github.com/kixel-ai/quest/issues/2891) / [#2896](https://github.com/kixel-ai/quest/pull/2896) unrepresentable), and
   - Emitting ready-to-dispatch worker envelopes (with exact `routeCommand` and `--passed` flags precomputed) alongside only the remaining `judge`, `decide`, and `ask_human` items.
2. **CLI surface shape:** Compare adding `quest next --apply` (keeping `quest next` read-only by default) vs a dedicated `quest step` command, and audit which overlapping agent-facing read commands (`quest waiting`, `quest unblocked`, `quest pr list`, `quest pr status` — excluding model-backed commands like `quest triage`) can be collapsed or aliased without breaking human workflows or external `/quest-run` users.
3. **Transcript replay measurement:** Replay ~10 recent `/quest-run` and `/quest-yolo` coordinator sessions locally to measure eliminated LLM coordinator turns, token/cost reduction, latency, and mechanical rule-compliance failures avoided.

Non-goals: editing `packages/cli/assets/skills/`, `AGENTS.md`, `CONTEXT.md`, or `CONTRIBUTING.md` inside this spike (rule/skill edits require explicit user agreement after transcript audit); shipping production CLI commands; breaking `quest gate <cmd>` callers; or replacing T3 Code as the agent runner ([VISION.md](/VISION.md)).

## Plan

Decided 2026-12-28 (maintainer, `/quest-plan` after read-only rewrite-spike audit):

- ✅ Run a time-boxed throwaway spike evaluating a zero-LLM mechanical coordinator step (`quest next --apply` vs `quest step`) and CLI read-command consolidation against real coordinator transcripts before changing the CLI surface or skills, directly advancing [VISION.md](/VISION.md)'s zero-LLM orchestration bet (rejected: shipping CLI/skill rewrites without measuring turn savings and failure semantics first; continuing to fix coordinator mechanics only through skill prose).

Evaluation criteria (record findings and an adopt-vs-drop recommendation in `docs/spikes/zero-llm-coordinator-step.md`):

1. **Transcript replay benchmarks:** Build directly on [the T3 workflow orchestrator spike](/docs/spikes/t3-workflow-orchestrator.md) (avoiding re-measuring basic `quest next` latency) and measure across ~10 real `/quest-run` / `/quest-yolo` sessions: (a) a real coordinator spend baseline (replacing the unverified `$2.3K/week` plan figure), (b) fraction of rounds handled with 0 LLM turns or shrunk to pure dispatch/question calls, (c) estimated token and wall-clock savings per round, and (d) historical mistakes (wrong host order, missing `--passed`, re-deriving state from `quest pr status`, missed `quest pr park`) eliminated by construction.
2. **Safety & partial-failure semantics:** Exercise both empty and non-empty `judge` across every action, prove `quest pr land --auto` replay/idempotency safety under crash-and-retry, and verify fail-loud behavior when one of N mechanical actions fails midway (e.g., dirty checkout blocks ff-pull, one `quest pr land --auto` refuses while another succeeds, SSH `quest admit --try` fails on host 1 vs returns `busy`, or `quest loop` ownership conflict). Confirm that `Ask first`, `judge`, and contributor PR boundaries are never bypassed.
3. **CLI & skill consolidation plan:** Recommend `quest next --apply` vs `quest step`, list exact read commands to keep vs fold/deprecate for external `/quest-run` clarity, and draft the minimal diff to `run.md`/`yolo.md` that would follow in a separate approved PR.
4. **Go / no-go decision:** Deliver a crisp adopt-vs-drop verdict and follow-up `/quest-plan` split if "adopt" wins; delete this quest once the spike doc is recorded.

## Role

- advice

## Related

- [T3 workflow orchestrator spike](/docs/spikes/t3-workflow-orchestrator.md) - prior zero-LLM coordination spike whose recorded gaps (`quest pr land` replay safety, empty vs non-empty `judge`, coordinator spend baseline) this spike starts from
- [CLI and internal API simplification](/quest/m1/cli-redesign/README.md) - parent simplification epic
- [PR #2896](https://github.com/kixel-ai/quest/pull/2896) - prose fix for [#2891](https://github.com/kixel-ai/quest/issues/2891) host-packing order that this spike aims to make mechanical
- [Replace quest wait decisions with T3's async question MCP tool](/quest/m1/t3-async-questions-upstream.md) - companion simplification of coordinator wait loops
