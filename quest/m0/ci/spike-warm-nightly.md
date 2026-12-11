# [S] Spike warm GitHub-hosted nightlies with Nix, mbx, and remote task cache

## Goal

Validate and measure eliminating cold builds on free GitHub-hosted public nightlies before rolling changes across all 8 repositories: wire one public Rust+Nix repository's GitHub-hosted nightly workflow (`moq-dev/moq` or `kixel-ai/rind`—not `kixel-ai/quest`, which has no Rust/`mbx` and whose only nightly tasks are `nix = false` Windows suites) to `nix.kixel.quest`, read-only B2 `mbx` (warmed by merge-queue hosts), and `kixel.quest`'s remote task cache (OIDC read+write on protected `main`), and record cold vs warm wall-clock duration and per-layer cache hit rates across incremental `main` batches.

Non-goals: rolling out across all 8 repositories (gated on this spike's measurements), or moving public nightlies onto self-hosted hosts.

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign):

- ✅ Keep public nightlies on free GitHub-hosted runners and eliminate their cold builds via `nix.kixel.quest` + read-only B2 `mbx` + OIDC `task-cache-remote`, validating the real speedup and hit rate in one `m0` spike before updating the remaining 7 repositories (rejected: moving public nightlies onto local hosts, which starves agents; skipping the spike and rewriting all 8 repos upfront).
- Measure before and after on at least two consecutive incremental `main` batches:
  - Cold baseline wall-clock time vs warm incremental wall-clock time (target: 5–15 min warm).
  - Hit rates for each layer: Nix binary cache (`nix.kixel.quest`), `mbx` Rust/C++ object cache, and `quest test` remote task cache.
  - Verify OIDC read+write on protected `main` nightlies works cleanly with strict public/private isolation and zero credential exposure to untrusted PRs.
- Record the measured numbers in the PR and in [Nightly batch](/quest/m0/ci/nightly-batch.md)'s Plan; surface any cache-miss root causes before unblocking the fleet rollout.

Tests: real measured GitHub-hosted nightly runs on consecutive `main` commits in `moq-dev/moq` or `kixel-ai/rind` showing warm Nix, `mbx`, and remote task-cache hits on unchanged crates/tasks.

## Required

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - provides the OIDC remote task-result lookup and upload this spike wires and measures
- [Serve the loopback and tailnet HTTP task cache via quest cache serve](/quest/m0/ci/task-cache-serve.md) - prioritized ahead of hosted-nightly rollout to unblock `moq-dev/moq.pro` and `moq-dev/moq` onboarding
- [Eliminate quest gate per-invocation subprocess overhead](/quest/m0/ci/gate-overhead.md) - prioritized ahead of hosted-nightly rollout for `moq-dev/moq.pro` and `moq-dev/moq` onboarding
- [Eliminate quest test hashing, parsing, and worktree env-cache overhead](/quest/m0/ci/test-engine-overhead.md) - prioritized ahead of hosted-nightly rollout for `moq-dev/moq.pro` and `moq-dev/moq` onboarding
- [Cache Nix node_modules, decouple package rev, and narrow server fileset](/quest/m0/ci/nix-build-overhead.md) - prioritized ahead of hosted-nightly rollout for `moq-dev/moq.pro` and `moq-dev/moq` onboarding
- [Cache passing JS packages on partial failure and add gate-tier fail-fast phases](/quest/m0/ci/partial-batch-and-phases.md) - prioritized ahead of hosted-nightly rollout for `moq-dev/moq.pro` and `moq-dev/moq` onboarding
- [Export per-language dev shells from mkFlake and add optional dev_shell key to quest.toml](/quest/m0/ci/per-task-shells.md) - prioritized ahead of hosted-nightly rollout for `moq-dev/moq.pro` and `moq-dev/moq` onboarding

## Related

- [Nightly batch](/quest/m0/ci/nightly-batch.md) - rolls out the validated warm hosted nightly pattern
- [Spike main/stable promotion on rind](/quest/m0/ci/spike-stable-release-plz.md) - builds on this warm cache to prove 100% cache reuse on `main -> stable` promotions
