# CI, cache, and test-suite speedups

## Goal

Eliminate the empirically measured wall-time and compute bottlenecks in `kixel-ai/quest`'s merge queue, Nix cache publishing, flake evaluation, and local/CI test suites without weakening `ci.md` trust boundaries or host isolation.

Non-goals: host, runner, or deploy changes (owned by `kixel-ai/dotfiles`), duplicating active gate, JS task-cache, or release-placement quests, or changing hosted release and reusable platform workflows (tracked in `m1`).

## Related

- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md) - shared CI and cache contract
- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - `stable` queue and release-branch rollout
- [Speed up release and install-check workflows](/quest/m1/release-workflow-speed.md) - hosted release and post-publish install-check speedups
- [Speed up platform.yml setup without sharding Windows](/quest/m1/platform-workflow-setup-speed.md) - hosted reusable workflow setup speedups
