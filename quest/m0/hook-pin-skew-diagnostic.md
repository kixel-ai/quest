# [XS] Diagnose dev-shell quest pin skew in hooks before appending --claude-session

## Goal

When a newer host `quest hook` intercepts a standalone `quest review`, `quest implementer`, or `quest records route` invocation whose resolved `quest` binary on `PATH` comes from an older repository dev-shell pin predating `--claude-session`, emit a clear diagnostic naming the resolved binary and actionable remediation (`~/.nix-profile/bin/quest ...` or bumping the repository's `quest` pin) instead of letting the older binary fail cryptically with `unknown option '--claude-session'`.

Non-goals: adding a backwards-compatibility environment-variable shim that silently weakens session/writer attribution (`#1320`, and forbidden by `AGENTS.md`), or silently rewriting the command to invoke a different binary than the caller's `PATH` resolved.

## Plan

Triaged 2026-12-10 (`/quest-import` of [#1783](https://github.com/kixel-ai/quest/issues/1783)):

- Note: standalone full-path calls like `~/.nix-profile/bin/quest review ...` already pass `basename(call.argv[0]) === "quest"` (`packages/cli/src/hooks.ts:742`, tested at `test/hooks.test.ts:453`), so the remaining failure mode is bare `quest ...` resolving to an older pinned dev-shell binary.
- In `packages/cli/src/hooks.ts` (`claudeRoute`), before rewriting a bare `quest` command to append `--claude-session`, detect when the resolved `quest` binary on `PATH` does not match the running hook binary / lacks `--claude-session` support (fast, cached/cheap check without spawning an extra heavy process on matching binaries) and fail loud with a concise pin-skew message naming the resolved binary path, `~/.nix-profile/bin/quest ...`, and `nix flake update quest`.
- Cover matching binary, older pinned binary on `PATH`, and explicit full-path newer binary in `test/hooks.test.ts`.

## Waiting

- Maintainer: Claude runs `quest hook` on the host PATH, then Bash can load a different dev-shell PATH. With that split, the hook sees itself and the pinned command still rejects `--claude-session`. Where should Quest check the actual executable?
  - Check inside Bash before invoking the original command (Recommended) - sees the binary Bash will run and keeps session attribution, but a guard before `quest` can require fresh approval for prefix-based Bash permissions.
  - Have the dev-shell loader report its resolved Quest to the hook - preserves the command prefix but needs loader integration and can miss later PATH changes.

## Closes

- [#1783](https://github.com/kixel-ai/quest/issues/1783)
