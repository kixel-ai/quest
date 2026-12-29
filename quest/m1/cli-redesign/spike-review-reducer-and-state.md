# [S] Spike: stateless RoundRecord reducer and structured PR state for quest review

## Goal

Run a time-boxed throwaway spike evaluating whether `packages/cli/src/review/` (~9.6k LOC) and `packages/github/src/review-trust.ts` (~750 LOC) can be collapsed into an append-only `RoundRecord[]` pure reducer paired with structured review state, while preserving every settled review policy and security boundary, and deliver a clear adopt-vs-drop recommendation in `docs/spikes/` without changing production code in this spike.

Specifically, prototype and evaluate:

1. **Pure `reduceRounds(rounds) -> ReviewState` core:** Replace mutable local `.git/quest/` `State`/`Session` tracking (`sessions`, `tallies`, `floor`, `pending`, `turns`, `continuedFrom`, `held`, `unneeded`, `relieved`) with an immutable append-only `RoundRecord[]` log reduced purely on read, testing parity against the full scenario matrix in `packages/cli/test/review-rounds.test.ts`, `packages/cli/test/review-accept.test.ts`, `packages/cli/test/review-second.test.ts`, `packages/cli/test/review-contributors.test.ts`, and `packages/cli/test/review-hydrate.test.ts` (two-seat M–XL + Neon fallback, round 2+ second-seat skipping, contributor `Security pass:` sole-settler rules, cross-host open-finding merge, `--new`, `--harness`, moved acceptance, and orchestrator acceptance).
2. **Structured attestation & state storage compatible with external PAT/OAuth `/quest-run` users:** Because GitHub Check Runs require a GitHub App (unavailable to external `gh` CLI users), compare concrete alternatives to the current 3-way split (`.git/quest/` + ClickHouse `hydrate.ts` + 140-character regex `ATTESTED` commit status):
   - **Option A:** Keep the writer-verified commit status carrying merge-base binding (`targetUrl` diff compare URL per `bindingFault` in `packages/github/src/review-trust.ts`), outcome, contributor security pass + body digest, `decisions`, and `asks` gates (or specify how `quest-land` reads and cryptographically/author-verifies any moved fields), paired with a canonical structured PR artifact (hidden JSON comment or `refs/quest/reviews/<pr>` ref) for round/finding visibility while strictly keeping local-only replay trust per [2026-12-27-revert-cross-host-replay.md](/docs/decisions/2026-12-27-revert-cross-host-replay.md).
   - **Option B:** Simplified local-only append-only `RoundRecord[]` store with a versioned structured commit status (retiring ClickHouse `hydrate.ts` cross-host finding merge and legacy regex branches).
3. **Isolated snapshot with its own Git directory for reviewer confinement:** Because `detachedReview` (`packages/cli/src/review/worktree.ts`) already uses a detached worktree that still shares the clone's common `.git/config`, evaluate reviewing against a separate local clone without remotes (its own `.git/` with no remote URLs, credential helpers, or `extraHeader`) to determine whether `embeddedGitCredential` (called from `packages/cli/src/review/seats.ts` and `packages/cli/src/review/triage.ts`) can be retired while keeping Claude Code's native sandbox per [2026-12-25-claude-reviewer-sandbox.md](/docs/decisions/2026-12-25-claude-reviewer-sandbox.md) (and leaving `LOGIN_PATHS`, which protects out-of-home credentials like `KUBECONFIG`/`AWS_SHARED_CREDENTIALS_FILE`, intact unless replaced by an allow-only read policy).

Non-goals: changing model ladders, two-seat M–XL / Neon backup policy ([2026-12-27-restore-two-seats-and-neon.md](/docs/decisions/2026-12-27-restore-two-seats-and-neon.md)), or A/B experiments; re-enabling cross-host telemetry replay of passing reviews ([2026-12-27-revert-cross-host-replay.md](/docs/decisions/2026-12-27-revert-cross-host-replay.md)); wrapping the Claude CLI in outer `bwrap`/Seatbelt ([2026-12-25-claude-reviewer-sandbox.md](/docs/decisions/2026-12-25-claude-reviewer-sandbox.md)); or implementing the production rewrite inside this spike.

## Plan

Decided 2026-12-28 (maintainer, `/quest-plan` after read-only rewrite-spike audit):

- ✅ Run a time-boxed throwaway spike evaluating a pure `RoundRecord[]` reducer, PAT-compatible structured review state, and stripped-snapshot confinement before rewriting `packages/cli/src/review/` (rejected: rewriting `review/` directly without proving scenario parity and PAT/OAuth trust constraints; leaving the 9.6k-LOC review subsystem unexamined).

Evaluation criteria (record findings and an adopt-vs-drop recommendation in `docs/spikes/review-reducer-and-state.md`):

1. **Scenario parity & LOC delta:** Prototype `reduceRounds(RoundRecord[])` in scratch/test code and verify all edge cases from `review-rounds.test.ts`, `review-accept.test.ts`, `review-second.test.ts`, `review-contributors.test.ts`, and `review-hydrate.test.ts`; quantify which files and LOC in `packages/cli/src/review/` and `packages/github/src/review-trust.ts` can be deleted.
2. **Trust & external-user boundary:** Verify every security invariant (merge-base `targetUrl` binding per `bindingFault`, authenticated `asks`/`decisions` gates read by `quest-land`, contributor body-digest binding, write-access verification on statuses, zero unverified cross-host pass replay, no GitHub App requirement for external `/quest-run`, and clean `quest-land` compatibility).
3. **Confinement simplification:** Test an isolated local clone with its own remote-free `.git/` against Claude native sandbox, Codex sandbox, and Antigravity `read_file`-only review on Linux and macOS (and note Windows behavior) to measure whether `embeddedGitCredential` (across `seats.ts` and `triage.ts`) becomes redundant without weakening `LOGIN_PATHS`.
4. **Go / no-go decision:** Deliver a crisp adopt-vs-drop verdict with a sequenced slice plan (e.g., reducer first, attestation/confinement second) if "adopt" wins; delete this quest once the spike doc is recorded.

## Role

- advice

## Related

- [CLI and internal API simplification](/quest/m1/cli-redesign/README.md) - parent simplification epic
- [Restore two-seat reviews from M and back them up with Neon](/docs/decisions/2026-12-27-restore-two-seats-and-neon.md) - settled seating invariant to preserve
- [Revert cross-host review replay](/docs/decisions/2026-12-27-revert-cross-host-replay.md) - settled security invariant prohibiting telemetry-only pass replay
- [Confine Claude reviewers with the native sandbox](/docs/decisions/2026-12-25-claude-reviewer-sandbox.md) - settled Claude confinement invariant to preserve
