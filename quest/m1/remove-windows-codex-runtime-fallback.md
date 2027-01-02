# [S] Remove Windows Codex runtime release scraper and fleet unsupported exception after host rollout

## Goal

Complete the contract phase of `/quest/m1/windows-setup-codex-and-session-readiness.md` once Windows hosts have rolled out the upgrade-safe setup-time Codex launcher and session-native readiness publisher: delete `codexRelease()`, `newestReleases()`, and `refusedEntry()` from `packages/cli/src/sys/program.ts`, and remove the blind `probe.os === "windows" && harness === "codex" && found.state === "unsupported"` override in `packages/cli/src/pr/fleet.ts:325-327` so Windows admission fails closed on real session-native readiness.

Non-goals: modifying Windows host dotfiles in this public repository or re-introducing runtime vendor-directory fallbacks.

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ delete `#3117`'s runtime Codex release scraper and `fleet.ts`'s `unsupported` override once Windows hosts have rolled out the setup-time PATH launcher and session-native readiness publisher from `/quest/m1/windows-setup-codex-and-session-readiness.md`, avoiding a mid-rollout `#3074` `missing` outage.

- **Delete runtime fallback & blind fleet exception:**
  - Remove `codexRelease()`, `newestReleases()`, `refusedEntry()`, and the `packages\standalone\releases\...` lookup from `packages/cli/src/sys/program.ts` (and their tests).
  - Remove the `probe.os === "windows" && harness === "codex" && found.state === "unsupported"` suppression in `packages/cli/src/pr/fleet.ts:325-327` so SSH admission fails closed when no fresh session-native readiness record exists.
- **Verification:**
  - Run `just gate` (and verify Windows SSH probe succeeds against live session-native readiness).

## Required

- [Replace Windows Codex runtime release scraper with setup-time PATH and session-native readiness](/quest/m1/windows-setup-codex-and-session-readiness.md) - ships the setup-time launcher diagnostic and session-native readiness publisher first

## Waiting

- kixel-ai/dotfiles: Windows hosts are provisioned with the upgrade-safe non-junction Codex PATH launcher and active session-native readiness publisher (verify via `quest admit --probe` over SSH reporting `codex: ready` without `codexRelease()`)
