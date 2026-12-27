# [M] Gate releases on red suites, pin server-skew to deployed baseline, and add targeted Windows CI

## Goal

Prevent broken CLI releases and wire-skew telemetry data loss by gating `.github/workflows/release.yml` on zero open `quest/*/red/*.md` suites on `main` (with an explicit manual override), pinning `server-skew` to a deploy-updated `server-deployed` git tag (falling back to the latest `v*` release tag locally) and expanding its contract coverage, and running targeted Windows CI checks on PRs/candidates touching Windows-sensitive paths until fleet CI lands.

Non-goals: building the full `stable` promotion pipeline ([`release-check-target.md`](/quest/m0/ci/release-check-target.md)), modifying server deploy host configs here (file the `server-deployed` tag update in `kixel-ai/dotfiles`), or replacing GitHub Actions with the fleet CI scheduler ([`fleet-ci-schedules-and-retire-gha.md`](/quest/m0/ci/fleet-ci-schedules-and-retire-gha.md)).

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` of December 27 audit):
- ✅ Gate `.github/workflows/release.yml` on zero open `quest/*/red/*.md` files on `main` (with an explicit `workflow_dispatch` override input for emergency releases), and add targeted Windows CI gating on Windows-sensitive paths until fleet CI lands (rejected: keeping releases ungated on red suites; keeping Windows strictly nightly-only).
- ✅ Track the deployed `kixel.quest` server commit via a `server-deployed` git tag moved by the server deploy pipeline (falling back to the latest published `v*` release tag when absent locally, and extending skew checks beyond `POST` body `parse()` to cover `GET` routes, response schemas, and admission/status contracts) (rejected: committing a hand-maintained `deployed-floor.txt` on `main`; querying live `/api/health` in `check-skew.ts`; comparing only to `origin/main`).

Why:
- `v0.39.38` published straight off `917202a12` (`#2822`), the exact commit that filed `quest/m0/red/windows-test.md` two hours after `windows-test` failed 5 tests in run `52100456267`, because `release-plan.ts:43-60` and `release.yml:62-101` never check `quest/*/red/*.md`.
- `#2810` shipped `resumeLineage` in `v0.39.38` 6.5 hours after `#2784` landed on `main` because `check-skew.ts:9-12` only compares against `origin/main`, risking permanent HTTP 400 quarantine of top-level Claude telemetry (`send.ts:801-808,957-965`) whenever `kixel.quest` deploys lag `main`.

Implementation:
- **Release red-suite gate (`scripts/release/release-plan.ts`, `.github/workflows/release.yml`, `scripts/release/release-plan.test.ts`):**
  - Check `git ls-tree -r --name-only <head> -- quest/` for any `quest/*/red/*.md` (excluding `README.md`) in `release-plan.ts` (and/or `release.yml` pre-publish). When any red-suite quest exists on `main`, fail the release plan loudly naming the red suites unless an explicit `workflow_dispatch` boolean input (e.g. `allow_red_suites: true`) is passed.
- **Deployed-server tag baseline & expanded `server-skew` (`packages/server/scripts/check-skew.ts`, `packages/server/scripts/skew.ts`, `packages/server/test/wire/`, `docs/telemetry.md`):**
  - Have `check-skew.ts` resolve the `server-deployed` git tag (maintained by the server deploy pipeline; falling back to the latest published `v*` tag when `server-deployed` is absent locally, and checking `origin/main` as well) so new sender payloads must parse on the deployed server commit AND the new server must parse everything emitted at the latest `v*` release tag — preventing a same-day expand/send pair from passing CI before `kixel.quest` actually deploys. Document the `server-deployed` tag contract in `docs/telemetry.md` and ensure the CI checkout fetches tags.
  - Extend `skew.ts` beyond `POST` request `parse()` to check `GET` ingest routes, `POST /ingest/pr-state` response schemas, and endpoint admission/auth-header splits so breaking changes like `#2664`, `#2792`, `#2809`, and `#2564` are caught mechanically.
- **Targeted Windows CI gate (`.github/workflows/queue-build.yml`, `.github/workflows/platform.yml`, `scripts/queue-build.test.ts`):**
  - When a `queue-build.yml` candidate diff touches Windows-sensitive paths (`packages/cli/src/ci/mise*`, `packages/cli/src/review/claude-sandbox.ts`, `packages/cli/src/review/harnesses/codex.ts`, `packages/cli/src/pr/worktree-root.ts`, `packages/cli/src/quest/hooks/`, `packages/cli/src/quest/rules.ts`, `packages/cli/src/quest/codex-hooks.ts`, `packages/core/src/wrappers.ts`, `packages/cli/src/sys/disk-cache.ts`, `packages/cli/src/sys/job*`, `packages/test-support/src/temp.ts`), run `windows-check` and `windows-test` as part of the queue build before landing (keeping unrelated Linux-only PRs fast).
- **Verification:**
  - Tests in `scripts/release/` proving `release-plan.ts` refuses when `quest/m0/red/windows-test.md` is present and allows when overridden or absent.
  - Tests in `packages/server/` proving `check-skew.ts` catches a new emitted field whose expand commit is newer than the deployed-server floor, plus `GET`/response/admission contract breaks.
  - Tests in `scripts/queue-build.test.ts` verifying path selection triggers Windows on Windows-sensitive paths and skips it on unrelated edits.
  - Run `just check` and `just test`.

## Related

- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - eventual `stable` release promotion target
- [Move nightly/weekly schedules and promotion refreshes to fleet CI and retire self-hosted GHA callers](/quest/m0/ci/fleet-ci-schedules-and-retire-gha.md) - supersedes GHA Windows path gating once fleet CI runs Windows natively
