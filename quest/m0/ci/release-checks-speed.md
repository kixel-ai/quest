# [S] Release checks in about 20 minutes on our runners

## Goal

This repository's `release-checks.yml` runs on our self-hosted runner classes wherever we have one, uses every cache that covers its tasks, and finishes in about 20 minutes on a release candidate or a direct cut, with its measured job times recorded. About 20 minutes is a target, not a hard gate.

## Plan

Decided 2026-12-01 (maintainer, the cross-repo release model): ✅ aim each repository's release checks at about 20 minutes without a hard limit, through an m0 optimization quest with measured job times. It runs them on our self-hosted `public` (or `private`) runner class instead of GitHub-hosted runners, caches aggressively (the shared `mbx` compile cache, Quest's task-result cache, and the Nix binary cache), shards long suites, keeps slow signal-only work (mutants, miri, fuzz, benches, long measurements) out, and replaces emulated legs with native hardware or moves them to batch or weekly signal (rejected: a hard 20-minute gate; running the full nightly unchanged).

Measured (GitHub job times, 2026-11-29..12-01). #1154 plans this repository's release checks as the gate tier and the Windows suite (its only nightly task); the macOS gate, which `release.yml` runs before publishing today, is counted too:

| Job | Runner | Time |
|---|---|---|
| Windows suite, x64 (`windows.yml`, run [46287116417](https://github.com/kixel-ai/quest/actions/runs/46287116417)) | `windows-2022`, hosted | 3m17s |
| Windows suite, arm64 (same run) | `windows-11-arm`, hosted | 5m22s |
| Gate tier, merge queue (12 `merge_group` runs of `queue.yml`, 2026-12-01) | `quest-queue`, self-hosted | 0 to 5 min, scoped to changes, cached |
| macOS gate (`gate-macos.yml`, Apple Silicon leg, Release runs [46278840451](https://github.com/kixel-ai/quest/actions/runs/46278840451) and [46365821726](https://github.com/kixel-ai/quest/actions/runs/46365821726)) | `macos-15`, hosted | 25s to 28s |
| Release build (same runs) | `ubuntu-latest`, hosted | 2m48s to 2m50s |
| Per-target binary checks (same runs) | hosted, native per target | 21s to 1m |

The critical path is about 6 minutes today (build, then the arm64 Windows suite), well under the target. So this quest only settles where the checks run and keeps them there, and needs no cuts or sharding:

- **Runners:** run the gate tier on our self-hosted `public` Linux class (today's `quest-queue` runner), and the x64 Windows suite (`windows-2022`) on our Windows runner class, which admits queue candidates by ref ([nightly-release](/quest/m1/ci/nightly-release.md)). Legs whose architecture no self-hosted class has natively stay on GitHub's native runners until one does, never on an emulating host: the arm64 Windows suite (`windows-11-arm`), the arm64 Linux binary check (`ubuntu-22.04-arm`), and the Apple Silicon macOS gate (`macos-15`, as the maintainer decided on 2026-11-28 for public `release` candidates in that quest). A direct cut (`release.yml`'s cron or dispatch) runs on the same classes, which needs the runner admission planned in host configuration to cover the cut's ref as well as the queue's.
- **Caching:** the gate tier uses Quest's task-result cache (local now, cross-host once [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) lands) and the dev shell from `nix.kixel.quest`. `mbx` does not apply: this repository compiles no Rust. The Windows suite stays uncached: it is `nix = false` on an unpinned runner toolchain, so its digest cannot cover what it runs (as [Full nightly in the merge queue](/quest/m2/nightly-in-queue.md) records). At 5m22s it costs less than any sharding would save.
- **Signal-only work:** none in this repository. `quest.toml` has no mutants, fuzz, benchmark, or weekly task, and interop does not apply.
- **Emulation:** none, and the runner moves above keep it so. Every leg runs on native hardware: Linux x64 and arm64 (`ubuntu-22.04`, `ubuntu-22.04-arm`), Windows x64 and arm64 (`windows-2022`, `windows-11-arm`), and macOS arm64 (`macos-15`). Intel macOS legs go with [Drop Intel macOS](/quest/m0/ci/drop-intel-macos.md).
- Record `release-checks.yml`'s wall time and per-job times from its first queue candidate and first cut in the PR, as `quest context pr` asks. If a job then exceeds about 10 minutes, shard it in this quest; a release check past about 20 minutes reopens this quest.

## Waiting

- kixel-ai/quest: [#1154](https://github.com/kixel-ai/quest/pull/1154) lands `quest/m0/ci/release-candidate-checks.md`, the quest that creates `release-checks.yml`. Once it lands, replace this item with a `## Required` link to that quest, since there is nothing to move onto our runners before then.

## Related

- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - where the release queue's Linux and Windows legs run on our hosts
- [Drop Intel macOS](/quest/m0/ci/drop-intel-macos.md) - removes the Intel macOS legs from the release checks
