# [M] Add single-PR quest next, retire quest writer, and unify JSON and exit codes

## Goal

Add optional `[pr...]` filtering to `quest next` so single-PR operations stop scanning the whole repository, retire the dead-argument `quest writer` command, standardize `--json` output shapes across all read commands, and enforce one uniform `0`/`1`/`2`/`3` exit-code contract in `commands/cli.ts`.

Non-goals: moving top-level PR lifecycle verbs under `quest pr` (handled in [pr-lifecycle-and-session-holds.md](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md)) or adding fleet multi-host probing (handled in coordinator-fleet-scheduling.md).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan`): ✅ add `quest next [pr...]` for O(1) single-PR triage, retire `quest writer`, standardize plural `--json` commands on one JSON array (replacing NDJSON on `status --json`), and route every command through one central `0`/`1`/`2`/`3` error handler in `commands/cli.ts` (rejected: keeping full-repo `quest next` scans for `/quest-merge`; keeping `quest writer` with its unused `<size>` argument; keeping NDJSON on `status --json`). Amended 2026-12-25 (afk, /quest-afk): ✅ keep `quest writer` intact during PR [#2468](https://github.com/kixel-ai/quest/pull/2468)'s pure deletion pass so `/quest-iterate` keeps working, then retire `quest writer` here once `quest models --pr` and single-PR `quest next` replace it (rejected: keeping `quest writer` permanently). Amended 2026-12-25 (maintainer, `/quest-plan` reliability and error-DX audit): ✅ keep the settled `0`/`1`/`2`/`3` exit codes and add a structured JSON error envelope on `--json` failures plus explicit error fields on partial payloads (rejected: adding exit code `4` for retryable waits/outages; keeping plain unstructured stderr on `--json` failures).

Implementation:

- **Single-PR `quest next [pr...]` (`packages/cli/src/commands/quest.ts`, `packages/cli/src/pr/next.ts`)**:
  - Accept optional `[pr...]` arguments on `quest next`. When passed, still load the base quest tree (`at.tree.docs` from fetched base git objects, so `plan()` resolves `quest`, `hosts`, and `tracked` identically to full `quest next` and never misclassifies `quest/*` PRs as `untracked_feature`), while fetching status, waits, base rules, and workflows only for the named PRs and skipping the sweep of other open PRs, claims, and unrelated waiting checks.
  - Attach the PR's full `status` (or key status fields) and active writer A/B iterate routing onto `dispatch_iterate` / single-PR actions so `/quest-merge` and `/quest-iterate` no longer pay for both a repo-wide `quest next` and separate `status` + `writer` calls.
- **Retire `quest writer` (`packages/cli/src/commands/telemetry.ts`, `packages/cli/src/commands/review.ts`, `packages/cli/src/main.ts`)**:
  - Delete `registerWriter` (whose required `<size>` argument is unused at `packages/cli/src/commands/telemetry.ts:77` and which exits `1` whenever no writer A/B cohort is active).
  - Add `--pr <pr>` to `quest models <size>` so callers needing the ranked iterate models for a PR (with any active writer A/B arm first) get a consistent list instead of a failing side-command.
- **Uniform `--json` output & structured JSON error envelope (`packages/cli/src/commands/cli.ts`, `packages/cli/src/commands/schema.ts`, `packages/cli/src/commands/pr.ts`, `packages/cli/src/commands/quest.ts`, `packages/cli/src/commands/ci.ts`)**:
  - Make `status --json <pr...>` emit one JSON array (`Status[]`) instead of NDJSON (`packages/cli/src/commands/pr.ts:153`), matching `next`, `pr list`, `unblocked`, `waiting`, `models`, and `advisories`. (`quest next` and `quest hook` already carry the rotation signals.)
  - Standardize `quest test --query` / `--json` naming so every machine-readable read command follows the same `--json` convention.
  - Emit a structured JSON error object (`{ error: { code, category, retryable, message, retryAfterSeconds?, credentialSource?, partialState?, recovery? } }`) as one JSON line on stderr whenever a `--json` command fails (keeping stdout strictly conforming to `quest schema <cmd>`), expose its schema via `quest schema error`, and keep `quest next --json` stdout a bare `Action[]` array while emitting the invalid quest tree findings in the stderr JSON error object (`category: "domain_finding"`, `code: "invalid_quest_tree"`) so callers can distinguish tree lint findings from outages or auth failures without breaking array consumers.
- **Single global exit-code contract (`packages/cli/src/commands/cli.ts`, `packages/cli/src/main.ts`, `packages/cli/src/commands/{pr,quest,ci,review,telemetry,install,agent}.ts`, `packages/github/src/wait.ts`)**:
  - Fix `settle()` (`packages/cli/src/commands/cli.ts:237-244`) from `.then(done, handle)` to `.then(done).catch(handle)` so errors thrown inside `done` are formatted and mapped to exit codes instead of escaping as unhandled promise rejections, and handle `UsageError` alongside `InputError` (`2`) and `Refusal` (`3`).
  - Keep `quest wait` returning `0` (or `3` on `WaitTimeout`) when local `logWait` persistence fails, warning on stderr instead of turning a completed wait into exit `1`.
  - Remove ad-hoc `.catch(() => 1)` overrides in `quest mv`, `quest rm` (`packages/cli/src/commands/quest.ts`), and `status` (`packages/cli/src/commands/pr.ts`), and throw `InputError`/`UsageError` (`2`) uniformly for bad inputs across `skill`, `treeHelpers.find`, `wait --since`, `gate`, `test`, `fmt`, and `cache push`, plus `Refusal` (`3`) for claimed-quest/milestone refusals so every command obeys `0 = ok`, `1 = failure`, `2 = usage/input`, `3 = refusal`.
- **Skills, docs & tests**: update `packages/cli/assets/skills/{merge,iterate,run}.md`, `packages/cli/assets/AGENTS.md`, `docs/pull-requests.md`, and `docs/routing.md`; add tests in `packages/cli/test/` covering `quest next <pr>` (verifying `quest/*` PRs stay tracked with identical `quest`/`hosts`/`judge` to full `quest next`), `quest models --pr`, JSON array output on `status --json`, structured `--json` error envelopes + `quest schema error`, `settle()` `done`-callback error handling, `quest wait` log-write warning keeping exit `0`/`3`, and exit codes `2`/`3` across `mv`/`rm`/`status`/`skill`/`wait --since`/async `UsageError`.

## Related

- [Consolidate PR lifecycle under quest pr with session-bound holds](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md) - moves `status` under `quest pr status`
- [Unify PR landability evaluation into one pure policy in core](/quest/m1/cli-redesign/pr-policy-evaluator.md) - powers `quest next` classification
- [Evict stale GitHub read tokens on 401, fail fast on secondary rate limits, and clarify forge errors](/quest/m0/reliability/github-token-401-and-rate-limit-failfast.md) - supplies typed rate-limit and `credentialSource` error fields
