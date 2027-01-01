# [S] Scope quest next --apply with --exclude and defer planning merge candidates

## Goal

Prevent `quest next --apply` from landing, parking, or admitting PRs owned by another coordinator loop by adding repeatable/comma-separated `--exclude <pr|branch-glob>` scoping and leaving `quest-import/*` and `quest-plan/*` `merge_candidate` PRs in `remaining[]` by default.

Non-goals: editing `packages/cli/assets/skills/` or `packages/cli/assets/AGENTS.md` (triggers `agent_rules`, fleet-skewed CLI flag rollout, and overlaps open PR `#3000`); introducing a new cross-host distributed coordinator lease protocol (redundant with `quest:active` holds); adding `--apply --dry-run` (redundant with `quest next --json`).

## Plan

Decided 2027-01-01 (orchestrator, `/quest-import` triage of [kixel-ai/quest#3078](https://github.com/kixel-ai/quest/issues/3078)): ✅ add `--exclude <pr|branch-glob>` to `quest next --apply` and default-defer `quest-import/*` and `quest-plan/*` `merge_candidate` PRs to `remaining[]`, leaving skill and `Merge picks` wording updates to a follow-up issue after rollout and `#3000` (rejected: a new cross-host distributed coordinator lease protocol, which duplicates `quest:active` holds; branch-prefix skip alone, which misses `/quest-import` `Fix` PRs on normal branches; `--apply --dry-run`, which duplicates `quest next --json`).

- **Add `--exclude <pr|branch-glob>` option to `quest next --apply` (`packages/cli/src/commands/next.ts:86-190`):**
  - Accept repeatable (`--exclude 3075 --exclude 'quest-import/*'`) and comma-separated (`--exclude 3075,quest-import/*`) selectors on `quest next`.
  - Require `--apply` (`if (options.exclude?.length && !options.apply) throw new UsageError("--exclude needs --apply")`, exit 2, matching `--no-ff`).
  - Validate every selector fail-closed (exit 2 / `UsageError` or `InputError`):
    - Reject empty entries (e.g. `""`, trailing commas) and whitespace/control characters.
    - Parse PR numbers (`123` or `#123`, strict `/^#?[1-9]\d*$/`) and full GitHub PR URLs (`parsePull()` from `packages/cli/src/pr/github.ts:15`), rejecting URLs pointing to another repository (`!same(pull, repository)` from `packages/cli/src/pr/claims.ts:369`) and rejecting non-PR `http://`/`https://` URLs rather than treating malformed URLs as branch globs.
    - Validate branch globs as non-empty git-ref-safe glob patterns (rejecting `..`, `@{`, leading/trailing `/`, `//`, `~`, `^`, `:`, `\`, or invalid glob syntax), with documented glob semantics (`*` matching any characters including `/`, `?` matching one character) matching standard git branch ref patterns such as `quest-import/*` and `quest-plan/*`.
- **Thread PR head branches into `applyNext()` and `applyActions()` (`packages/cli/src/commands/next.ts:144-169`, `packages/cli/src/pr/next/apply.ts:82-254`):**
  - `NextAction` does not carry `pull.branch`, while `facts.pulls` in `commands/next.ts` already holds `{ sweep.url, pull.branch }` for every open PR.
  - Pass `branches: ReadonlyMap<string, string>` (PR URL -> head branch name) from `read(at)` into `applyNext()` and `applyActions()` (optional in `applyActions()` options so existing callers stay clean), plus the parsed exclude matcher.
- **Skip excluded PRs cleanly without breaking report preservation (`packages/cli/src/pr/next/apply.ts:34-41,105-254`):**
  - Extend `applyOutput.deferred[].reason` (`apply.ts:37`) from `["already_in_flight_in_loop", "busy", "no_eligible_host", "spillover_wait"]` to include `"excluded"`.
  - Partition `actions` into excluded PR actions (matching `--exclude` by upstream PR number/URL or `branches.get(item.pr)`) and remaining included actions **before** calling `spillWaits()` and the main loop:
    - Push `{ target, reason: "excluded" }` to `report.deferred` for each excluded PR up front.
    - Pass only included dispatch targets into `spillWaits(root, targets, ops.now)` so `spillWaits()` automatically retires any stale spillover timer for excluded targets under its existing error handling (`packages/cli/src/pr/loop.ts:144-146`), and so neither a `spillWaits()` error nor a mid-round `loop`-stage `Refusal` (`actions.slice(...)`) ever dumps excluded PRs into `report.remaining` or throws an unhandled `Refusal` that discards earlier receipts.
    - For direct `applyActions()` callers that pass `exclude` alongside `waits`, apply the same pre-loop partition and keep any `waits.finish(target)` call inside the guarded `try` block so a `Refusal` preserves earlier successes.
- **Default-defer `quest-import/*` and `quest-plan/*` `merge_candidate` PRs (`packages/cli/src/pr/next/apply.ts:188-192`):**
  - Reuse `PLANNING` (`/^quest-(?:plan|import)\//`) from `@kixel-ai/quest-core/pr-policy:277`.
  - In `applyActions()`, when `item.action === "merge_candidate"` and `branches?.get(item.pr!)` matches `PLANNING`, do not call `ops.land()`: push `item` to `report.remaining` instead.
  - This preserves the 2026-12-18 amendment in [2026-11-28-decision-and-review-bar.md](/docs/decisions/2026-11-28-decision-and-review-bar.md) for a planning/import loop landing its *own* settled `quest-plan/*` or `quest-import/*` PR (via `quest pr ready` or `/quest-merge`), while preventing an unrelated `/quest-run` or `/quest-yolo` `--apply` round from auto-landing another loop's planning PR the moment its hold releases.
  - Explicit `--exclude` runs first so `--exclude 'quest-import/*'` also skips `dispatch_review`/`dispatch_iterate` on those PRs and records them in `deferred[]` (`reason: "excluded"`).
- **Docs & skill/instructions follow-up:**
  - Update `docs/pull-requests/next.md` (`Apply a round`, lines 268-323) to document `--exclude <pr|branch-glob>`, `deferred[].reason: "excluded"`, and default deferral of `quest-import/*` and `quest-plan/*` `merge_candidate` PRs to `remaining[]`.
  - Do **not** edit `packages/cli/assets/skills/` or `packages/cli/assets/AGENTS.md` in this PR (`agent_rules`, fleet-skewed CLI flag rollout, and open PR `#3000`). File a follow-up issue in `## Follow-ups` to:
    1. Wire `--exclude` into coordinator skills once the CLI flag rolls out and `#3000` lands; and
    2. Update `Merge picks` (`packages/cli/assets/AGENTS.md:77`) and the `--apply` coordinator skills (`run.md`, `yolo.md`) to specify how a coordinator handles a `merge_candidate` returned in `remaining[]` with an empty `judge` and no matching error (land only planning PRs owned by this loop; leave another loop's planning PRs untouched).
- **Proof & verification:**
  - Extend `packages/cli/test/next-apply.test.ts` covering:
    - `quest schema next --apply` including `"excluded"` in `deferred[].reason`;
    - CLI argument validation: `--exclude` without `--apply` (exit 2), malformed PR URLs/cross-repo PR URLs/empty selectors/invalid branch globs (exit 2), repeatable and comma-separated `--exclude`;
    - Excluding PRs by number (`3075`, `#3075`), full PR URL, and branch glob (`quest-import/*`, `fix/*`) prevents landing, parking, and admission, leaves host capacity untouched, retires spillover waits, reports `{ target, reason: "excluded" }` in `deferred[]`, and keeps excluded PRs out of `remaining[]` even on `spillWaits()` or mid-round loop-ownership failure without losing earlier receipts;
    - Non-planning `Fix` PRs on normal branches excluded via `--exclude` are skipped while non-excluded `Fix` PRs still apply normally;
    - `quest-import/*` and `quest-plan/*` `merge_candidate` PRs are deferred to `remaining[]` by default (never calling `ops.land()`), while normal `quest/*` `merge_candidate` PRs still land automatically.
  - Run `just gate`.

## Closes

- [#3078](https://github.com/kixel-ai/quest/issues/3078) - `quest next --apply` can land, park, or admit a PR owned by another coordinator loop

## Related

- [Simplify run and yolo skills onto quest next --apply](/quest/m1/cli-redesign/simplify-coordinator-skills.md) - open PR `#3000` moves `/quest-run` and `/quest-yolo` onto `quest next --apply`; skill and `Merge picks` wiring follows in a separate issue after rollout
