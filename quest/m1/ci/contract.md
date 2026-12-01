# [M] Read quest.toml and drive host CI checks from it

## Goal

Kixel Quest reads `quest.toml` directly from each GitHub repository's git tree (via the GitHub API) without running Nix, parses its `[repo]` config (`merge`, `stable`, `cache`, `invalidate_all`) and `[tasks.*]` definitions (tiers `gate`, `nightly`, `weekly`, `release-gate`, `release`, plus `paths`, `caches`, `os`, `capabilities`, `nix`, `cache`, `environment`, `junit`, `metrics`), refuses a candidate whose `quest.toml` is malformed with a failing check naming the error, and drives `quest.toml`-based task execution on native `quest host` CI runners for merge-queue candidates (auto-entering the Nix `devShell` unless `nix = false`, uploading JUnit + `metrics.json` to Kixel Quest, and running `quest cache push` for declared `cache` flake outputs on `main`).

## Plan

Decided 2026-11-26 (maintainer, `/quest-plan`, see the [CI epic](/quest/m1/ci/README.md)), amended 2026-11-29 after dropping the hosted Git forge:

- ✅ Root `quest.toml` readable directly by the Cloudflare Worker from each GitHub repository's tree (rejected: evaluating `flake.nix`, which the Worker cannot run).
- ✅ CI and lifecycle stages only in `quest.toml`; interactive dev menus remain in `justfile`.
- ✅ Shared `quest.toml` parser/validator types live in `packages/core` of the `kixel-ai/quest` monorepo and are imported directly by the Worker.
- ✅ Decided 2026-11-27 (maintainer, runner audit): no `pr` tier and no check on a pull request's head. `quest check` validates `quest.toml` locally, as it does quest files, and the queue's candidate is the first CI run a change gets (rejected: a `pr` tier, which runs checks agents already ran locally).

Implementation notes:

- Store the parsed `quest.toml` snapshot per repository base commit in the repository's Durable Object alongside its quest index, refreshing it whenever the default branch changes `quest.toml`; a candidate is run under the `quest.toml` it contains.
- Keep backward compatibility during incremental repo migration: a repository without `quest.toml` falls back to its existing checks/queue behavior until it opts in.
- On a repository with `quest.toml`, every GitHub merge-queue candidate dispatched to `quest host` selects its tier by target branch: `quest run --tier gate --base <base-sha>` for `main` candidates, and `quest run --tier release-gate --all` (with remote/local task caching enabled so unchanged Nix passes skip while uncacheable legs like Quest's Windows suite still run) for `stable` candidates—except verified bump-only `release-plz` PRs on `stable`, which run the fast-path `gate` + package dry-run ([stable promotion contract](/quest/m0/ci/release-check-target.md))—reporting one check status per task (or group) and attaching any declared `junit` and `metrics` artifacts directly to Kixel Quest's existing ingestion pipeline (`src/junit.ts`, `src/metrics.ts`).
- `quest cache push` on a Kixel Quest runner has no GitHub OIDC token, so extend the Nix cache's push exchange (`src/nix.ts`, which takes only Actions tokens today) to take the runner's credential for a `main` or tag job the control plane dispatched, which already names the repository and ref, under the same ref and visibility rules ([shared Nix cache](/quest/m0/nix-cache.md) decided this on 2026-11-27; it moved here since no dispatched `main` job exists before this quest).
- Verify `flake.nix` is present when `quest.toml` opts into Kixel Quest CI (mandatory Nix requirement), failing loudly with a clear check message if missing.

Tests: unit tests for parsing/validating valid and malformed `quest.toml` files (including missing `flake.nix` refusal, unknown tiers, invalid `os`/`capabilities`, `[repo].stable` default, and `"weekly"` tier), plus an integration test against a local Worker, fake GitHub, and stub runner proving `quest.toml` is read from the GitHub tree, valid configs dispatch `--tier gate --base <base-sha>` on `main` candidates, `--tier release-gate --all` (with caching enabled, proving a promotion candidate whose tree matches `main` still selects uncacheable `nightly` tasks like Quest's Windows suite) on `stable` candidates, and the bump-only fast path for verified `release-plz` bump PRs on `stable`, ingest stub JUnit/`metrics.json`, and drop malformed configs with a failing check (real native `quest host` candidate execution is covered in [Native Linux CI runner](/quest/m1/ci/runner.md)).
