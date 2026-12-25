# [M] Add per-task --unit/--env scoping and --skip to quest test

## Goal

Enable multi-task repositories (and repositories retiring bespoke `sh/dispatch.sh` scripts) to run all selected tasks in a single `quest test` invocation owning the full setup DAG by supporting per-task unit selection (`--unit <task>:<unit>`), per-task environment overrides (`--env <task>:<NAME>=<VALUE>`), and negative task selection (`--skip <task>`), closing [#2492](https://github.com/kixel-ai/quest/issues/2492).

Non-goals: replacing `quest.toml` task declarations, weakening task-cache isolation between differently configured tasks, or migrating downstream `sh/dispatch.sh` scripts in this PR.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after cross-repo audit and brainstorm): ✅ implement [#2492](https://github.com/kixel-ai/quest/issues/2492) (`--unit <task>:<unit>` and `--env <task>:<NAME>=<VALUE>`) together with `--skip <task>` directly in `quest test` so repositories can drop multi-process `quest test` wrappers and negative module selection in `sh/dispatch.sh` (rejected: spiking on a downstream repo first; implementing `#2492` without `--skip`).

Implementation:

- **Per-task `--unit` (`packages/cli/src/commands/ci.ts`, `packages/cli/src/ci/test.ts`)**:
  - Accept repeatable `--unit <task>:<unit>` beside `--only` or tier selection, while preserving bare `--unit <unit>` for single workspace targets (and keeping `--units-empty` working as today).
  - Mixing bare `--unit` with task-scoped `--unit <task>:<unit>` fails loud with a usage error.
  - Validate every scoped `<task>`: refuse unknown tasks, tasks not selected in the run, tasks with `workspace === null`, prerequisite tasks needed in full by another selected task, and unknown workspace member names.
  - Non-targeted tasks in the same run keep their normal diff/all selection untouched; targeted workspace tasks run only their scoped unit set.
  - Allow `--unit <task>:<unit>` alongside `--base` when other tasks in the same invocation still need diff selection (keep bare `--unit` conflicting with `--all`/`--base` as today, or clarify conflict rules cleanly and test them).
- **Per-task `--env` (`packages/cli/src/commands/ci.ts`, `packages/cli/src/ci/test.ts`)**:
  - Accept repeatable `--env <task>:<NAME>=<VALUE>` (parsed on first `:` then first `=`; validate non-empty task name and valid env var name).
  - Refuse unknown tasks or tasks not in the manifest.
  - Inject each variable **only** into `<task>`'s child process environment and `<task>`'s cache-key material (sorted alongside `task.environment`), so a filter variable such as `NEXTEST_FILTER` or `CARGO_PROFILE_*` meant for one task never alters sibling tasks' digests or environments.
  - Preserve `--explain-key <task>` visibility so scoped env variables show up clearly in key diagnostics (name + hash of value, never leaking raw values).
- **Negative task selection `--skip` (`packages/cli/src/commands/ci.ts`, `packages/core/src/manifest.ts`, `packages/cli/src/ci/test.ts`)**:
  - Accept repeatable `--skip <task>` on `quest test` (working with both normal runs and `--query`).
  - Validate every skipped name exists in `quest.toml` (fail loud on typos).
  - Refuse if `--skip` and `--only` name the same task, or if another still-selected task depends on a skipped task via `after` (unless that dependent task is also skipped).
- **Docs & tests (`docs/ci.md`, `packages/core/test/manifest.test.ts`, `packages/cli/test/test.test.ts`)**:
  - Document `--unit <task>:<unit>`, `--env <task>:<NAME>=<VALUE>`, and `--skip <task>` in `quest test --help` and `docs/ci.md`.
  - Add unit tests covering: single invocation running workspace + non-workspace tasks with `--unit rs:ops`; scoped `--env` changing only the targeted task's digest while sibling task gets a cache hit; `--explain-key` output for scoped env; `--skip` excluding a task in both normal and `--query` modes; and all fail-loud error cases (unknown task, unknown unit, non-workspace task, skipping an `after` dependency, overlapping `--only`/`--skip`).
- **Verification**: `just check` and `just test`.

## Closes

- [#2492](https://github.com/kixel-ai/quest/issues/2492)

## Related

- [Add quest changed base-resolution and changed-paths command](/quest/m0/ci/quest-changed.md) - companion CLI command to retire `sh/dispatch.sh` + `sh/changed.sh`
- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md)
