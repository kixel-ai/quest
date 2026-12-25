# [S] Release checks in about 20 minutes on our runners

## Goal

This repository's release checks run on our self-hosted runner classes wherever we have one and no leg needs a hosted image, use every cache that covers their tasks, and finish in about 20 minutes, with their measured job times recorded. The release checks are `stable`'s merge-queue check (`quest test --tier release-gate --all` on each platform, which here is the gate tier plus the Windows suite) and the build and per-target binary checks `release.yml` runs before each scheduled publish from `stable`. About 20 minutes is a target, not a hard gate.

## Plan

Decided 2026-12-01 (maintainer, the cross-repo release model): ✅ aim each repository's release checks at about 20 minutes without a hard limit, through an m0 optimization quest with measured job times. It runs them on our self-hosted `public` (or `private`) runner class instead of GitHub-hosted runners, caches aggressively (the shared `mbx` compile cache, Quest's task-result cache, and the Nix binary cache), shards long suites, keeps slow signal-only work (mutants, miri, fuzz, benches, long measurements) out, and replaces emulated legs with native hardware or moves them to batch or weekly signal (rejected: a hard 20-minute gate; running the full nightly unchanged).

The same day's later decision in [Uniform main/stable promotion](/quest/m0/ci/release-check-target.md) replaced single-branch release candidates and daily direct cuts with `stable`'s `release-gate` merge queue, and moved `release.yml` to `stable`; on 2026-12-04 it moved again to a schedule on `stable`, daily since 2026-12-23. Moved to `m1` on 2026-12-10 (maintainer, `/quest-plan` backlog audit): `quest`'s release checks already run in ~9 min vs the ~20 min target, and `queue-build.yml`'s `stable`-base generalization moved up into [release-check-target.md](/quest/m0/ci/release-check-target.md), leaving only non-urgent runner placement and timing follow-up here.

Measured (GitHub job times, 2026-11-29..12-01). The Windows suite is this repository's only nightly task, so it joins the gate tier in `release-gate`; the macOS gate, which `release.yml` runs before publishing today, is counted too:

| Job | Runner | Time |
|---|---|---|
| Windows suite, x64 (`windows.yml`, run [46287116417](https://github.com/kixel-ai/quest/actions/runs/46287116417)) | `windows-2022`, hosted | 3m17s |
| Windows suite, arm64 (same run) | `windows-11-arm`, hosted | 5m22s |
| Gate tier, merge queue (12 `merge_group` runs of `queue.yml`, 2026-12-01) | self-hosted | 0 to 5 min, scoped to changes, cached |
| macOS gate (`gate-macos.yml`, Apple Silicon leg, Release runs [46278840451](https://github.com/kixel-ai/quest/actions/runs/46278840451) and [46365821726](https://github.com/kixel-ai/quest/actions/runs/46365821726)) | `macos-15`, hosted | 25s to 28s |
| Release build (same runs) | `ubuntu-latest`, hosted | 2m48s to 2m50s |
| Per-target binary checks (same runs) | hosted, native per target | 21s to 1m |

The queue check's legs run in parallel, so its longest was the arm64 Windows suite at about 5.5 minutes when measured in late November 2026 (by 2026-12-22, `packages/land` test growth pushed ARM64 wall time to 933–957s; the Windows suite now skips those tests, which should bring it back under 10 minutes without sharding). Publishing then adds the release build and the slowest binary check, about 4 minutes. Even run back to back, the release build (2m50s), a sub-10m arm64 Windows suite, and a binary check (1m) stay well under the ~20-minute target. So this quest only settles where the checks run and keeps them there, and needs no cuts or sharding:

- **Runners:** run the gate tier on our self-hosted `public` Linux class (`queue-build.yml`'s `stable` merge-group/compare-base generalization now lands in [release-check-target.md](/quest/m0/ci/release-check-target.md); coordinate with host configuration to admit `stable`'s queue on the `public` allowlist before pointing `stable`'s gate-tier leg there). Run the x64 Windows suite (`windows-2022`) on our Windows runner class once host configuration admits `stable`'s queue candidates (`quest-queue/stable/`) and `release.yml`'s runs dispatched on `stable`, keeping the leg on `windows-2022` until it does so a release candidate never waits on a runner that refuses it. Nightly Windows unit tests run on x64 alone (`windows-2022`), while native ARM64 binary architecture, lifecycle, and install checks continue on `windows-11-arm` in `release.yml` and `install-check.yml` (decided 2026-12-24: full TypeScript unit coverage on ARM64 duplicates x64). Legs whose architecture no self-hosted class has natively stay on GitHub's native runners until one does, never on an emulating host: the arm64 Windows release checks (`windows-11-arm`), the arm64 Linux binary check (`ubuntu-22.04-arm`), and the Apple Silicon macOS gate (`macos-15`, as the maintainer decided on 2026-11-28 for public release candidates). Two x64 Linux legs also stay hosted on purpose: the release build (`ubuntu-latest`, whose artifact the binary checks consume and which no host cache speeds up) and the x64 Linux binary check, which pins `ubuntu-22.04` so its systemd 249 exercises the gate's process-group fallback (`release.yml`'s gate check); a self-hosted runner with a newer systemd would stop testing that path.
- **Caching:** the gate tier uses Quest's task-result cache (local and remote via [kixel-ai/quest#1092](https://github.com/kixel-ai/quest/pull/1092), which also lets `stable`'s queue reuse `main`'s warm nightly passes) and the dev shell from `nix.kixel.quest`. `mbx` does not apply: this repository compiles no Rust. The Windows suite stays uncached: it is `nix = false` on an unpinned runner toolchain, so its digest cannot cover what it runs. Without the `packages/land` tests, it costs less than sharding would save.
- **Signal-only work:** none in this repository. `quest.toml` has no mutants, fuzz, benchmark, or weekly task, and interop does not apply.
- **Emulation:** none, and the runner moves above keep it so. Every leg runs on native hardware: Linux x64 and arm64 (`ubuntu-22.04`, `ubuntu-22.04-arm`), Windows x64 and arm64 (`windows-2022`, `windows-11-arm`), and macOS arm64 (`macos-15`).
- Record the queue check's and `release.yml`'s wall time and per-job times from the first `stable` candidate and the publish after it in the PR, as `quest context pr` asks. If a job then exceeds about 10 minutes, shard it in this quest; release checks past about 20 minutes reopen this quest.

## Required

- [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) - creates `stable`, its `release-gate` queue, and `release.yml`'s trigger on `stable`, the checks this quest places
