# [S] Run merge-queue Windows gate in parallel with Linux and trim redundant queue Nix shells

## Goal

Cut merge-queue candidate wall-clock latency on Windows-touching PRs and remove redundant Nix shell invocations in `.github/workflows/queue-build.yml`:

1. **Run `windows` in parallel with `linux`**: move the Windows-path selection check into a fast `select` job on `[self-hosted, public-linux-arm64]` (keeping all Linux merge-gate jobs self-hosted per [#2888](https://github.com/kixel-ai/quest/issues/2888)) that obtains the merge base and runs a full `git diff -z --no-renames --name-only "$BASE" "$GITHUB_SHA"` so `windows` starts immediately alongside `linux` instead of waiting serially behind `needs: linux`.
2. **Eliminate the redundant `nix develop .#js` shell for Windows selection**: match `WINDOWS_SENSITIVE_PATHS` in pure Bash + `gh --jq` (zero reliance on `bun` or standalone `jq` on the runner PATH, matching `.github/actions/queue-run/picks.sh`'s runner assumptions) with a unit test verifying parity against `scripts/queue-build.ts`.
3. **Update queue-watcher and telemetry job recognition (`packages/land/src/land-watch.ts`, `.github/workflows/queue.yml`)**: include `Queue build / Select` alongside `Queue build / Linux` and `Queue build / Windows / ` so `land-watch.ts` deduplicates `Queue build / Build` failures when `select` fails and `queue.yml`'s `post` job measures build start time from `select`.
4. **Reuse `Build quest from main` when `job.workflow_sha` is already built**: keep Nix's evaluation cache enabled on `Build quest from main` (serial step on a clean `main` checkout) and optionally reuse a persistent per-`workflow_sha` out-link if already present on the runner.

Non-goals: moving any Linux merge-gate job off `[self-hosted, public-linux-arm64]` (explicitly forbidden by [#2888](https://github.com/kixel-ai/quest/issues/2888)), using GitHub's truncated 300-file `compare` API file list instead of full `git diff`, changing `quest-land`'s single-candidate batch-and-bisect queue architecture, or modifying `queue.yml`'s OIDC-isolated `post` job security boundary.

## Plan

Verified during a read-only resource and concurrency audit on 2026-12-28:

- In `.github/workflows/queue-build.yml`, `windows` sets `needs: linux` solely to read `needs.linux.outputs.windows`, which is computed at the end of `linux` by running `git diff ... | nix develop .#js --command bun --no-env-file scripts/queue-build.ts windows`. Because `quest-land` tests one candidate batch at a time (`quest-queue/main/candidate`), every Windows-touching candidate serializes the full Linux gate plus 10–20 minutes of `windows-2022` execution.
- Spawning `nix develop .#js` solely to check changed paths against 12 static patterns adds unnecessary Nix evaluation/entry overhead on every candidate, and `.github/actions/queue-run/picks.sh` notes that self-hosted runners may lack standalone `jq` (and `bun` is not guaranteed outside Nix).

Implementation details:

- **`.github/workflows/queue-build.yml` and `scripts/queue-build.test.ts`:**
  - Add a lightweight `select` job on `[self-hosted, public-linux-arm64]` (carrying the exact same candidate `if:` guard as `linux`) that checks out the candidate with enough history to reach the merge base (finding `$BASE` via `gh api "repos/$GITHUB_REPOSITORY/compare/main...$GITHUB_SHA?per_page=1" --jq .merge_base_commit.sha`, as `picks.sh` does—never reading the 300-file-truncated `.files` array from the compare API), runs `git diff -z --no-renames --name-only "$BASE" "$GITHUB_SHA"`, and matches the changed paths in a small Bash helper (e.g., `.github/actions/queue-run/windows-select.sh` or inline step tested by `scripts/queue-build.test.ts` against `WINDOWS_SENSITIVE_PATHS` so the pattern list cannot drift, or retiring `scripts/queue-build.ts` once the Bash helper owns the single source of truth).
  - Have both `linux` and `windows` declare `needs: select` (with `windows` gated on `if: needs.select.outputs.windows == 'true'`) so they execute concurrently, and remove the old `Select the Windows gate` step from `linux`.
  - Keep `build` requiring `[select, linux, windows]` on `[self-hosted, public-linux-arm64]` and verify `Queue build / Build` still fails whenever `select`, `linux`, or a selected `windows` job fails or is cancelled.
  - Keep `Build quest from main` using Nix's normal eval cache (do **not** add `--no-eval-cache`, which would slow consecutive candidates on unchanged `main`), and optionally short-circuit `nix build` if a cached out-link for `job.workflow_sha` already exists on the runner.
- **`packages/land/src/land-watch.ts` and `.github/workflows/queue.yml`:**
  - Update `packages/land/src/land-watch.ts` (`gateFailed` check around line 790) to include `job.name === "Queue build / Select"` alongside `"Queue build / Linux"` and `"Queue build / Windows / "` so a `select` failure is not double-reported with `Queue build / Build`.
  - Update `.github/workflows/queue.yml` (`post` job `jq` filter around line 92) to include `"Queue build / Select"` when computing `.started_at`.
- **Verification:**
  - Add/update tests in `scripts/queue-build.test.ts` (testing the Bash selector directly on NUL-delimited paths, including >300 files and every `WINDOWS_SENSITIVE_PATHS` pattern) and `packages/land/test/` (testing `land-watch.ts` deduplication when `Queue build / Select` fails).
  - Run `just check` (including `arbitre --no-hints` and `shellcheck`) and `just test`.
  - Note: per `CONTRIBUTING.md`, `queue.yml` calls `queue-build.yml@main`, so changes to `queue-build.yml` take effect on the first candidate after landing.

## Related

- [Issue #2888](https://github.com/kixel-ai/quest/issues/2888) - requires all Linux merge-gate jobs in `queue-build.yml` to run on `[self-hosted, public-linux-arm64]`
- [Clean lifecycle-bin artifacts, singleflight Nix dev-shell captures, and cut redundant Nix/script work](/quest/m0/ci/worktree-disk-and-nix-eval-contention.md) - reduces Nix eval contention inside the Linux queue build itself
