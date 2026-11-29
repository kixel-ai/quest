# [XS] The fmt and run tests pass on macOS

## Goal

`just test` in the dev shell on macOS passes `test/fmt.test.ts` and
`test/run.test.ts`, whose nine dev-shell and Cargo cases fail there today.

## Plan

Found 2026-11-28 while validating
[kixel-ai/quest#986](https://github.com/kixel-ai/quest/pull/986) on a macOS
host, where unchanged `main` fails the same nine cases. macOS's `TMPDIR` sits
under `/var/folders`, a symlink to `/private/var/folders`: `tempDir()` in
`test/fixture.ts` returns the symlinked path, while `quest fmt` and
`quest run` log the physical one (`nix develop /private/var/... --command
...`), so the expected strings miss, and the Cargo cases refuse "the Cargo
workspace at the repository root, not /var/...".

Recommended: have `tempDir()` return `realpathSync` of the directory it
creates, so every test compares physical paths, then confirm the nine pass on
macOS and nothing else changes on Linux.

## Hosts

- macos - where the tests fail
