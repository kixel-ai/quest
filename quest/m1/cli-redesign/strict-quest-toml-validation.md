# [S] Fail closed on silent quest.toml misconfigurations in quest check and quest test

## Goal

Make `quest check` and `quest test` reject silent `quest.toml` misconfigurations: workspace `run` scripts that visibly select the whole workspace (`--workspace`, `--all`, `--filter='*'`) without referencing unit-selection env vars, empty `paths = []` or `unit_inputs.<unit> = []`, contradictory `pass`/`environment`/`cache` settings, shadowed literal paths, invalid `[land.generated] on_failure_units`, missing `[land.landing_checks.<name>]` workflow files, and dead zero-match `exclude_units` patterns.

Non-goals: adding new `quest.toml` features or CI scheduling capabilities (`quest test` stays in maintenance mode per `VISION.md`), rejecting wrapper scripts that read `$QUEST_CARGO_PACKAGES` / `$QUEST_BUN_FILTERS` / `$QUEST_UNITS` internally (explicitly allowed by [docs/caching.md](/docs/caching.md)), building a duplicate static Cargo/JS workspace resolver in `quest check` (`packages/cli/src/ci/test.ts:793-799` already rejects unknown `unit_inputs` and `unit_after` names against `cargo metadata` and `jsWorkspace`), or removing the `nix = false` shorthand across downstream repositories.

## Plan

Decided 2026-12-28 (afk, `/quest-afk`):

