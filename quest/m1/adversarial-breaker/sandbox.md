# [M] Confine quest break subprocesses with Linux and macOS OS sandboxing

## Goal

Add kernel-enforced filesystem confinement to `quest break`'s generated-command subprocesses on Linux (mount namespaces / Landlock) and macOS (Seatbelt), reusing the sandboxing helpers established by [gate-private-tmpfs.md](/quest/m1/gate-private-tmpfs.md) and [agy-macos-seatbelt.md](/quest/m1/agy-macos-seatbelt.md) so generated commands cannot read maintainer files outside the disposable worktree or mutate sibling checkouts even if they ignore `$HOME`.

Non-goals: v1 `quest break` CLI, trust gate, or env/HOME scrubbing (shipped by [cli.md](/quest/m1/adversarial-breaker/cli.md)); changing `quest review`'s zero-execution sandbox.

## Plan

Split 2026-12-10 (maintainer, `/quest-plan` backlog audit) from [cli.md](/quest/m1/adversarial-breaker/cli.md): ✅ ship `quest break` v1 with disposable worktree + env/HOME scrubbing first and reuse `gate-private-tmpfs.md` (Linux namespaces) and `agy-macos-seatbelt.md` (macOS Seatbelt) here rather than bundling two OS-sandbox implementations into v1 (rejected: keeping OS sandboxing in v1 as `[XL]`).

- Confine `quest break`'s build/test subprocess working root to the disposable worktree, read-only toolchain/store paths (e.g. `/nix/store`), and ephemeral scratch `HOME`/`TMPDIR`, denying reads of `~/.ssh`, `~/.config/gh`, `~/.netrc`, and writes outside the disposable worktree and scratch dir.
- Once OS confinement is active on the host, enable `quest break` for non-write-access contributor PRs that hold **both** a live writer takeover (`Maintainer decision: takeover`) and live `security-pass clear` for the exact head SHA and PR body (keeping them refused on hosts without confinement or without both clearances).
- Reuse shared Linux namespace helpers from `gate-private-tmpfs.md` and Seatbelt profile helpers from `agy-macos-seatbelt.md` where applicable.
- Tests: Linux and macOS integration tests verifying a generated breaker command can build/test inside its disposable worktree while reads of maintainer home credentials and writes to sibling directories fail loudly, plus contributor takeover+clearance gating.

## Required

- [Ship quest break CLI and quest-review pilot integration](/quest/m1/adversarial-breaker/cli.md) - establishes `quest break` subprocess execution and disposable worktree layout

## Related

- [Confine agy on macOS with a Seatbelt profile](/quest/m1/agy-macos-seatbelt.md) - macOS Seatbelt helper patterns
- [Give each gated command a private size-bounded tmpfs](/quest/m1/gate-private-tmpfs.md) - Linux mount-namespace helper patterns
