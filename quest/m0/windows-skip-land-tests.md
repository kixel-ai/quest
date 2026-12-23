# [S] Skip packages/land tests on Windows

## Goal

The Windows suite covers only code that ships on Windows, bringing ARM64 back under 10 minutes; Linux keeps full quest-land coverage.

## Plan

Decided 2026-12-23 (maintainer, `/quest-import`): ✅ Skip all `packages/land` tests on Windows (reversing PR #1703 now that PR #1978 split `quest-land` out of the CLI) (rejected: keep a small Windows smoke subset, reduce fixture git spawns, shard Windows ARM64 CI jobs, close).

Observed regression (2026-12-11 to 2026-12-22, [#2363](https://github.com/kixel-ai/quest/issues/2363)):
- Windows ARM64 summed test time grew from 1193s (398s `packages/land`, 795s other; 163 `land` tests) to 2559s (1645s `packages/land`, 914s other; 211 `land` tests), with slowest ARM64 runs hitting 933–957s against `.github/workflows/windows.yml`'s `timeout-minutes: 20`.
- Windows x64 summed test time grew from 1060s (366s `packages/land`, 694s other) to 1462s (870s `packages/land`, 592s other).
- Main growth drivers: PR #1773 (batch/bisect, Dec 11) and PR #2343 (`land-queue-sync.test.ts`, Dec 22: 375s on ARM64, 192s on x64).
- `quest-land` does not ship on Windows (`nix/mk-flake.nix:18-20` lists Linux and macOS systems only), and PR #1978 split `quest-land` out of the CLI after PR #1703 had enabled `packages/land` tests on Windows.

Implementation:
1. **`scripts/test.ts`**: On `process.platform === "win32"`, add `packages/land` to the `--path-ignore-patterns` glob so `bun run test` skips `packages/land/**` on Windows while Linux and macOS keep full `quest-land` coverage.
2. **`packages/land/test/` cleanup**: Remove the Windows-only `quest.cmd` shim (and its Windows comment) in `packages/land/test/land-shared.ts` (`questOnPath()`, imported only by `packages/land/test/`) and the now-dead `skipIf(process.platform === "win32")` guards in `packages/land/test/land.test.ts`, `land-epics.test.ts`, `land-generated.test.ts`, `land-queue-1.test.ts`, and `land-watch.test.ts`.
3. **Config and docs check**: Confirm `quest.toml`, `.github/workflows/windows.yml`, and `docs/github-actions.md` do not claim `packages/land` runs on Windows (none did at planning time; re-check before landing).
4. **Verification**: Run `just check` and `just test` on Linux (verifying `packages/land` tests still execute there) and verify the Windows `bun run test` path-ignore excludes `packages/land/**` while keeping non-`land` Windows coverage intact.

## Closes

- [#2363](https://github.com/kixel-ai/quest/issues/2363)

## Related

- [Release checks in about 20 minutes on our runners](/quest/m1/release-checks-speed.md) - tracks overall release-check runner placement and timing