- ✅ **Reject visibly whole-workspace flags in workspace `task.run` scripts without breaking wrapper scripts.** `docs/caching.md:236,291-292` explicitly allows a workspace task to call a wrapper script (e.g. `bash scripts/nextest.sh`) that reads exported `$QUEST_CARGO_PACKAGES`, `$QUEST_BUN_FILTERS`, or `$QUEST_UNITS`. Requiring literal `$QUEST_*` in `task.run` would reject valid wrapper scripts; instead, reject only `task.run` scripts that explicitly pass whole-workspace selection flags (`cargo ... --workspace` / `--all` on `workspace = "cargo"`, or `bun run --filter='*'` / `--filter=*` / `--workspaces` on `workspace = "js"`) without referencing the corresponding `$QUEST_*` variable (rejected: requiring literal `$QUEST_*` in every `task.run`, which breaks documented wrapper scripts; doing no check at all).
- ✅ **Reject empty `paths = []` / `unit_inputs.<unit> = []`, `pass`/`environment` overlaps, `pass` on `host` tasks, `cache = "remote"` without `[repo] task_cache`, shadowed literal paths, and unknown `on_failure_units` tasks.** In `packages/core/src/manifest.ts`: `paths = []` makes `touches()` return false on every diff (silently disabling the test while omitting `paths` means match-all); `unit_inputs.<unit> = []` is inconsistent with `unit_after.<unit> = []` (already rejected); `pass` overlapping `environment` is silently overridden; `pass` on `toolchain = "host"` tasks is silently ignored (setup steps and producer tests can run keyed for cached consumers per `packages/cli/src/ci/test.ts:1080`, so only `toolchain = "host"` rejects `pass`); `cache = "remote"` without `[repo] task_cache` silently degrades to local-only; literal (wildcard-free) `paths`/`inputs` matched by the task's own `exclude` can never select it; and `[land.generated] on_failure_units` typos silently disable auto-regeneration (rejected: dropping the `nix = false` key across downstream repos; rejecting `pass` on setup steps).
- ✅ **Check missing `[land.landing_checks.<name>]` workflows in `manifestProblems()` and dead `exclude_units` patterns beside `unit_inputs`/`unit_after` in `packages/cli/src/ci/test.ts`.** `packages/cli/src/ci/test.ts:793-799` already rejects stale `unit_inputs` and `unit_after` unit names using authoritative `cargo metadata` (including root `[package]` and in-tree path dependencies) and `jsWorkspace` member lists — only zero-match `exclude_units` patterns pass silently. Adding a zero-match `exclude_units` error right beside `test.ts:793-799` avoids duplicating Cargo/JS workspace resolution in `quest check`, while `manifestProblems()` checks `.github/workflows/<workflow>` via `ReadFile` with zero subprocesses (rejected: writing a second static Cargo/JS member resolver in `quest check`, which duplicates `test.ts` and risks diverging from Cargo's root-package and path-dependency membership rules).

Implementation details:

1. **Manifest-only validations (`packages/core/src/manifest.ts`):**
   - In `readTask()`:
     - When `task.workspace === "cargo"` and `task.run` does not reference `/\$\{?(?:QUEST_CARGO_PACKAGES|QUEST_UNITS)\b/`, reject explicit whole-workspace Cargo flags (e.g. `cargo` subcommand passing `--workspace` or `--all` as a standalone flag). When `task.workspace === "js"` and `task.run` does not reference `/\$\{?(?:QUEST_BUN_FILTERS|QUEST_UNITS)\b/`, reject explicit whole-workspace Bun flags (`--filter='*'`, `--filter="*"`, `--filter=*`, or `--workspaces`). Keep wrapper scripts like `bash scripts/nextest.sh` allowed.
     - Reject `Array.isArray(table.paths) && table.paths.length === 0` (`paths = [] selects no files on diffs; omit paths to run on any change, or list at least one pattern`).
     - Reject `Array.isArray(patterns) && patterns.length === 0` on `unit_inputs.<unit>` (`expected at least one pattern`).
     - Reject any variable listed in both `task.pass` and `task.environment` (case-insensitive comparison).
     - Reject non-empty `task.pass` when `task.toolchain === "host"` (host tasks are never keyed and already receive the caller's environment).
     - Reject literal (no `*` or `?`) patterns in `task.paths` or `task.inputs` that match any pattern in `task.exclude` via `matches(ex, pattern)`.
   - In `loadQuestManifest()`:
     - If any task explicitly sets `cache = "remote"` (`shared.has(task)`) while `repo.taskCache === null`, report a problem (`cache = "remote" requires [repo] task_cache = "public" or "private"`).
     - If `land.generated !== null && tasks.length > 0`, validate every entry in `land.generated.onFailureUnits`: split on the first `:` into `[taskName, member]`; `taskName` must name a declared `test` in `tasks`, and `member !== undefined` requires `task.workspace !== null` (allowing bare `<task>` on workspace tasks too, since batched Cargo failures report the task name).
2. **Workflow existence & dead `exclude_units` checks (`packages/cli/src/ci/manifest.ts`, `packages/cli/src/ci/test.ts`):**
   - In `manifestProblems(read)` (`packages/cli/src/ci/manifest.ts`): for each `[land.landing_checks.<name>]` entry, verify `read(".github/workflows/" + check.workflow)?.kind === "file"` (else report missing workflow file).
   - In `selectUnits(task)` (`packages/cli/src/ci/test.ts:793-801`), right beside the existing `unitInputs` / `unitAfter` unknown-unit check, verify every pattern in `task.excludeUnits` matches at least one member in `all` via `unitMatches(pattern, member.name)` (else throw `${MANIFEST_FILE}: ${task.name} exclude_units pattern \`${pattern}\` matches no workspace member`).
3. **Tests and fixture updates:**
   - Update minimal fixtures in `packages/core/test/manifest.test.ts` and `packages/land/test/land-watch-recovery.test.ts` that previously omitted matching `[tests.*]` tables for `on_failure_units`.
   - Add unit tests in `packages/core/test/manifest.test.ts`, `packages/cli/test/manifest.test.ts`, and `packages/cli/test/test.test.ts` covering every new rule (including positive tests verifying wrapper scripts like `bash scripts/nextest.sh`, setup-step `pass`, and wildcard `paths` with narrower `exclude` remain allowed).
   - Run `just check` and `just test`.

## Related

- [Close silent-pass gaps in quest check for Waiting checkboxes, list prose, duplicate headings, Closes links, and branch additions](/quest/m1/cli-redesign/strict-quest-tree-checks.md) - companion `quest check` hardening for quest Markdown
