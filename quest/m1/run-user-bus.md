# [XS] The Linux scope suite can reach the caller’s user bus

## Goal

Quest’s scope integration tests launched through `just test` over SSH can use the caller’s systemd user manager when only `DBUS_SESSION_BUS_ADDRESS` identifies it.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [issue 1297](https://github.com/kixel-ai/quest/issues/1297) (rejected: Close). Pass the caller’s user-bus address to the CLI test task so the scope suite can run over SSH. [Maintainer decision](https://github.com/kixel-ai/quest/pull/1306#issuecomment-7367211419)

Decided 2026-12-03 (maintainer, /quest-run): ✅ Carry `DBUS_SESSION_BUS_ADDRESS` for all keyed tasks alongside `XDG_RUNTIME_DIR`, kept out of the cache digest (rejected: the test-task pass list only). Over SSH with only the bus address set, dropping it also makes the gate's systemd check fall back to a process group, so every keyed task needs it. [Maintainer decision](https://github.com/kixel-ai/quest/pull/1306#issuecomment-7368296161)

`run.ts` carries `XDG_RUNTIME_DIR` into captured environments but omits the explicit bus address. On the base of [PR 1284](https://github.com/kixel-ai/quest/pull/1284), the scope test passed directly in the shell and failed through `just test`. Providing the runtime directory let the gated run pass.

Add `DBUS_SESSION_BUS_ADDRESS` to the carried-variable list in `run.ts` next to `XDG_RUNTIME_DIR`, and to README's matching list of carried variables. Check a keyed task with a caller-supplied address and no runtime directory: the task sees the address, the gate starts it in a systemd scope, and the address stays out of the cache digest and reporting.

## Hosts

- linux - exercise the systemd user manager

## Closes

- [#1297](https://github.com/kixel-ai/quest/issues/1297)
