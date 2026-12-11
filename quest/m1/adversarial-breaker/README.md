# Pilot adversarial breaker on L-XL PRs

## Goal

Ship `quest break`, a standalone CLI command invoked by `/quest-review` in a deterministic 25% pilot on write-access (or taken-over and live-cleared) `L`-`XL` PRs that runs `gpt-6.2-sol` in an isolated disposable worktree through `quest gate` to compile and execute a minimal failing reproducer against the PR head after prose review settles. Any verified reproducer demonstrating a contract, Goal, or invariant violation blocks `/quest-review` until fixed (or refuted with evidence via maintainer acceptance), while `quest review` preserves its strict zero-execution sandbox invariant (`just review-sandbox`).

This epic's pilot readout lives in [readout.md](/quest/m1/adversarial-breaker/readout.md) (blocked on [cli.md](/quest/m1/adversarial-breaker/cli.md) plus a mature cross-repo sample window), so epic children stay unblocked while the pilot collects data.

Non-goals: executing PR code inside `quest review` itself; running untrusted contributor PRs before both takeover and live `security-pass clear`; testing replacement of Seat 2 (Opus) during this additive pilot; or adding synthetic offline eval suites.

## Plan

Decided 2026-12-09 (maintainer, `/quest-plan`):

- ✅ **Integration & trust boundary:** separate `quest break` command called by `/quest-review` on write-access or taken-over + live-cleared heads as an additive pass after prose review settles, preserving `quest review`'s zero-execution sandbox invariant (rejected: executing code inside `quest review` on trusted heads; replacing Seat 2 Opus during the pilot).
- ✅ **Eligibility, A/B split, & model:** 25% deterministic pilot (75% control) on `L`-`XL` PRs (amended 2026-12-10 when `RISK.md` and `low`/`medium`/`high` risk tiers were scheduled for deletion in [delete-risk-classification.md](/quest/m1/delete-risk-classification.md), replacing the original High-risk `M`-`XL` filter with size-only `L`-`XL` to keep a comparable volume without `tier`), running `gpt-6.2-sol` at the nominal `REVIEWS[size]` Codex effort (`sol("xhigh")` across `L`/`XL`, unaffected by `reviewShift`, so cost and catch rate are not confounded with rung exploration) in an isolated disposable worktree through `quest gate` (rejected: 75% on `L`/`XL`; 25% on all `M`-`XL` PRs).
- ✅ **Gating behavior:** blocking in `/quest-review` on a verified failing reproducer that violates a documented contract, stated quest Goal, or explicit invariant, evaluated skeptically like a review finding (normally fixed, keeping the reproducer as a regression test when existing suites lack that coverage, or refuted/accepted via `QUEST_USER_ASKED=1` if it challenges an intended change) (rejected: shadow / report-only first).

Shared design, settled here for every child:

- **Deterministic arm, no `arm` wire field:** `breakerPilot(key, size)` hashes `sha256("breaker:<owner/repo#number>")[0] < 64` (25%) for `size` in `["L", "XL"]`. Do not add an `arm` field to the wire (which collides with writer `arm` `A`/`B` in `packages/core/src/core/record.ts` and omits control rows); recompute the arm deterministically at readout time across all `L`-`XL` PRs, matching `reviewShift` (`packages/cli/src/models.ts`).
- **Deploy-ordered telemetry (`server-skew`):** `server-skew` rejects any PR whose sender emits a new `ROLES` enum value (`"breaking"`, shared by `records.role` and `decisions.actor.role`) or breaker outcome fields/enum values before the deployed server accepts them. Mirror [cache-savings-digest](/quest/m1/cache-savings-digest/README.md): expand `packages/core` and `packages/server` first under `Unsent` (new optional fields) and `Unemitted` (new enum values in `packages/server/test/wire.ts`), verify production rollout, and only then ship the CLI sender and `/quest-review` integration.
- **OS sandboxing split (2026-12-10 backlog audit):** ✅ ship `quest break` v1 in [cli.md](/quest/m1/adversarial-breaker/cli.md) (`[M]`) for write-access authors with disposable worktree + env/HOME credential scrubbing, and split cross-platform OS sandboxing (Linux namespaces/Landlock + macOS Seatbelt, reusing `agy-macos-seatbelt.md` / `gate-private-tmpfs.md` helpers, which also enables taken-over + live-cleared contributor PRs) into [sandbox.md](/quest/m1/adversarial-breaker/sandbox.md) (rejected: bundling both OS sandboxes into v1 as `[XL]`).
- **Readout scope:** Because `quest break` runs *after* prose review passes on the head, every reproduced defect is strictly incremental (missed by both Sol and Opus prose seats). Pool all Quest repositories for the readout in [readout.md](/quest/m1/adversarial-breaker/readout.md), lead with incremental reproduced catch rate and added cost/PR, require a powered cross-repo sample with confidence bounds before drawing escape-rate conclusions, and restrict the decision to retaining, widening, or dropping the additive pass.

## Related

- [Upgrade shipped rules and audits for code-level verification, 10x planning, and prose sunset](/quest/m1/deterministic-verification-and-plan-ambition.md) - sibling quest updating Quest's rules and recurring audits
- [Mistake audit](/quest/m1/mistake-audit.md) - tracks contract (25%) and race (22%) escapes that `quest break` targets
- [Model check](/quest/m1/model-check.md) - reviews pilot cost/quality readouts and ladder updates
