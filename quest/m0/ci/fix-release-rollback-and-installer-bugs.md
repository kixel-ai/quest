# [S] Fix CLI release, rollback, and installer orchestration bugs

## Goal

Fix the verified release, rollback, lock-snapshot, and installer bugs across `scripts/release/{release-plan,release-lock}.ts`, `scripts/release/installer.sh`, and `.github/workflows/{release,rollback-release}.yml`, preserving manual `workflow_dispatch` fix publishing after a rollback (`docs/getting-started.md`, `release-plan.test.ts:119`).

Non-goals: nightly bisect/batch/promote workflows (tracked in `/quest/m0/ci/fix-nightly-red-and-batch-reliability.md`), or SLSA build-provenance attestations (`#2736`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ consolidate release status, draft cleanup, and rollback transitions into TypeScript while preserving manual `workflow_dispatch` releases during rollback pause (rejected: applying `paused` to `workflow_dispatch`, which would block shipping the fix after a yank).

- **Fix rollback and release orchestration (`scripts/release/release-plan.ts`, `.github/workflows/{release,rollback-release}.yml`):**
  - Consolidate GitHub release status reads, draft cleanup (deleting only `$TAG`, never all `v[0-9]*` drafts at `release.yml:352-356`), and rollback transitions into `scripts/release/` TypeScript so `rollback-release.yml:45` handles HTTP 404 on `releases/latest` cleanly (matching `release-status.sh:7-13`).
  - In `release-plan.ts:81-106` (`rollback`), enforce `release.prerelease === false` and `greater(limit, candidate)` even when `requested` is specified so rollback can never promote a prerelease or roll forward.
  - Make `rollback-release.yml:48-49` idempotent across partial failure (if marking `BAD_TAG` as `--prerelease` succeeds and promoting `target` as `--latest` fails, re-running recovers and promotes `target` instead of stranding `latest`).
  - Preserve `workflow_dispatch` bypassing the `paused` rollback state (`release-plan.test.ts:119`); if guarding against a concurrent rollback race on `workflow_dispatch`, compare only `latest` against the planned base without blocking on `paused`.
  - In `release-plan.ts:147` (`next`), use `git diff --name-only <released>..<head>` instead of `git log --format= --name-only --no-renames <released>..<head>` so merge-commit edits are included and reverted changes do not falsely trigger releases.
- **Fix `release-lock.ts` and `installer.sh`:**
  - In `scripts/release/release-lock.ts:44-53`, cover workspace `optionalDependencies`/`peerDependencies` and avoid throwing when root `package.json` references a `workspace:` dep outside `roots`.
  - In `scripts/release/installer.sh:26,57-64,71-73`, stage downloads via `mktemp "$dir/.quest.XXXXXX"` instead of fixed `"$dir/.quest.tmp"` (preventing concurrent-install races), handle binary-mode `*quest-...` checksum lines and CRLF `SHA256SUMS` (matching `install-check.ps1:49`), and strip trailing `/` from `QUEST_DOWNLOAD_URL`.
- **Proof & verification:**
  - Add state-machine tests over `(cut -> yank -> partial-failure -> retry -> manual-cut -> scheduled-cut)` in `scripts/release/release-plan.test.ts` plus shell integration tests for `installer.sh` (`*`-checksums, CRLF, trailing-slash URL, concurrent runs).
  - Run `just gate`.
