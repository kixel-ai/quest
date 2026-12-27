# [S] Re-evaluate Mise and jdix as a Nix / Dependabot / dotfiles replacement

## Goal

Re-run the empirical 2026-12-27 spike on `jdx/mise` and `jdx/jdix` one month after filing upstream blockers, and deliver a clear adopt-vs-drop decision for the remaining four tracks (`mise x --flake` / `jdix`, `mise deps upgrade` / `--pr`, `mise bootstrap`, and `mise dot`) without migrating any repository during this spike.

Non-goals: adopting tools that regress NixOS/Windows compatibility or warm dev-shell latency, replacing `arbitre` (already planned in [/quest/m1/adopt-arbitre.md](/quest/m1/adopt-arbitre.md)), or setting up a standing recurring monitor.

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` after empirical spike on `mise v2026.12.20`, `jdix v1.8.1`, `arbitre v3.2.0`):

- ✅ Schedule a one-shot re-evaluation in 1 month (`2027-01-27`) linked to the upstream `jdx/jdix` and `jdx/mise` issues filed on 2026-12-27 (rejected: 3-month schedule; 6-month schedule; indefinite wait with no date; standing recurring check; adopting `mise deps upgrade --pr` or pivoting off Nix dev shells immediately).

2026-12-27 baseline & blockers to re-check on Linux (`aarch64` NixOS) and against `quest` + `moq-dev/moq`:

1. **`mise x --flake` / `jdx/jdix` (baseline: `jdix v1.8.1`, `mise v2026.12.20`):**
   - Check status of [jdx/jdix#1203](https://github.com/jdx/jdix/issues/1203) (hardcoded `/usr/bin/bwrap` broke `jdix dev` and `mise x --flake` on NixOS even with `bwrap` on `PATH`).
   - Check status of [jdx/jdix#1204](https://github.com/jdx/jdix/issues/1204) (`jdix ls` rejected `moq-dev/moq`'s nested `follows` lockfile that Nix accepts).
   - Check status of [jdx/mise#17657](https://github.com/jdx/mise/issues/17657) (`mise ls-remote nix:<pkg>` failed with `no indexed Nix output ... on linux-arm64`).
   - Re-benchmark warm eval and dev-shell latency against Nix (2026-12-27 baseline on `quest`: `nix flake show` 0.04s vs `jdix ls` 2.10s; `nix eval` 0.13s vs `jdix eval` 0.37s; `nix develop` 0.15s vs `mise x --flake` 0.25s pre-sandbox; `jdix run nixpkgs#jq` spent >60s relocating and grew `~/.jdix` to 1.2 GiB).
   - Check whether plain `mise.toml` + `mise.lock` (without flakes) is a better Nix offramp for repos that do not need Nix derivations or system C libraries.
2. **`mise deps upgrade` & `mise upgrade --pr` (baseline: `mise v2026.12.20`):**
   - Check whether a built-in `nix` (`flake.lock`) provider or cleaner multi-directory/monorepo handling (for `quest`'s `/` + `/packages/cache`) landed, and compare against `.github/dependabot.yml` + `quest-land --dependabot`.
3. **`mise bootstrap` & `mise dot` (baseline: `mise v2026.12.20`):**
   - Check status of [jdx/mise#17656](https://github.com/jdx/mise/issues/17656) (global `mise -y dot apply` and `MISE_YES=1` ignored without a TTY while `mise dot apply -y` worked).
   - Check Windows parity (`[bootstrap.files]`), secret-guard behavior on local `mise dot save`, and whether config schemas graduated from experimental.

Recurrence & exit criteria:

- **Where the next run goes:** this quest in `quest/m2/` (no external cron or standing recurring task).
- **What gates it:** `## Scheduled` (`2027-01-27`).
- **When it ends:** ends after this single re-evaluation — either plan concrete adoption quests via `/quest-plan` for any track whose blockers cleared and delete this quest, or record the stay-on-Nix verdict and drop (at most one explicit re-schedule with a final cutoff if a specific blocker is actively in flight).

## Role

- advice

## Scheduled

- 2027-01-27 - re-evaluate one month after the 2026-12-27 spike and upstream issue filings

## Related

- [Add arbitre to mkFlake and replace actionlint + zizmor in quest](/quest/m1/adopt-arbitre.md) - immediate adoption track from the same spike
- [Harden quest-land Dependabot auto-landing defaults and move bot.ts into packages/land](/quest/m1/audit-remediation/harden-dependabot-and-move-bot.md) - overlaps with replacing Dependabot via `mise upgrade --pr`
- [Adopt mise-backed Windows tasks and remote cache after rollout](/quest/m0/ci/mise-windows-toolchain-cache.md) - existing `mise` Windows toolchain rollout
