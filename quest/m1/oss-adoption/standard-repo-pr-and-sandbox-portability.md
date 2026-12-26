# [S] Support standard GitHub PR workflows without quest-land and fix non-NixOS reviewer sandbox diagnostics

## Goal

Remove four concrete friction points for external OSS maintainers on ordinary GitHub repositories (standard PR checks/approvals without `quest-land`, GitHub's default multi-merge-method and disabled auto-merge settings, and non-NixOS macOS/Linux hosts) with zero new top-level commands, zero extra GitHub API calls on `quest-land` repos, and zero changes to the fixed review model ladder:

- **Two-step `quest pr park` on normal PR-CI repos:** allow `quest pr park` to open and arm auto-merge on `quest-park/*` PRs when standard GitHub checks/approvals defer merging (reusing an existing open parking PR with identical quest text and exempting optional pending checks on `park` routines so reruns arm cleanly) instead of hard-refusing without `quest-land`.
- **Explicit merge method and actionable auto-merge refusals:** support optional `[repo] merge_method = "merge" | "squash" | "rebase"` in `quest.toml`, `--merge` / `--squash` / `--rebase` on both `quest pr ready` and `quest pr land`, and name GitHub's **Settings -> General -> Pull Requests -> Allow auto-merge** when `quest pr land` refuses a repo with auto-merge disabled.
- **Non-NixOS Claude reviewer sandbox paths & hints:** include existing `/opt/homebrew` in `claude-sandbox.ts` `SYSTEM` read paths (Apple Silicon Homebrew), append missing `bubblewrap`/`socat` package hints on Linux sandbox failure (`claude.ts`), and clarify the exit-3 error when only one reviewer CLI is installed on `[M]`+ PRs.

Non-goals: adding a new `quest doctor` command, adding extra `quest next` API calls on `quest-land` repos, relaxing Claude sandbox network/write/credential confinement ([2026-12-25 decision](/docs/decisions/2026-12-25-claude-reviewer-sandbox.md)), or lowering the two-seat `[M]`+ review bar ([2026-12-05 decision](/docs/decisions/2026-12-05-two-cross-family-seats.md)).

## Plan

1. **Allow two-step `quest pr park` on standard PR-CI repositories (`packages/cli/src/pr/routine.ts`, `packages/cli/src/pr/park.ts`, `packages/core/src/pr-policy.ts`):**
   - Change `parkedLanding(needs)` (`packages/cli/src/pr/routine.ts`) to return `"deferred"` instead of `null` when standard GitHub required checks, workflows, or approvals delay auto-merge without `quest-land` or GitHub Merge Queue (keeping `"watched"` for `quest-land` / Merge Queue and `"immediate"` for unprotected bases).
   - In `parkPull()` (`packages/cli/src/pr/park.ts`), allow `"deferred"` bases to push `parked/*`, open the `quest-park/*` PR with `Supersedes: #<draft> (head <sha>)`, and arm auto-merge via `deps.land(...)`, printing `once <parking-url> merges, run quest pr park <draft-url> to close the draft and delete its claim branch`. Re-running `quest pr park <draft-url>` already hits `earlier.filter(...)` + `mergedPull(...)` and retires the draft idempotently.
   - When an open `quest-park/*` PR already exists and its head commit already holds the exact same parked quest text (and `Supersedes:` pin), reuse that commit instead of force-pushing a new commit timestamp that restarts CI checks.
   - In `enqueueBlockers()` (`packages/core/src/pr-policy.ts`), exempt non-required pending checks (`checks_pending`) when `routine === "park"` (just as `checks_unreported` already exempts `parks`), so an optional lint workflow cannot permanently block arming auto-merge on a quest-only parking PR.

2. **Explicit merge method and actionable auto-merge refusal (`packages/core/src/manifest.ts`, `packages/cli/src/pr/enqueue.ts`, `packages/cli/src/pr/hold.ts`, `packages/cli/src/commands/pr.ts`, `packages/core/src/pr-policy.ts`):**
   - Add optional `[repo] merge_method = "merge" | "squash" | "rebase"` to `quest.toml` (`packages/core/src/manifest.ts`, default `null`).
   - Add mutually exclusive `--merge` / `--squash` / `--rebase` flags on `quest pr ready` and add `--merge` alongside existing `--squash` / `--rebase` on `quest pr land` (`packages/cli/src/commands/pr.ts`, updating `quest pr land` help text) so a maintainer can still choose a merge commit on a single PR even when `[repo] merge_method = "squash"` is set.
   - In `enqueueFacts()` (`packages/cli/src/pr/enqueue.ts`) and `land()` (`packages/cli/src/pr/hold.ts`), use the explicit flag or `[repo] merge_method` on ungated bases (clearing `ambiguousMethod` when supplied and allowed by repository settings and rulesets); clarify `ambiguous_method` in `pr-policy.ts` with concrete next steps (`set [repo] merge_method in quest.toml, leave one merge method enabled in GitHub Settings, or pass --squash/--merge/--rebase`).
   - In `land()` (`packages/cli/src/pr/hold.ts`), update the `!repository.allow_auto_merge` refusal to mention enabling **Allow auto-merge** in repository Settings -> General -> Pull Requests alongside `CONTRIBUTING.md` / `AGENTS.md` or `--direct`.

3. **Non-NixOS Claude sandbox paths & clear missing-CLI/sandbox hints (`packages/cli/src/review/claude-sandbox.ts`, `packages/cli/src/review/harnesses/claude.ts`, `packages/cli/src/review/review.ts`):**
   - In `claude-sandbox.ts`, add `"/opt/homebrew"` to `SYSTEM` (note `"/usr"` already covers `"/usr/local"`) and filter `SYSTEM` through `present(...)` before emitting `Read(/${dir}/**)` rules so Apple Silicon Homebrew toolchains are readable without emitting nonexistent paths or loosening any `denyRead`.
   - In `startsSandbox()` (`packages/cli/src/review/harnesses/claude.ts`), when Claude reports sandbox unavailable on Linux, inspect `which("bwrap", env)` and `which("socat", env)` and append the exact missing packages to the `ReviewerUnavailableError` message (`install bubblewrap and socat`).
   - In `packages/cli/src/review/review.ts`, clarify the exit-3 insufficient-reviewers error when a seat is missing on `[M]`+ so external maintainers immediately see that `[M]`+ (and guarded) reviews require both `claude` and `codex`, while `[XS]`/`[S]` writer PRs need only one.

4. **Verification:**
   - Add unit tests in `packages/core/test/` (`manifest.test.ts`, `pr-policy.test.ts` including `parks` exempting `checks_pending`) and `packages/cli/test/` (`routine.test.ts`, `park.test.ts` including open-PR reuse without force-push, `enqueue.test.ts`, `hold.test.ts` including `quest pr land --merge` over `[repo] merge_method = "squash"`, `claude-sandbox` / `claude`, and `review` exit-3 message).
   - Update `docs/pull-requests.md`, `docs/ci.md`, and `docs/review.md` (`scripts/docs.test.ts`).
   - Run `just check` and `just test`.

## Related

- [Confine Codex tool subprocesses natively, tighten contributor confinement, and escape review prompts](/quest/m0/security/codex-and-windows-reviewer-sandbox.md) - also modifies `packages/cli/src/review/claude-sandbox.ts`
