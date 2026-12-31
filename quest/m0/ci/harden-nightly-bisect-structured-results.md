# [S] Harden nightly bisect PR lookup and replace stdout scraping with structured quest test results

## Goal

Fix both live red-PR lookup bugs in `.github/workflows/bisect.yml` (`report-flake` at line 155 and `revert`'s conflict path at line 205), delete the misfiring stdout grep in `.github/scripts/bisect.sh` (trusting `quest test`'s existing exit code `2`), and replace stdout regex scraping in `packages/land/src/land-watch-red.ts` (`verifiedSuitePass`) with a structured per-suite `quest test` result summary.

Non-goals: expanding automated revert scope beyond draft PRs on release-gating suites, or removing `#2989` before its 30-day live evaluation.

## Plan

Decided 2026-12-30 (maintainer, `/quest-plan` after 24h PR audit of `#2989`):

- ✅ Keep `#2989`, fix its live PR-lookup bugs, and replace its stdout prose regexes with `quest test`'s existing exit code `2` plus a structured suite summary contract paired with a 30-day ROI check (rejected: reverting `#2989` immediately; patching only `bisect.yml` while keeping prose log scraping intact).
- **Fix both red-PR lookup sites in `.github/workflows/bisect.yml` (`report-flake` line 155 and `revert` conflict path line 205)**:
  - `quest-land` enqueues `quest-land/red-...` PRs immediately (`docs/merge-queue.md`), so the red-quest PR is frequently **merged** before a bisect finishes (up to 90 minutes). Replace both copies of `gh pr list --state all --limit 100` body-substring matching with one shared deterministic lookup: pass the exact red-quest PR number (or exact `quest-land/red-...` head branch) as a workflow dispatch input from `packages/land/src/land-watch-red.ts` (falling back to `--head <exact-red-branch>` across open and merged PRs when dispatched manually), so comments always target the exact red-suite PR even after it merges and never hit an unrelated planning PR or fall off the 100-PR window.
- **Delete the misfiring platform-mismatch grep in `.github/scripts/bisect.sh`**:
  - `quest test --only <suite>` on an unsupported platform already throws `InputError` (`packages/core/src/manifest.ts:1608`), which exits `2` (`packages/cli/src/commands/failure.ts:109-119`), and prints `task <name> runs only on ...` (which the existing grep in `bisect.sh:20` does not even match, so the grep can only misfire when a real failing test prints `unsupported platform`). Delete the grep in `bisect.sh:20`, trust `$status` directly (`0` pass, `1` test failure, `>= 2` invocation/platform error), and update the fixtures in `scripts/bisect.test.ts` that fake `platform mismatch` with exit `1` to exit `2`.
- **Structured per-suite summary for `verifiedSuitePass()`**:
  - Emit a compact, versioned single-line machine-readable summary per suite (or structured JSON report containing `{ suite, status, os, arch }`) from `quest test` so `verifiedSuitePass()` in `packages/land/src/land-watch-red.ts` parses structured suite outcomes instead of regex-matching `quest: ran ...` / `cached (hit)` human formatting. Keep a minimal expand-contract fallback in `verifiedSuitePass()` only while older CLI binaries remain in scheduled logs, then remove the legacy regex.
- Update `scripts/bisect.test.ts`, `packages/land/test/land-watch-red.test.ts`, and `packages/cli/test/test.test.ts` to cover both `bisect.yml` comment sites (including merged red-quest PRs), exit-code-2 platform errors without stdout grepping, and structured suite pass detection.

## Related

- [Evaluate nightly bisect and draft revert ROI after 30 days](/quest/m1/evaluate-nightly-bisect-roi.md) - judges whether `#2989` pays for its ~1,058 LOC after 30 days of live runs
