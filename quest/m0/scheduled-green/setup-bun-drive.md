# [XS] Install Bun on Windows ARM runners whatever drive their workspace is on

## Goal

Every `oven-sh/setup-bun` step that can run on a Windows runner finds `bun.exe` on every run, whichever drive the runner puts its workspace on, so the Windows nightly's `arm64` leg and Release's `install-check (aarch64-pc-windows-msvc, mise)` leg get past setup.

## Plan

Failing runs, both in `oven-sh/setup-bun@0c5077e5` (v2.2.0) on `windows-11-arm`:

- Windows nightly, `arm64 / windows`: https://github.com/kixel-ai/quest/actions/runs/46517724795
- Release, `install-check / install (aarch64-pc-windows-msvc, mise)`: https://github.com/kixel-ai/quest/actions/runs/46491792854

Error: `Unable to locate executable file: C:\Users\runneradmin\.bun\bin\bun.exe`, right after `Cache hit for: bun-xkUuKam78IJZnymCpIJthMZ/HBk=` and `Cache restored successfully`.

Cause, from the logs: the arm64 cache entry was saved from a runner whose workspace was on `C:` (the 2026-11-29 arm64 run restores with `tar -C C:/a/quest/quest` and finds `bun.exe`). Both failing runs got a `D:` workspace (`tar -C D:/a/quest/quest`). `actions/cache` archives a path outside the workspace relative to the workspace when both are on one drive, so the `C:`-saved entry unpacks `bun.exe` under `D:\Users\runneradmin\.bun` and setup-bun then looks on `C:`. The x64 entry was saved from a `D:` workspace, so its `C:` path was stored absolute and restores anywhere, which is why `windows-2022` never hits this. It fails whenever an arm64 runner's workspace drive differs from the one that saved the entry, so it passes and fails by runner draw. No PR caused it: the runner image started handing out `D:` workspaces under an entry saved earlier.

- Pass `no-cache: true` to every `setup-bun` step that can run on Windows: `platform.yml`, `install-check.yml`, any `release.yml` job with a Windows leg, and `stable`'s `release-gate` queue legs once [Uniform main/stable promotion](/quest/m0/ci/release-check-target.md) adds them. The cache saves one ~46 MB download per job, about 2 s in the logs above (cache hit to restored), while a wrong-drive restore fails the release checks and blocks the release (rejected: a cache key per drive, which `setup-bun` does not expose; a retry, which hides the bug). The maintainer's 2026-12-01 call to cache release checks aggressively is about compilations, task results, and Nix closures ([Release checks in about 20 minutes](/quest/m0/ci/release-checks-speed.md)), which this leaves alone.
- Leave Linux and macOS steps on the cache unless they share a matrix step with Windows, where one setting for the step is simpler.
- Verify by dispatching `windows.yml` on the branch, and `install-check.yml` on the branch with the latest published release tag as its input (it installs that release; only its workflow and `setup-bun` step come from the branch), until a `windows-11-arm` job draws a `D:` workspace (its setup log shows `D:/a/`) and still passes setup.

## Related

- [Keep the gated pin-bump tests off Windows](/quest/m0/scheduled-green/bump-gate-windows.md) - the Windows nightly's other cause; the arm64 leg never reached the tests, so it may show more failures once this lands
