# [S] Fold the host's CPU features into a task's pass key

## Goal

A `quest.toml` task can opt into keying its passes on the host's CPU feature set, not just the `arch-platform` pair `quest test` folds in today, so a pass recorded on one host (such as a GitHub-hosted runner) is reused only on hosts whose CPU takes the same runtime-dispatched code paths. Tasks that do not opt in keep their current keys.

Non-goals: keying on CPU model, microcode, or core count; changing keys for tasks that do not opt in.

## Plan

Decided 2026-12-13 (maintainer, [kixel-ai/quest#1931](https://github.com/kixel-ai/quest/pull/1931#issuecomment-7676562994)): ✅ key passes on CPU features before opting `kixel-ai/rind` into the remote task cache (rejected: opting rind in with its `rs`, `rs-extended`, and `vartime` tasks uncached; opting in as is; skipping the task-cache layer on rind).

- Add a per-task boolean in `quest.toml` (documented with the other task fields in `README.md`), off by default, that folds a sorted list of instruction-set features (dropping kernel and hypervisor flags such as `hypervisor` and mitigation bits, which vary across runners with the same code paths) into the pass key built in `packages/cli/src/test.ts` (next to `system`).
- Read features at runtime: the `flags` line of `/proc/cpuinfo` on x64 Linux, `Features` on arm64 Linux, and `sysctl` `hw.optional.*` / `machdep.cpu.*features` on macOS. Fail loud when the task opts in and the host's features cannot be read.
- Windows: `quest test` runs there, but only `nix = false` tasks, which never get a pass key (`packages/cli/src/test.ts` reports them uncached). So the manifest refuses the option on `nix = false` tasks as it refuses `cache`, and Windows needs no feature reader.
- Test that two hosts differing only in a feature (injected) get different keys for an opted-in task and the same key otherwise.
- Downstream: `kixel-ai/rind` opts its `rs` tasks in and replaces the `quest.toml` comment keeping them host-local, as part of [Spike warm nightly](/quest/m0/ci/spike-warm-nightly.md).

## Related

- [Spike warm nightly](/quest/m0/ci/spike-warm-nightly.md) - opts rind into the remote task cache once this lands
