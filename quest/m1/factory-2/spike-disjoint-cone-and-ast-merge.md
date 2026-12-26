# [M] Spike disjoint-cone parallel landing and sandboxed AST merge replay

## Goal

Quantify how much merge-queue wait time, innocent bisection churn, and `merge_conflict` drops (~441 conflicts / 1,282 drops in 30 days) can be eliminated without weakening pre-merge `main` safety, via a zero-LLM 30-day offline replay over `moq-dev/moq` and `kixel-ai/quest` documented in `docs/spikes/disjoint-cone-and-ast-merge.md`:

1. **Disjoint-cone parallel landing replay (for `m0/ci` fleet scheduler):** replay 30 days of `queue_events`, `v_landed`, and `quest.toml` path/package graphs for `moq-dev/moq` and `kixel-ai/quest` to compare the real current baseline — **FIFO 8-PR batching plus parallel two-half bisection (`candidate-b`, [land-queue.ts](/packages/land/src/land-queue.ts)) for opted-in repos such as `kixel-ai/quest`** — against **disjoint dependency-cone partitioning** (where commuting package/file cones build in parallel and compose onto `main` via `git merge-tree`). Target any follow-up live implementation strictly at the incoming `m0/ci` central fleet CI scheduler ([fleet-ci-scheduler-and-workers.md](/quest/m0/ci/fleet-ci-scheduler-and-workers.md)) with zero legacy GHA multi-candidate branch plumbing.
2. **Sandboxed AST commutative merge replay:** replay 100 real non-quest `merge_conflict` queue drops from `kixel-ai/quest` and `moq-dev/moq` through a tree-sitter / `mergiraf` structural merge driver prototype (designed to execute strictly inside a credential-free container sandbox on the land host, never inside credentialed `quest-land`), verifying every clean merge against `quest check` and the repo's typecheck/compiler.
3. **Split review-carry classification & trust-boundary evaluation:** classify every resolved AST conflict into:
   - **Declarative/commutative zones** (imports, sorted lists/registries, exports, Nix attrsets, `quest.toml` sections) eligible to auto-carry `quest review`, vs
   - **Executable/function-body merges** that require a fresh diff-only review round (eliminating the writer iterate round without silently bypassing review).
   - Explicitly specify and evaluate the required trust-boundary change in credentialed `quest-land`: the existing `[land.generated]` `--generator` protocol restricts staging strictly to declared generated paths (`packages/land/src/land-generated.ts`), so live AST merging requires a **new publishing path in credentialed `quest-land`** with declarative-zone verification enforced *outside* the sandbox — make that trust expansion an explicit part of the go/no-go decision.
4. **Deliverable:** publish `docs/spikes/disjoint-cone-and-ast-merge.md` with exact wait-time/bisection/conflict numbers (measured above existing `candidate-b` parallel bisection), semantic mismerge audit results, the credentialed publishing-path trust analysis, and a go/no-go spec.

**Kill criteria:** abort if disjoint-cone partitioning cuts innocent-PR queue wait by `<35%` above the existing batching + parallel-bisection baseline, OR structural AST merge cleanly resolves (and passes typecheck/compile) `<40%` of non-quest `merge_conflict` drops, OR replay verification uncovers any silent semantic mismerge in declarative auto-carry zones.

Non-goals: modifying live `quest-land` queues during the spike, adding multi-branch `candidate-<cone>` support to legacy GHA workflows, executing untrusted AST merge code inside credentialed `quest-land`, or relaxing `main` pre-merge green guarantees.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` of Software Factory 2.0 spikes):

- ✅ Run offline 30-day replays for both disjoint-cone/AST merge and optimistic Lane-1 classification first, shipping disjoint-cone + AST merge ahead of any live optimistic-merge decision (rejected: dropping optimistic merge permanently before measuring; shipping live optimistic merge directly in this epic).
- ✅ Run structural AST merging strictly inside a credential-free container sandbox (never in credentialed `quest-land`), auto-carrying `quest review` **only** for provably declarative/commutative zones (imports, sorted lists/registries, Nix attrsets, `quest.toml`) while requiring a fresh diff-only review round for function-body merges (rejected: carrying review across all AST merges like `[land.generated]`; never carrying review on any AST merge).
- ✅ Run the 30-day offline replay immediately (no `m0/ci` wait), and target any live disjoint-cone rollout strictly at the incoming `m0/ci` fleet CI scheduler with zero throwaway legacy GHA `candidate-<cone>` branch plumbing, consistent with [2026-12-25-fleet-ci-and-quest-run.md](/docs/decisions/2026-12-25-fleet-ci-and-quest-run.md) (rejected: also adding multi-branch candidate plumbing to legacy GHA `quest-land`).

Implementation guidance:

1. **Disjoint-cone simulator (`quest query` + `quest.toml`):**
   - Extract 30 days of `queue_events` (enqueued, testing, landed, dropped, build durations, bisection sequences) plus changed paths per PR for `kixel-ai/quest` and `moq-dev/moq`.
   - Model both FIFO 8-PR batching with parallel `candidate-b` bisection (for opted-in repos like `kixel-ai/quest`) and serial bisection (where not opted in) as the baseline, then simulate disjoint dependency-cone lanes + `git merge-tree` composition against the exact historical arrival stream. Measure p50/p95 queue wait, wasted bisection builds, and conflict rate.
2. **AST structural merge, declarative verifier & publishing-path analysis:**
   - Sample 100 real non-quest `merge_conflict` drops from git/ClickHouse history across TypeScript, Rust, Nix, and TOML files.
   - Replay each 3-way merge (`base`, `head`, `tip`) through `mergiraf` (or equivalent tree-sitter structural merge driver) inside a disposable worktree, classify whether every auto-resolved hunk falls solely inside declarative/commutative AST nodes vs function bodies, and verify every clean merge with `quest check` + `tsc`/`cargo check` (gated via `quest gate`) and diff inspection against the actual human/agent resolution that eventually landed.
   - Specify the credentialed `quest-land` publishing path and host-side declarative-zone verifier needed beyond `[land.generated]`'s strict declared-path staging (`packages/land/src/land-generated.ts`), so the maintainer can weigh that trust-boundary change in the go/no-go pick.
3. **Deliverable:**
   - Commit the replay scripts, unit tests for declarative-zone classification, and `docs/spikes/disjoint-cone-and-ast-merge.md`.

## Related

- [Software Factory 2.0 spikes](/quest/m1/factory-2/README.md) - parent epic
- [Ship central fleet CI scheduler and pull-based workers](/quest/m0/ci/fleet-ci-scheduler-and-workers.md) - live execution target for disjoint-cone parallel lanes
- [Spike optimistic fast-track lane classifier on 30-day landings](/quest/m1/factory-2/spike-optimistic-lane-classifier.md) - sibling queue-latency spike evaluated on the same 30-day dataset
- [Decouple merge-conflict magnets and package blast radius](/quest/m1/conflict-decoupling/README.md) - complementary manual conflict-hotspot reduction
