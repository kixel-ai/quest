# [XS] Fix review-process.test.ts parity failure from ~/.bun/install/cache

## Goal

Make `a review reads the same from child processes as from the in-process fakes` (`packages/cli/test/review-process.test.ts`) deterministic on hosts where spawned Bun child processes create `~/.bun/install/cache` inside the fixture home, without altering `claudeSandbox`'s production `allowRead` rules.

Non-goals: weakening `claudeSandbox`'s filesystem rules in `packages/cli/src/review/claude-sandbox.ts` or relaxing the parity assertion in `review-process.test.ts`.

## Plan

- **Root cause (`packages/cli/test/review-fakes.ts`, `packages/cli/src/review/claude-sandbox.ts`, `packages/cli/test/review-process.test.ts`)**:
  - `claudeSandbox` (`packages/cli/src/review/claude-sandbox.ts`) adds `HOME/.bun/install/cache` (via `BUN_INSTALL` / `.bun`) to `allowRead` only when that directory exists.
  - `setup()` in `packages/cli/test/review-fakes.ts` already pre-creates `XDG_CACHE_HOME` for the exact same reason (`mkdirSync(process.env.XDG_CACHE_HOME!, { recursive: true })`), because child processes can create cache directories partway through a run. It does not handle `BUN_INSTALL` / `HOME/.bun/install/cache`, so `spawned(setup())` creates `HOME/.bun/install/cache` on the first Bun child run and its second review round records an extra `allowRead` entry that `inProcess` does not.
- **Fix (`packages/cli/test/review-fakes.ts`)**:
  - Stub `BUN_INSTALL` to `undefined` (or a controlled path inside the fixture) so host `BUN_INSTALL` settings never leak into review tests, and pre-create `join(dir, ".bun", "install", "cache")` in `setup()` (or point `BUN_INSTALL` to a pre-existing directory outside `dir` if cleaner — check whether `claude-sandbox.test.ts` or `review-process.test.ts` assertions prefer pre-creating inside `HOME` vs pointing `BUN_INSTALL` outside `HOME`, ensuring both `inProcess` and `spawned` see identical `allowRead` lists).
- **Verification**:
  - Run `packages/cli/test/review-process.test.ts` and `packages/cli/test/claude-sandbox.test.ts` with and without a host `BUN_INSTALL` set and verify full parity.
  - Run `just check` and `just test`.

## Closes

- [#2671](https://github.com/kixel-ai/quest/issues/2671)
