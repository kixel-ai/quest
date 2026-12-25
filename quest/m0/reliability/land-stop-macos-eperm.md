# [XS] Keep macOS EPERM from masking a stopped generator's exit

## Goal

Stopping a `[land.generated]` sandbox on macOS never turns an exiting process group's `EPERM` into an error that masks the child's real `SIGTERM` exit, and `land-daemon.test.ts` eliminates its trap-installation race.

## Plan

Decided 2026-12-25 (triage, /quest-import of [#2634](https://github.com/kixel-ai/quest/issues/2634)): ✅ plan as an [XS] macOS-hosted quest reusing `signalGroup` across all three stop sites and fixing the `land-daemon.test.ts` trap race (rejected: fixing blindly on Linux without macOS verification; ignoring `EPERM` only on the final `SIGKILL`, which could mask a live un-signallable process).

Implementation:

- **Stop sites (`packages/land/src/land-generated.ts:121-138`)**: on POSIX, send `SIGTERM`, the grace timer's `SIGKILL`, and the final `SIGKILL` through the existing `signalGroup(child.pid, name)` (`packages/cli/src/sys/interrupt.ts:137-149`) instead of `signalProcess`. It takes the positive group ID and negates it itself. It treats macOS `EPERM` as stopped only when no live group member remains, so a live process that cannot be signalled still fails loud. Keep `signalProcess` for Windows. Import it from `@kixel-ai/quest-cli/sys/interrupt`, which the package's `./*` export already covers.
- **Fixture race (`packages/land/test/land-daemon.test.ts:145-149,188`)**: the sandbox publishes both PIDs as soon as it forks, possibly before the child runs `trap '' TERM`, so the stop's `SIGTERM` can end a child meant to ignore it. Publish the PIDs only after the trap is installed, such as from the child itself.
- **Verification**: run the land suite on macOS. `packages/cli/test/gate.test.ts:980-994` already covers `signalGroup` with injected `EPERM` and `ESRCH` errors; extend injected-error coverage to the land stop path only if it needs no new production seam.

## Hosts

- macos - fixes and verifies the macOS process-group stop EPERM failure natively

## Closes

- [#2634](https://github.com/kixel-ai/quest/issues/2634)
