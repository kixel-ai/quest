# [S] Spike overlap-aware quest next serialization on 14-day conflict history

## Goal

Measure via a zero-LLM 14-day offline replay in `docs/spikes/next-overlap-serialization.md` whether serializing `dispatch_start` in `quest next` when a ready quest's linked repository paths or epic directory overlap an already-open PR's changed files (`sweep.files`, already loaded in `packages/cli/src/pr/next/plan.ts:127`) prevents a meaningful share of `merge_conflict` drops without starving parallelism.

**Kill criteria:** drop overlap-aware `quest next` serialization if offline replay across `kixel-ai/quest` and `moq-dev/moq` shows it would have prevented `<25%` of 14-day `merge_conflict` drops OR false-positive-delayed `>20%` of clean starts.

Non-goals: changing live `quest next` ranking during this spike, adding new GitHub API calls (reuses `sweep.files` already fetched by `quest next`), or running LLMs to predict file touches.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` merge-conflict & CI failure audit): ✅ run a small offline replay spike first with explicit precision/recall kill criteria before changing `quest next` ranking (rejected: modifying `quest next` ranking directly without measuring false-positive throttling; dropping the idea without measuring).

Rationale: 14-day telemetry shows PR lifetime correlates sharply with conflict rate (`<30m`: 0.2%, `12-24h`: 14.2%, `>24h`: 23.0%), and `packages/cli/src/pr/next/plan.ts:127` already checks `sweep.files.includes(facts.prefix + path)` using zero extra API calls. However, many conflicts happen on unmentioned hub files (`README.md`, `Cargo.lock`) or due to review/human waits rather than starting two overlapping quests concurrently—so replay must distinguish preventable concurrent starts from unpreventable ones.

Implementation:

1. **Historical dataset extraction (`quest query` + local git)**:
   - Extract 14 days of `queue_events` (`merge_conflict` drops), `v_landed`, and `ui_pr_lifecycle` (`opened_at`, `merged_at`) for `kixel-ai/quest` and `moq-dev/moq`.
   - For each quest-backed PR (`quest/*`), reconstruct the exact set of concurrently open PRs at its `opened_at` timestamp, their changed files, and the starting quest file's text at its parent commit (extracting root-absolute markdown links `/path/to/file`, backticked repo paths, and the quest's epic directory).
2. **Overlap rule variants & evaluation**:
   - Evaluate three deterministic signals (zero LLM):
     - **Path-link overlap:** any explicit repo file/directory path referenced in the quest's `Goal`/`Plan` appears in an open PR's changed files.
     - **Same-epic overlap:** an open PR is implementing another quest in the same non-milestone epic directory.
     - **Combined (path-link OR same-epic)**, optionally excluding shared low-signal paths (`quest/README.md`, `README.md`) to avoid false-positive global serialization.
   - Report per-repo recall (% of `merge_conflict` drops caught at start time), false-positive rate (% of clean non-conflicting PRs delayed), simulated wait added, and a crisp go/no-go recommendation against the kill criteria.
3. **Deliverable**:
   - Commit the replay script, unit tests for path-extraction/matching, and `docs/spikes/next-overlap-serialization.md`.

## Related

- [Refuse Round 1 of quest review via offline merge-tree when the branch already conflicts with base](/quest/m0/review-merge-tree-conflict-preflight.md) - review-time conflict guard
- [Spike disjoint-cone parallel landing and sandboxed AST merge replay](/quest/m1/factory-2/spike-disjoint-cone-and-ast-merge.md) - queue-side parallelism spike
- [Deterministic orchestration, WIP caps, and efficiency visibility](/quest/m1/orchestrator/README.md) - parent epic
