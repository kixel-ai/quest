# [S] Stop a gated command's scope through its cgroup

## Goal

A gated command's result no longer depends on a responsive systemd user bus at teardown, while everything left in its scope is still killed and confirmed gone.

Non-goals: introducing a new exit code. An unconfirmed teardown keeps exit 1, with a clearer runner error that includes the command's own status.

## Plan

Decided 2026-12-25 (triage, /quest-import of [#2636](https://github.com/kixel-ai/quest/issues/2636)): ✅ replace `systemctl stop` in `stopScope` with `cgroup.kill` + `cgroup.events` confirmation while keeping exit 1 on unconfirmed teardown (rejected: folding into claimed `gate-cpu-saturation-backpressure.md`; raising the 10 s timeout; warning and returning the command's status without confirming descendants stopped).

`supervise` calls `stopScope` in its `finally`, and `systemctl --user stop` gets 10 s to answer, so a busy user bus replaces a passing command's status with exit 1.

Implementation:

- **Stop (`packages/cli/src/sys/supervise.ts:96-100,121-126,186-198`)**: write `1` to the scope's `cgroup.kill`, then wait, within the existing 10 s bound, for `cgroup.events` to read `populated 0` or for the scope's cgroup directory to disappear. Verified live on kernel 7.3 / systemd 262: `cgroup.kill` is user-writable and removes the scope within about 0.3 s. Replace `systemctl stop` for both callers, `supervise` and the dead-ticket cleanup in `packages/cli/src/ci/gate.ts:133`.
- **Path**: read the cgroup root from the user manager's `ControlGroup` property instead of hardcoding it. That read uses the bus, so make it at setup, beside the `Version` query in `userManager()`, never at teardown. Have `scopeUnit` return the scope's full cgroup directory (`<root>/background.slice/<unit>`), and pass that directory to nested gates, which skip `userManager()`. Record it in the ticket in place of the bare unit name, so dead-ticket cleanup works from every reader of the line, including `quest gate admit` and `gate status`, which never call `userManager()`. `packages/cli/test/scopes.ts` already reads each scope's `ControlGroup`, so its sweep passes that.
- **Fail loud on a wrong path**: a missing scope directory means stopped only while its parent cgroup directory exists; otherwise throw.
- **Nested gates**: a nested gate's scope is a sibling cgroup, so the enclosing scope's `cgroup.kill` does not reach it, and `BindsTo` ends it only once systemd reacts. Name each nested scope after its enclosing one plus a short random suffix (`quest-gate-<id>-<suffix>.scope`). `stopScope` then empties the enclosing scope first, so nothing in it can start another, and kills and confirms every sibling directory with that name prefix, at any depth. Verified live: this empties a scope and two levels of nested ones without `BindsTo`. Keep `BindsTo` for a gate that is killed outright.
- **Unconfirmed teardown**: fail with exit 1 (`packages/cli/src/commands/ci.ts:83-86`) and a runner error that also states the command's own exit or signal status.
- **Tests**: replace the hung-`systemctl` test at `packages/cli/test/gate.test.ts:275-282` with tests for `cgroup.kill` followed by `populated 0` or a missing directory, a nested scope killed and confirmed with its enclosing one, a dead ticket's scope stopped by a reader that never called `userManager()`, a missing parent cgroup failing loud, and the unconfirmed-teardown error naming the command's status. `packages/cli/test/scopes.ts:77` also calls `stopScope`.
- **Docs**: keep the teardown contract at `docs/gate.md:101-125` intact.

[#2619](https://github.com/kixel-ai/quest/pull/2619) and [#2454](https://github.com/kixel-ai/quest/pull/2454) also touch `supervise.ts` or `gate.test.ts`, so check the line references against `main` first.

## Hosts

- linux - tests systemd user scope teardown via Linux cgroup v2 cgroup.kill and cgroup.events

## Closes

- [#2636](https://github.com/kixel-ai/quest/issues/2636)

## Related

- [Add CPU-saturation backpressure to quest gate and admit --probe](/quest/m0/reliability/gate-cpu-saturation-backpressure.md) - also edits `packages/cli/src/ci/gate.ts` and its tests
