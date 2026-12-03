# [XS] The Linux scope suite can reach the caller’s user bus

## Goal

Quest’s scope integration tests launched through `just test` over SSH can use the caller’s systemd user manager when only `DBUS_SESSION_BUS_ADDRESS` identifies it.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [issue 1297](https://github.com/kixel-ai/quest/issues/1297) (rejected: Close). Pass the caller’s user-bus address to the CLI test task so the scope suite can run over SSH.

`run.ts` carries `XDG_RUNTIME_DIR` into captured environments but omits the explicit bus address. On the base of [PR 1284](https://github.com/kixel-ai/quest/pull/1284), the scope test passed directly in the shell and failed through `just test`. Providing the runtime directory let the gated run pass.

Declare the bus address through the existing `pass` option on the CLI test task that runs the scope suite. Check that keyed task with a caller-supplied address and no runtime directory, and verify that unrelated keyed tasks still get the ordinary captured environment. Keep the address out of reporting and shared cache keys.

## Hosts

- linux - exercise the systemd user manager

## Closes

- [#1297](https://github.com/kixel-ai/quest/issues/1297)
