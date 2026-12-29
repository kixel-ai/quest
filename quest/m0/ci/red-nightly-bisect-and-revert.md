# [M] Automated bisect and draft revert PRs for red nightly suites

## Goal

Shrink mean time to recovery when a release-gating nightly suite flips red by upgrading `packages/land/src/land-watch-red.ts` to find the last run where that exact suite actually ran and passed (`lastGreenSha`), record the suspect commit range `(lastGreenSha..redSha]` in `quest/<milestone>/red/<suite>.md`, auto-open a draft revert PR (`quest-land/revert-<sha>`) when exactly one commit sits between a verified `<suite>` pass at `<culprit>^1` and `<redSha>` and reverts cleanly, and dispatch a platform-aware reusable `.github/workflows/bisect.yml` workflow on multi-commit or unverified-parent ranges to isolate the single culprit commit via `git bisect` + `quest test --only <suite>` and open a draft revert PR.

Non-goals: auto-merging revert PRs without review/queue gates, running builds or `git bisect` directly on the lightweight `quest-land` daemon host, or changing red-suite quest filing semantics for non-release-gating / `weekly` suites.

## Plan

Decided 2026-12-29 (maintainer, `/quest-plan` after `VISION.md`/`AGENTS.md` audit; explicitly amends [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)'s `packages/land` feature freeze for blast-radius containment, matching the companion `VISION.md` product-leverage bar):

- ✅ Adopt hybrid bisect + draft-revert automation in `packages/land` and `.github/workflows/bisect.yml`: record `(lastGreenSha..redSha]` in `red/<suite>.md`, auto-open a draft revert PR for verified 1-commit regressions directly from `quest-land`, and dispatch reusable platform-aware `.github/workflows/bisect.yml` on multi-commit ranges to isolate the culprit and open a draft revert PR (rejected: keeping `packages/land` strictly frozen against revert/bisect automation; single-commit-only with no bisect workflow; bisect-only without auto-opened draft revert PRs).

### 1. Verified `lastGreenSha`, suspect range, streak dedupe, and 1-commit draft revert (`packages/land/src/land-watch-red.ts`)

- **Verified `lastGreenSha` (never trust skipped-suite runs):** In `scanRed()` (`packages/land/src/land-watch-red.ts:292-357`), walk completed earlier scheduled runs of the same `workflow_id` on `base.ref` (`conclusion === "success"`, newest first) and inspect job logs for explicit proof that `<suite>` actually ran or hit a verified pass (`quest: ran <suite>` / `quest: cached (hit) <suite>` or matching `<suite>` pass summary in `quest test` output, skipping any run where `batch.yml` skipped `<suite>` as unchanged per `docs/github-actions.md`). Stop once a verified `<suite>` pass `lastGreenSha` is found (if none is found in the scan window, file the red quest without auto-revert or bisect).
- Fetch `lastGreenSha` into `context.root` and compute first-parent commits via `git rev-list --first-parent --reverse <lastGreenSha>..<redSha>` (capping displayed bullets at 30 commits if older). Record the verified `lastGreenSha..redSha` suspect commit range and commit subjects/PR numbers in `quest/<milestone>/red/<suite>.md` `## Plan` (preserving `parseRedQuest`/`updateRedQuest` round-tripping).
- **Streak-level deduplication in `red.json`:** Key revert/bisect tracking strictly by `(suite, lastGreenSha)` — **not** `redSha` — so a multi-night red streak while `main` advances never re-bisects or opens duplicate revert PRs on subsequent nights. Skip both auto-revert and `bisect.yml` dispatch whenever `red.json` already records an active revert PR or an in-flight/completed bisect for `(suite, lastGreenSha)`.
- **1-commit fast path:** only when `suspects.length === 1` AND `lastGreenSha === <culprit>^1` (proving `<culprit>`'s immediate first parent actually passed `<suite>`):
  - Check whether reversing `<culprit>` against `base.sha` applies cleanly using an index/worktree-free `git merge-tree --write-tree --merge-base=<culprit> <base.sha> <culprit>^1` (confirming exit 0 and zero conflicts without touching `context.root`'s working tree).
  - If clean and `(suite, lastGreenSha)` has no recorded revert PR in `red.json`, create a revert commit via `git commit-tree`, push branch `quest-land/revert-<culprit12>`, and open a **draft** PR targeting `base.ref` linking the red suite quest and failed run (never auto-merged; marked draft so `/quest-review` and a human/orchestrator verify before landing). Record the revert PR under `(suite, lastGreenSha)` in `red.json`.
  - If the reverse merge conflicts, note `"auto-revert skipped: conflict against base"` in the red quest without pushing a partial branch.

### 2. Platform-aware multi-commit bisect workflow (`.github/workflows/bisect.yml`)

- Add reusable `.github/workflows/bisect.yml` (`workflow_dispatch` + `workflow_call`, top-level `permissions: { contents: read }`, elevating `contents: write` / `pull-requests: write` only in the final bounded revert-PR job on `main`):
  - Inputs: `suite` (`quest.toml` test name), `good_sha`, `bad_sha`, `base_ref`, `os` (`linux` | `windows` | `macos`), `arch` (`arm64` | `x64`), `runner` (runner label / pool matching the failed job, e.g., `self-hosted,public-linux-arm64` for Linux, `windows-2022` / `windows-11-arm` matching `.github/workflows/windows.yml` + `platform.yml` for Windows-only suites like `windows-check`/`windows-test`, or `macos-15` for macOS), `red_quest` (path), `max_steps` (default `10`).
  - Select the runner from the `os`/`arch`/`runner` inputs so platform-scoped tasks (`os = ["windows"]`, etc., in `packages/core/src/manifest.ts:1493`) execute natively on their matching platform rather than failing on Linux; fail loud if `quest test --only "$SUITE"` exits 2 / reports platform mismatch instead of misclassifying it as a flake.
  - Verify `bad_sha` fails and `good_sha` passes `quest test --only "$SUITE" --no-cache` first (if `bad_sha` passes or `good_sha` fails with a real test failure, report `"flake / non-reproducible in bisect"` on the red quest PR/issue and exit cleanly without opening a revert PR).
  - Run `git bisect start --first-parent "$BAD_SHA" "$GOOD_SHA"` with `quest test --only "$SUITE" --no-cache`, bounded by `max_steps` and job `timeout-minutes`.
  - When a single culprit commit is isolated: if a clean revert against `base_ref` succeeds, push `quest-land/revert-<culprit12>` and open a **draft** revert PR citing the culprit, bisect run URL, and red quest; otherwise comment the culprit SHA and conflict details.
- In `land-watch-red.ts`, when `suspects.length > 1` (or `suspects.length === 1` without a verified `<culprit>^1` pass) and `(suite, lastGreenSha)` is not already recorded in `red.json`, derive `os`/`arch`/`runner` from the failed job and `quest.toml` task constraints and dispatch `.github/workflows/bisect.yml` on `base.ref` once per `(suite, lastGreenSha)`. If the repository lacks `.github/workflows/bisect.yml`, skip dispatch cleanly and still record the suspect range in the red quest.

### Verification

- Unit and fake-GitHub tests in `packages/land/test/land-watch-red.test.ts` covering: verified `lastGreenSha` discovery skipping unchanged-suite runs, suspect range extraction, clean 1-commit draft revert PR creation when `lastGreenSha === culprit^1`, 1-commit conflict fallback, `(suite, lastGreenSha)` streak deduplication across advancing `redSha`s, platform-aware multi-commit `bisect.yml` dispatch (including Windows-only suites), missing `bisect.yml` graceful skip, and `parseRedQuest`/`updateRedQuest` preservation.
- Validate `.github/workflows/bisect.yml` with `arbitre` (`just gate`), plus unit tests for the bisect helper script covering clean isolation, flake at `bad_sha`, pre-existing failure at `good_sha`, platform-mismatch fail-loud, and conflict fallback.

## Related

- [Two-stage CLI canary releases and one-command release rollback](/quest/m0/ci/release-canary-and-rollback.md) - companion blast-radius containment for CLI releases
- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - scheduled nightly workflows that feed `land-watch-red.ts`
