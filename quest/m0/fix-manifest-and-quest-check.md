# [S] Fix quest.toml manifest checks, local quest-check false positives, and offline review

## Goal

Fix the non-governance regressions shipped in [#2929](https://github.com/kixel-ai/quest/pull/2929), [#2930](https://github.com/kixel-ai/quest/pull/2930), and [#2931](https://github.com/kixel-ai/quest/pull/2931): narrow `quest.toml`'s `paths = []` rejection, fix `selectsWorkspace()` and hybrid-repo `[land.generated] on_failure_units`, stop local untracked files from breaking quest-only planning branches, and restore offline checkout-own `quest review --size` runs.

Non-goals: weakening [#2930](https://github.com/kixel-ai/quest/pull/2930)'s monotonic `--size` or foreign security-finding guards, or modifying PR-body governance and `quest hook` rules (owned by [fix-pr-body-and-hook-guards.md](/quest/m0/fix-pr-body-and-hook-guards.md)).

## Plan

Decided 2026-12-29 (autonomous `/quest-plan` after 24h PR audit, `v0.39.42..v0.39.43`):

- ✅ Narrow [#2929](https://github.com/kixel-ai/quest/pull/2929)'s `paths = []` ban to reject only when `inputs`, `after`, `unit_inputs`, `unit_after`, and `workspace` are all empty/absent, rather than reverting it outright or leaving unconditional rejection (omitting `paths` matches every file in `touches()`, so `paths = []` is the only clean way for `after`/`inputs`-only tasks to avoid matching unrelated diffs; rejected: keeping the unconditional ban that forced dummy paths like `paths = [".gitignore"]`, or reverting the check completely).

Implementation details:

1. **`quest.toml` validation (`packages/core/src/manifest.ts`, `docs/ci.md` — [#2929](https://github.com/kixel-ai/quest/pull/2929)):**
   - Narrow `paths = []` rejection (`packages/core/src/manifest.ts:1059-1063`) to fail only when `task.inputs.length === 0 && task.after.length === 0 && Object.keys(task.unitInputs).length === 0 && Object.keys(task.unitAfter).length === 0 && task.workspace === null`, moving the check below the `unit_after` parsing since `readTask()` fills those fields later; update `docs/ci.md:110-112` and replace the dummy paths in `packages/core/test/manifest.test.ts` and `packages/cli/test/test-cache.test.ts` where `paths = []` with `inputs`/`after` was intended.
   - In `selectsWorkspace()` (`packages/core/src/manifest.ts:1134-1184`), strip `#` comment lines before matching `selection`, recognize `-F=*` (`-F '*'` already is), and unwrap `timeout`, `flock`, `nice`, and `env -u` wrappers.
   - Relax `[land.generated] on_failure_units` (`packages/core/src/manifest.ts:579-590`) so hybrid repositories (such as `moq-dev/moq`, where non-Rust checks live in `quest.toml` while Rust runs in the merge queue) are not blocked from naming non-`quest.toml` queue units, while still rejecting a near-miss of a declared test (a typo would silently disable regeneration in `packages/land/src/land-generated.ts:56`) and malformed extra colons (e.g. `rs:a:b`). Update `docs/merge-queue.md:258`.
2. **Local quest-check & offline review fixes (`packages/cli/src/pr/landed.ts`, `packages/cli/src/commands/review-run.ts` — [#2931](https://github.com/kixel-ai/quest/pull/2931), [#2930](https://github.com/kixel-ai/quest/pull/2930)):**
   - In `changesOutsideQuests()` (`packages/cli/src/pr/landed.ts:137-143`), ignore stray untracked files outside `quest/` on local non-`quest-plan/*` branches (such as `t3/*`) so local quest-only planning branches do not false-positive.
   - In `packages/cli/src/commands/review-run.ts:173-181`, catch network/transport errors as well as `CredentialError` on checkout-own `quest review --size` runs so offline local reviews do not crash.

Tests: add regression unit tests in `packages/core/test/manifest.test.ts`, `packages/cli/test/test-cache.test.ts`, `packages/cli/test/review-levels.test.ts`, and `packages/cli/test/check-branch.test.ts`; verify `just check` and `just test`.

## Related

- [Fix PR body governance bugs, quest hook bypasses, and rules.ts agent_rules coverage](/quest/m0/fix-pr-body-and-hook-guards.md) - companion trust-boundary fixes from `#2930`–`#2933`
