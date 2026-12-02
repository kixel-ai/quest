# [XS] Pass the worktree registry lock test on macOS

## Goal

`worktrees > never steals a live registry lock and reclaims one whose owner exited` in `test/worktree.test.ts` passes on macOS, where it fails today: it expects the lock path under `tmpdir()` (`/tmp/...` in the Nix shell), but the error names its realpath (`/private/tmp/...`).

## Plan

Resolve the test's temporary root with `realpathSync` (or compare against the path the code reports) so the expectation matches on every OS; keep the assertion exact.

## Hosts

- macos - only macOS symlinks `/tmp` to `/private/tmp`
