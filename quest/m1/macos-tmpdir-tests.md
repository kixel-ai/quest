# [XS] The fmt and run tests pass on macOS

## Goal

`just test` on macOS passes `test/fmt.test.ts` and `test/run.test.ts`, which
fail there today.

## Plan

Found 2026-11-28 reviewing a waits PR on a macOS host, and reproduced on main
at `c8ddb76e`: 9 tests (3 in `test/fmt.test.ts`, 6 in `test/run.test.ts`)
expect `nix develop /var/folders/...` but get `nix develop
/private/var/folders/...`. macOS's `$TMPDIR` sits under the `/var` symlink to
`/private/var`; `tempDir` in `test/fixture.ts` returns the unresolved
`mkdtemp` path, while `quest fmt` and `quest run` report the repository root
git resolves.

Recommended: have `tempDir` return `realpathSync` of the new directory, so
every test compares against the path git and the CLI see, rather than
loosening the assertions.

## Hosts

- macos - where the tests fail
