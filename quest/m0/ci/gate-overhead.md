# [S] Eliminate quest gate per-invocation subprocess overhead

## Goal

Eliminate the nested Bun VM spawn and redundant `systemctl` subprocess calls inside `quest gate` while preserving exact cross-version ledger compatibility (including environment-independent account home lookup on Linux, macOS, and Windows), so outermost `quest gate` startup and teardown add negligible CPU overhead.

Non-goals: replacing `quest gate`'s admission policy (owned by [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md)), introducing a persistent host daemon (owned by [Conditionally implement quest daemon if residual overhead justifies it](/quest/m1/daemon.md)), or changing `HostGateRun` telemetry schemas.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 review split):

- ✅ Split `quest gate` subprocess fixes into their own `[S]` quest independent of `quest test` and Nix packaging changes so each lands immediately without blocking downstream `m0/ci` onboarding.

Concrete fixes (`packages/cli/src/gate.ts`, `packages/cli/src/supervise.ts`, `packages/cli/src/host-runs.ts`):

1. **Preserve environment-independent `accountHome()` without spawning a Bun VM every gate:**
   - Today `accountHome()` (`gate.ts:453-469`) spawns `process.execPath -e ...` on every outermost Linux/macOS `quest gate` because Bun's `os.userInfo()` honors `$HOME` and `/etc/passwd` misses macOS Directory Services and NSS/sssd accounts.
   - Replace the per-invocation Bun spawn with either a `bun:ffi` `getpwuid_r` lookup (falling back to the existing child-process lookup where FFI is unavailable) or a per-UID memoized lookup under `/tmp/quest-<uid>` validated against `uid` ownership/permissions, guaranteeing identical ledger paths to older pinned `quest` binaries regardless of `$HOME`.
2. **Eliminate redundant `systemctl` spawns in supervision:**
   - Reuse the exact cgroup path already received from `contain()`'s handshake (`supervise.ts:729`) in `measure()` instead of spawning `systemctl --user show --property=ControlGroup` (`scopeGroup()`).
   - Avoid repeated `showSlice()` `systemctl` spawns during admission polling when `background.slice` is absent, and avoid unnecessary `stopBound()` `systemctl` queries when no bound scopes exist.
3. **Verification:**
   - Unit tests verifying `accountHome()` returns the real account home directory even when `$HOME` is overridden to a temporary directory on Linux and macOS, matching the prior implementation's ledger path.
   - Measure before/after startup + teardown CPU and wall time across 20 parallel `quest gate -- true` invocations and record in PR `## Validation`.
