# [S] Harden ci-alert, bisect workflow/script, setup-mbx, and Nix wrappers

## Goal

Close the verified trust-boundary, cross-platform, and packaging bugs across `scripts/ci-alert.ts`, `.github/workflows/bisect.yml`, `.github/scripts/bisect.sh`, `.github/actions/setup-mbx/`, `nix/{server,mk-flake,lock}.nix`, and `nix/mbx-shell-hook.sh`.

Non-goals: changing the Nix cache Worker (tracked in `/quest/m0/ci/harden-nix-cache-worker.md`), or evaluating nightly bisect ROI (`/quest/m1/evaluate-nightly-bisect-roi.md`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ fix all verified `ci-alert`, `bisect`, `setup-mbx`, and Nix wrapper/lock bugs in one focused CI/packaging PR with direct regression tests (rejected: bundling unrelated Cloudflare Worker changes in the same PR).

- **Fix deleted/moved tag spoofing in `scripts/ci-alert.ts:53-67,103-107`:**
  - Verify `run.head_sha` is actually reachable on protected `refs/heads/<ref>` (not merely that `refs/tags/<ref>` no longer resolves to `run.head_sha`) before setting `landed = true` and forwarding logs to `ALERT_URL`.
- **Harden `.github/workflows/bisect.yml` and `.github/scripts/bisect.sh`:**
  - Parse multi-label self-hosted `inputs.runner` cleanly (`fromJSON` when JSON array, `bisect.yml:94`).
  - Verify `inputs.base_ref` is a protected branch and that `inputs.bad_sha` and `inputs.good_sha` are both ancestors of `refs/heads/<inputs.base_ref>` (with `good_sha` an ancestor of `bad_sha`) before running bisect or `revert` (honoring `inputs.base_ref` instead of hardcoding `main`).
  - Replace embedded `${GH_TOKEN}` in `.git/config` (`bisect.yml:225`) with `git -c credential.helper='!gh auth git-credential'`.
  - In `bisect.sh:10,49-95`, resolve the git dir via `git rev-parse --git-dir` (supporting worktrees), run `git reset --hard && git clean -fdx` between `BAD_SHA`, `GOOD_SHA`, and bisect steps, and check `bisect_status` *before* `git rev-parse refs/bisect/bad`.
- **Fix Windows `setup-mbx` CRLF and Nix wrapper/lock edge cases:**
  - Strip `\r` from `mbx setup --status` in `.github/actions/setup-mbx/action.yml:110` and reject embedded `\r`/`\n` in `configure.sh:84-98` (adding `--retry` + `--proto '=https'`).
  - Fix `nix/server.nix:58-61` to use `${PATH:+:$PATH}` (or `makeWrapper --prefix PATH :`) so empty `PATH` never injects `.` into `PATH`; add a `PATH=""` check in `nix/server-check.nix`.
  - Fix `nix/mbx-shell-hook.sh:10-16` (`PATH` deduplication and `/`-root safety), `nix/mk-flake.nix:296-303` (avoid silently discarding `perSystem` `devShells.default`), and `nix/lock.nix:10-83` (support `npm:` aliased deps via `entry[1]`, avoid stripping `,}`/`,]` inside JSON strings, fail fast on unresolved workspace deps).
- **Proof & verification:**
  - Add regression tests for `ci-alert.ts` (deleted/moved `main`/`stable` tags), `bisect.sh` (dirty working tree, worktree `.git` file, non-ancestor SHAs, custom `base_ref`), `setup-mbx` Windows CRLF shim output, `nix/server-check.nix` empty `PATH`, and `nix/lock.nix` aliased npm packages.
  - Run `just gate`.
