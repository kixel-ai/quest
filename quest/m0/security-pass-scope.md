# [S] Scope security pass findings and prevent clean-pass blocks

## Goal

Only threats to the maintainer, host, CI, credentials, dependencies, or repository integrity count as `Security pass:` findings, and a clean pass never blocks clearance.

Non-goals: relaxing the requirement that real `Security pass:` findings be fixed and re-reviewed (never waived via `--accept` or tiebreaker dismissal), or changing contributor PR body-digest binding.

## Plan

Decided 2026-12-21 (maintainer, `/quest-import`): ✅ restrict Security pass: findings to threats against the maintainer, host, CI, credentials, dependencies, or repository integrity (keeping deliberate test/check/proof weakening in scope and excluding incomplete coverage) and fold #2282 so a clean pass never blocks clearance (rejected: prompt-wording fix only; keeping current scope; closing #2282 as one-off).

- **Structured security-pass clearance (`#2282`):** In `packages/cli/src/review.ts`, add a required `securityPass: "clear" | "failed"` field to the contributor review output schema (omitted on writer PRs) so reviewers have an explicit structured field to report a clean pass instead of emitting a placeholder finding like `"Security pass: no issue found"`. In `verdict()`, validate consistency: reject `securityPass === "clear"` if any finding matches `securityFinding(title)` (`packages/github/src/review-trust.ts:47`), and reject `securityPass === "failed"` if no finding matches `securityFinding(title)`. This blocks clean-pass false positives structurally without brittle text-matching that could hide a real finding. Update `securityOf()` (`packages/cli/src/review-record.ts:986-998`) to require `securityPass === "clear"` alongside no open `Security pass:` findings on contributor rounds.
- **Scoped `Security pass:` definition (`#2306`):** Tighten `contributorPrompt()` (`packages/cli/src/review.ts:3786-3797`) so `Security pass:` covers only threats to the maintainer, host, CI, credentials, dependencies, or repository integrity — workflow/CI changes, code executed by merge queue or maintainer hosts (`build.rs`, `justfile`, scripts, Nix, git hooks), dependency/lockfile changes, credential reads or exfiltration, prompt injection aimed at agents, and deliberate weakening or bypassing of existing tests, checks, or proofs. Explicitly instruct reviewers to report ordinary correctness bugs, incomplete test coverage, and proof-completeness gaps as regular non-`Security pass:` findings.
- **Share the security-pass definition with cross-check and tiebreaker:** Include the security-pass scope definition (not only `contributorBody()`) in `crossCheck()`'s shared `context` (`packages/cli/src/review.ts:5637-5641`) so peer cross-check (`crossPrompt`) and the tiebreaker (`disputePrompt`/`advicePrompt` in `packages/cli/src/tiebreak.ts:291-318`) judge `Security pass:` findings against the same threat boundary. Keep `needsDecision` and `mapRulings` (`packages/cli/src/tiebreak.ts:427-444`) conservative so disputed `Security pass:` findings never auto-close without maintainer review, while the tiebreaker explicitly notes when a finding falls outside the security-pass scope.
- **Verification:** Add unit tests in `test/review-forks.test.ts`, `test/review-tiebreak.test.ts`, and `test/status.test.ts` covering: contributor schema `securityPass` requirement (and omission on writer PRs); `verdict()` rejecting `securityPass: "clear"` paired with a `Security pass:` finding and `securityPass: "failed"` with none; `contributorPrompt()` distinguishing deliberate weakening from incomplete coverage/proofs; `crossCheck()` passing the security-pass scope definition to cross-check and tiebreaker turns; and `securityOf()` clearing and failing accordingly.

## Closes

- [#2306](https://github.com/kixel-ai/quest/issues/2306)
- [#2282](https://github.com/kixel-ai/quest/issues/2282)
