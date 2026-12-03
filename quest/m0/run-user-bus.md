# [XS] Nix tasks can reach the caller’s Linux user bus

## Goal

A Quest task launched over SSH can use the caller’s systemd user manager when only `DBUS_SESSION_BUS_ADDRESS` identifies it.

## Plan

`run.ts` carries `XDG_RUNTIME_DIR` into captured environments but omits the explicit bus address. On the base of [PR 1284](https://github.com/kixel-ai/quest/pull/1284), the scope test passed directly in the shell and failed through `just test`. Providing the runtime directory let the gated run pass.

Pass through an address the caller supplied. Exercise the real task boundary with only the bus address, with only the runtime directory, and with neither. Keep the host-specific value out of reporting and shared cache keys.

## Hosts

- linux - exercise the systemd user manager

## Waiting

- Maintainer: For issue [1297](https://github.com/kixel-ai/quest/issues/1297), should Linux tasks carry the caller’s user-bus address?
  - Plan (Recommended) - One existing environment value restores a working SSH setup without host discovery.
  - Close - Require callers to supply a runtime directory even when their direct systemd call succeeds.

## Closes

- [#1297](https://github.com/kixel-ai/quest/issues/1297)
