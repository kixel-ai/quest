# [M] Replace Windows Codex runtime release scraper with setup-time PATH and session-native readiness

## Goal

Build the upgrade-safe setup-time PATH diagnostic/launcher and published session-native Windows readiness probe that supersede `#3117`'s runtime Codex standalone-release directory scraper in `packages/cli/src/sys/program.ts:110-194` and close `#3128`—while keeping `codexRelease()` (with its `process.arch` filter and `realpathSync` guard fixed during transition) and `fleet.ts:325-327`'s `unsupported` exception intact until Windows hosts roll out the new setup launcher and readiness publisher (contracted in `/quest/m1/remove-windows-codex-runtime-fallback.md`) so no host regresses into `#3074`'s `missing` outage mid-rollout.

Non-goals: deleting `codexRelease()` or `fleet.ts:325-327` before Windows hosts are re-provisioned (sequenced in `/quest/m1/remove-windows-codex-runtime-fallback.md`), pinning a single versioned `packages\standalone\releases\<ver>\bin` directory on `PATH` (correctly rejected in `#3117`), emulating Windows sandbox behavior over OpenSSH, or placing private host configs in this public repository.

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ replace `#3117`'s runtime release-directory scraper in `sys/program.ts` with an upgrade-safe setup-time launcher/PATH path + published session-native Windows readiness to close `#3128` cleanly (rejected: keeping `codexRelease()` permanently as the long-term mechanism). Sequenced as expand (this quest) → host rollout → contract (`/quest/m1/remove-windows-codex-runtime-fallback.md`) so upgrading the CLI never flips un-reprovisioned Windows hosts to `missing` (`#3074`).

- **Setup-time upgrade-safe launcher/PATH diagnostic (`quest setup` + transition hardening in `sys/program.ts`):**
  - Detect OpenSSH-refused PATH junctions (`EnforceRedirectionTrust` / `EUNKNOWN`) in `quest setup` / actionable CLI errors, directing setup to an upgrade-safe non-junction launcher or package-manager shim (e.g. a stable non-junction shim/binary dir managed by `mise` / `npm` / `quest setup` that survives Codex upgrades without pinning a single `releases/<ver>` path).
  - Keep `codexRelease()` temporarily during transition (filtering by `process.arch` and guarding `realpathSync` so it cannot pick `aarch64` on `x86_64` or crash while hosts migrate), leaving its deletion to `/quest/m1/remove-windows-codex-runtime-fallback.md`.
- **Session-native Windows readiness publisher & freshness window (`#3128`, `review/host.ts`, `admit.ts`, `fleet.ts`, `codex.ts`):**
  - Define an explicit session-native readiness record written from an interactive Windows desktop/worker session (where `codexSandbox` actually runs—never an OpenSSH child session with MXC exit 66), keyed on `codex` binary version/mtime + OS/user rather than `SSH_CONNECTION` and with a host-session TTL long enough that idle Windows hosts are not falsely excluded after 5 minutes (unlike `review/host.ts:72`'s 5-minute per-env cache), refreshed on every interactive `quest` run and via a documented Windows logon/periodic refresh command (`quest admit --probe --publish` or equivalent).
  - Have `quest admit --probe` over SSH read that session-native readiness record for Windows sandboxed harnesses instead of running `codexSandbox` inside the broken OpenSSH session.
  - Keep `packages/cli/src/pr/fleet.ts:325-327`'s remote `unsupported` exception intact until Windows hosts roll out the setup-time launcher and readiness publisher (filing the companion `kixel-ai/dotfiles` host-provisioning issue in `## Follow-ups`).
- **Verification:**
  - Cover the setup-time junction diagnostic, version/mtime invalidation, idle-host readiness TTL, stale/missing readiness behavior, and `fleet.ts` admission in unit tests.
  - Run `just gate` (and verify on Windows via native checks).

## Closes

- [kixel-ai/quest#3128](https://github.com/kixel-ai/quest/issues/3128) - Windows hosts probed over SSH still get no M+ work: Codex's sandbox can't start there

## Related

- [Remove Windows Codex runtime release scraper and fleet unsupported exception after host rollout](/quest/m1/remove-windows-codex-runtime-fallback.md) - deletes `codexRelease()` and `fleet.ts:325-327` once Windows hosts carry the setup-time launcher and readiness publisher
