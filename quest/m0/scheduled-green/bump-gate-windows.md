# [XS] Keep the gated pin-bump tests off Windows, where the bump watcher cannot run

## Goal

The Windows nightly's suite no longer runs `bumpPass with a gate` in `test/land-bump.test.ts`, whose background gate cannot run on Windows, so its two failures leave the Windows nightly. Linux CI and local runs on Linux and macOS still run every test in that block (macOS CI runs only `test/gate.test.ts`). The one failure outside this block, `test/hooks.test.ts:327`, is in scope too (the Plan's `hooks.test.ts` line).

## Plan

Failing run, `x64 / windows` (`windows-2022`): https://github.com/kixel-ai/quest/actions/runs/46517724795

Errors, the only two failures in the suite:

- `bumpPass with a gate > a failing landed hook comments with its log and leaves the bump for a maintainer`: `test/land-bump.test.ts:808` expected `["bump failed moq-dev/widget 7"]`, got `["bump landing moq-dev/widget 7"]`.
- `bumpPass with a gate > a launcher that reports its own failure is retried, not blamed on the bump`: `test/land-bump.test.ts:936` expected a rejection with `the gate launcher failed: container runtime is down`, but the promise resolved.

Under the maintainer's 2026-12-01 release model the Windows suite becomes one of this repository's release checks once `stable`'s `release-gate` queue runs it ([Uniform main/stable promotion](/quest/m0/ci/release-check-target.md)), so these failures would then block every promotion to `stable`, not only redden a signal-only batch.

Caused by [#1059](https://github.com/kixel-ai/quest/pull/1059), which added the block on 2026-11-30, so that day's run was the first on Windows. The arm64 leg failed earlier in setup (`setup-bun` on a `D:` workspace, fixed by [kixel-ai/quest#1170](https://github.com/kixel-ai/quest/pull/1170)), so it has not run these tests yet.

Cause: the gate runs through `launch` in `packages/cli/src/land-fixer.ts`, a detached `sh` wrapper that writes the exit status to `job.json.exit` and takes launcher errors on fd 3. Both failing tests depend on a non-zero exit or that fd-3 channel, while the block's passing tests exit 0. The other suites built on `launch` already skip Windows because it needs Unix process groups and identities (`test/land-fixer.test.ts:66`, `test/land-watch.test.ts:1316`). `quest land watch --bump`, the only caller, refuses to start without `nix` on PATH (`packages/cli/src/land-bump.ts`), and Nix does not run on Windows, so no user can reach this path there.

- Wrap `describe("bumpPass with a gate", ...)` in `describe.skipIf(process.platform === "win32")`, with a comment like its siblings': the bump watcher, like the land fixer, needs Unix process groups and Nix. Skipping it does not hide a flake: it keeps tests off a platform that cannot run the code they cover (rejected: porting `launch` to Windows, a platform nothing runs the watcher on).
- Confirm on one dispatched `windows.yml` run that these and `hooks.test.ts:327` are the only failures before skipping them. If an assertion fails for a reason that also applies to Unix, such as a lost exit status, fix that in `launch` instead.
- Also fix `test/hooks.test.ts:327`, `a new session or subagent keeps its origin's GitHub repositories and branch while its transcript stays`, which `arm64 / windows` showed once it reached the suite (run https://github.com/kixel-ai/quest/actions/runs/46770549833; its `x64 / windows` fails it too): the expected `{ branch: null, origin: "acme/proj", repositories: ["acme/proj"] }` came back `null`. Reproduce it on Windows and fix the root cause, skipping it only if it needs Unix.
- Verify with a dispatched `windows.yml` run on the branch, after [kixel-ai/quest#1170](https://github.com/kixel-ai/quest/pull/1170) lands so arm64 runs the suite too, and with `just test` locally.