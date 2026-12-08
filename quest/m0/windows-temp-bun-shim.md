# [XS] Verify and fix Windows temp.test.ts bun-node-* failure

## Goal

Restore a green `test/temp.test.ts` ("run parents > the runner leaves no fixture directory behind") on Windows by re-verifying whether [kixel-ai/quest#1601](https://github.com/kixel-ai/quest/pull/1601) (which removed `[run] bun = true` from `bunfig.toml`) eliminated the leftover `bun-node-*` directory, and fixing any remaining Windows Bun shim leak without weakening [kixel-ai/quest#1544](https://github.com/kixel-ai/quest/pull/1544)'s no-leak guarantee for Quest's own run parent.

Non-goals: sweeping arbitrary `bun-node-*` siblings unconditionally or skipping the fixture-cleanup assertion on Windows.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1562](https://github.com/kixel-ai/quest/issues/1562)): ✅ plan in `m0` on Windows, since `bun run test` on Windows failed every run since [kixel-ai/quest#1544](https://github.com/kixel-ai/quest/pull/1544).

Verified on `main`:

- `test/temp.test.ts:79-98` runs `[process.execPath, "run", "scripts/test.ts", ...files]` with `TMPDIR`/`TEMP`/`TMP` set to a fresh temp directory and asserts `expect(readdirSync(temp)).toEqual([])` at line 97.
- On Windows with Bun 1.4.4 (`38afee6c8`), the failing run saw `received ["bun-node-38afee6c8"]` while bare `bun test` passed.
- [kixel-ai/quest#1601](https://github.com/kixel-ai/quest/pull/1601) subsequently removed `[run] bun = true` from `bunfig.toml`, which is what instructs `bun run` to create a `bun-node-<revision>` shim directory in `TEMP`.

Implementation notes:

- Run `mise exec -- bun run test test/temp.test.ts` and the full `mise exec -- bun run test` on a clean Windows x64 checkout on `main` (post-#1601):
  - If `test/temp.test.ts` already passes consistently because removing `[run] bun = true` stopped `bun run` from creating `bun-node-*`, delete this quest with the Windows verification evidence in `## Validation` (no code change needed).
  - If `bun-node-*` still appears under `scripts/test.ts` on Windows, instrument the fixture to identify which child creates it and whether it is still held open at teardown, assert that Quest's own run parent directory is completely gone after completion and interruption, and fix or isolate the confirmed Bun shim directory cleanly.

## Hosts

- windows

## Closes

- [#1562](https://github.com/kixel-ai/quest/issues/1562)
